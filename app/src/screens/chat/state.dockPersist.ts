/**
 * The dock snapshot codec: the two pure conversions between the live
 * per-chat dock record (`ChatDockState`) and the thread-level `dock` field of
 * a stored thread snapshot.
 *
 * `toStoredDock` detaches the reactive rows into plain snapshot objects;
 * `fromStoredDock` validates what came off disk, drops the rows whose
 * countdown ran out and turns a still-running row of a dead request into a
 * stale one (plan D4). Neither direction reads the clock: both are
 * deterministic in their arguments, so the tests drive them with fabricated
 * timestamps.
 */
import type {
  StoredDock,
  StoredDockRowState,
  StoredDockSubRow,
  StoredDockToolRow,
} from '../../transport/types';
import { DOCK_TTL_MS, dockTagFor } from './state.docks';
import type { ChatDockState, DockRowState, DockSubRow, DockToolRow } from './state.types';

/** Everything the read path needs besides the stored value. */
export interface DockReadContext {
  /** The moment the read happens (epoch ms). */
  now: number;
  /** When the snapshot was written, or null when unknown. */
  snapshotAt: number | null;
  /** Requests of the thread that are still live in this session. */
  liveRequestIds: ReadonlySet<string>;
}

const ROW_STATES: readonly DockRowState[] = ['running', 'done', 'error', 'stale'];

/**
 * The persisted form of one dock record: `null` when the record has no rows
 * at all, so a thread that never ran a tool keeps a byte-identical snapshot.
 * Rows whose countdown already ran out but which `expireDockRows` has not
 * swept yet are written as they are; the read path drops them.
 */
export function toStoredDock(dock: ChatDockState): StoredDock | null {
  if (dock.tools.length === 0 && dock.subs.length === 0) return null;
  return {
    tools: dock.tools.map(copyToolRow),
    subs: dock.subs.map(copySubRow),
  };
}

/**
 * The live record rebuilt from one stored snapshot: validated, expired rows
 * dropped, and every still-running row of a request that is not live turned
 * stale. `null` means there is nothing to restore and the caller must leave
 * the thread's record alone.
 */
export function fromStoredDock(
  stored: StoredDock | null | undefined,
  options: DockReadContext,
): ChatDockState | null {
  if (!isRecord(stored)) return null;
  const rawTools = Array.isArray(stored.tools) ? stored.tools : [];
  const rawSubs = Array.isArray(stored.subs) ? stored.subs : [];
  if (rawTools.length === 0 && rawSubs.length === 0) return null;
  const context: DockReadContext = {
    now: options.now,
    snapshotAt: options.snapshotAt,
    liveRequestIds: options.liveRequestIds,
  };
  const tools: DockToolRow[] = [];
  for (const raw of rawTools) {
    const row = reviveToolRow(raw, context);
    if (row !== null) tools.push(row);
  }
  const subs: DockSubRow[] = [];
  for (const raw of rawSubs) {
    const row = reviveSubRow(raw, subs, context);
    if (row !== null) subs.push(row);
  }
  if (tools.length === 0 && subs.length === 0) return null;
  return { tools, subs };
}

// ------------------------------------------------------------------
// Write path
// ------------------------------------------------------------------

/**
 * A plain detached copy of a wire `args` value: the live rows are `$state`
 * proxies and the snapshot must not alias them.
 */
function detachArgs(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return value;
  }
}

/** One tool row in snapshot form: the explicit field list, undefined omitted. */
function copyToolRow(row: DockToolRow): StoredDockToolRow {
  const out: StoredDockToolRow = {
    id: row.id,
    requestId: row.requestId,
    name: row.name,
    state: row.state,
    startedAt: row.startedAt,
  };
  if (row.args !== undefined) out.args = detachArgs(row.args);
  if (row.ok !== undefined) out.ok = row.ok;
  if (row.resultPreview !== undefined) out.resultPreview = row.resultPreview;
  if (row.endedAt !== undefined) out.endedAt = row.endedAt;
  if (row.expiresAt !== undefined) out.expiresAt = row.expiresAt;
  if (row.deadReckoned === true) out.deadReckoned = true;
  return out;
}

/** One subagent row in snapshot form, its nested calls copied the same way. */
function copySubRow(row: DockSubRow): StoredDockSubRow {
  const out: StoredDockSubRow = {
    id: row.id,
    tag: row.tag,
    requestId: row.requestId,
    name: row.name,
    model: row.model,
    state: row.state,
    startedAt: row.startedAt,
    calls: row.calls.map(copyToolRow),
  };
  if (row.task !== undefined) out.task = row.task;
  if (row.error !== undefined) out.error = row.error;
  if (row.endedAt !== undefined) out.endedAt = row.endedAt;
  if (row.expiresAt !== undefined) out.expiresAt = row.expiresAt;
  if (row.delegateCallId !== undefined) out.delegateCallId = row.delegateCallId;
  return out;
}

// ------------------------------------------------------------------
// Read path
// ------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function rowState(value: unknown): StoredDockRowState | null {
  return typeof value === 'string' && (ROW_STATES as readonly string[]).includes(value)
    ? (value as StoredDockRowState)
    : null;
}

/**
 * The accepted state and the timing of one row: the drop-expired rule for a
 * row that already ended, the D4 stale rule for a row still marked running
 * whose request is not live. `null` drops the row.
 *
 * The stale timing uses the two timestamps we honestly have: `startedAt` and
 * the moment the snapshot was written (`snapshotAt`, or `now` when unknown),
 * so the frozen elapsed is `endedAt - startedAt` and the countdown does not
 * restart on every reopen.
 */
function settleTiming(
  state: StoredDockRowState,
  requestId: string,
  startedAt: number,
  endedAt: number | null,
  expiresAt: number | null,
  context: DockReadContext,
): { state: DockRowState; endedAt?: number; expiresAt?: number } | null {
  if (state !== 'running') {
    if (expiresAt !== null && expiresAt <= context.now) return null;
    const settled: { state: DockRowState; endedAt?: number; expiresAt?: number } = { state };
    if (endedAt !== null) settled.endedAt = endedAt;
    if (expiresAt !== null) settled.expiresAt = expiresAt;
    return settled;
  }
  if (context.liveRequestIds.has(requestId)) return { state: 'running' };
  const seenAt = Math.min(Math.max(context.snapshotAt ?? context.now, startedAt), context.now);
  const staleExpiry = seenAt + DOCK_TTL_MS;
  // A snapshot older than the countdown leaves no ghost row.
  if (staleExpiry <= context.now) return null;
  return { state: 'stale', endedAt: seenAt, expiresAt: staleExpiry };
}

/** One stored tool row, or `null` when it is not usable. */
function reviveToolRow(raw: unknown, context: DockReadContext): DockToolRow | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  const name = nonEmptyString(raw.name);
  const startedAt = finiteNumber(raw.startedAt);
  const state = rowState(raw.state);
  if (id === null || name === null || startedAt === null || state === null) return null;
  const requestId = typeof raw.requestId === 'string' ? raw.requestId : '';
  const timing = settleTiming(
    state,
    requestId,
    startedAt,
    finiteNumber(raw.endedAt),
    finiteNumber(raw.expiresAt),
    context,
  );
  if (timing === null) return null;
  const row: DockToolRow = {
    id,
    requestId,
    name,
    state: timing.state,
    startedAt,
  };
  if (raw.args !== undefined) row.args = raw.args;
  if (typeof raw.ok === 'boolean') row.ok = raw.ok;
  if (typeof raw.resultPreview === 'string') row.resultPreview = raw.resultPreview;
  if (timing.endedAt !== undefined) row.endedAt = timing.endedAt;
  if (timing.expiresAt !== undefined) row.expiresAt = timing.expiresAt;
  if (raw.deadReckoned === true) row.deadReckoned = true;
  return row;
}

/**
 * One stored subagent row, or `null` when it is not usable. Its tag is
 * re-derived from the rows already rebuilt (the helper is deterministic, so a
 * well-formed snapshot gets the stored tag back) and its nested calls go
 * through the same validation, expiry drop and stale rule.
 */
function reviveSubRow(
  raw: unknown,
  taken: readonly DockSubRow[],
  context: DockReadContext,
): DockSubRow | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  const name = nonEmptyString(raw.name);
  const startedAt = finiteNumber(raw.startedAt);
  const state = rowState(raw.state);
  if (id === null || name === null || startedAt === null || state === null) return null;
  const requestId = typeof raw.requestId === 'string' ? raw.requestId : '';
  const timing = settleTiming(
    state,
    requestId,
    startedAt,
    finiteNumber(raw.endedAt),
    finiteNumber(raw.expiresAt),
    context,
  );
  if (timing === null) return null;
  const calls: DockToolRow[] = [];
  if (Array.isArray(raw.calls)) {
    for (const rawCall of raw.calls) {
      const call = reviveToolRow(rawCall, context);
      if (call !== null) calls.push(call);
    }
  }
  const row: DockSubRow = {
    id,
    tag: dockTagFor(taken, id),
    requestId,
    name,
    model: typeof raw.model === 'string' ? raw.model : null,
    state: timing.state,
    startedAt,
    calls,
  };
  if (typeof raw.task === 'string') row.task = raw.task;
  if (typeof raw.error === 'string') row.error = raw.error;
  if (timing.endedAt !== undefined) row.endedAt = timing.endedAt;
  if (timing.expiresAt !== undefined) row.expiresAt = timing.expiresAt;
  if (typeof raw.delegateCallId === 'string') row.delegateCallId = raw.delegateCallId;
  return row;
}
