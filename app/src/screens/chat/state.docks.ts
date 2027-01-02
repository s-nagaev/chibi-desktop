/**
 * The per-chat dock store: one record per chat id holding the main-agent tool
 * rows (`tools`) and the subagent rows (`subs`, each with its own nested tool
 * calls), and the frame handling that keeps them truthful.
 *
 * Rows are keyed and paired by wire ids (`tool_call_id` for tool calls,
 * `agent_event.id` / `tool_event.subagentId` for subagents), appended in
 * arrival order, never merged and never reordered. A row turns terminal only
 * on a real end/finished frame, a failed delegation end, the turn-outcome
 * dead reckoning, or the backend's authoritative zero-active `finished` (its
 * retire signal, after which no per-row finish is coming for a subagent it
 * stopped counting), and a terminal top-level row is removed `DOCK_TTL_MS`
 * after it ended (`expire`).
 *
 * Stateless by design: the dock records and the bookkeeping maps live on the
 * `ChatState` host and stay reactive there.
 */
import type { AgentEventEvent, ToolEventEvent } from '../../transport/types';
import {
  DELEGATE_TOOL,
  parseDelegateArgs,
  shortErrorReason,
  shortTaskLine,
} from './state.delegate';
import type { ChatStateHost } from './state.host';
import type {
  ChatDockState,
  DockOutcome,
  DockSubRow,
  DockToolRow,
  ParkedDelegation,
} from './state.types';

/** How long a terminal dock row stays after it ended (the "5:00" countdown). */
export const DOCK_TTL_MS = 5 * 60 * 1000;

/** Requests whose turn outcome is remembered for late-start dead reckoning. */
const TURN_OUTCOME_LIMIT = 200;

/** Parked `delegate_task` starts kept per thread for the next `started`. */
const PARKED_DELEGATION_LIMIT = 200;

/** Display label of a subagent row whose frames carry no label at all. */
const FALLBACK_SUBAGENT_LABEL = 'subagent';

let localIdSeq = 0;

/** A locally minted row id for a legacy (id-less) frame. */
function localId(prefix: string): string {
  localIdSeq += 1;
  return `${prefix}-local-${localIdSeq}`;
}

function hasDue(rows: { expiresAt?: number }[], now: number): boolean {
  for (const row of rows) {
    if (row.expiresAt !== undefined && row.expiresAt <= now) return true;
  }
  return false;
}

/**
 * The display tag of one subagent row: `sa-` plus the id prefix, extended
 * while that tag already belongs to another row of the same chat. A pure
 * function of the wire id and the rows already there, so a row rehydrated
 * from a snapshot gets the same tag the live row had.
 */
export function dockTagFor(taken: readonly { tag: string }[], id: string): string {
  const base = `sa-${id.slice(0, 4)}`;
  let tag = base;
  let length = 4;
  let suffix = 1;
  while (taken.some((row) => row.tag === tag)) {
    if (length < id.length) {
      length += 1;
      tag = `sa-${id.slice(0, length)}`;
    } else {
      suffix += 1;
      tag = `${base}-${suffix}`;
    }
  }
  return tag;
}

export class DockRegistry {
  constructor(private readonly host: ChatStateHost) {}

  /**
   * The dock record of one chat, created on demand. Any thread id works: a
   * background thread's frames land in its own record, so a chat switch never
   * has to move or reset anything.
   */
  dockFor(threadId: string): ChatDockState {
    if (this.host.docks[threadId] === undefined) {
      this.host.docks[threadId] = { tools: [], subs: [] };
    }
    return this.host.docks[threadId];
  }

  /**
   * Apply one `tool_event` frame to its chat's dock: a subagent-internal call
   * (non-empty `subagentId` while the subagents gate is on) nests under the
   * subagent row of that id, anything else is a main-level row. Unconditional
   * and immediate: the frame needs no request ack, no message and no open
   * thread.
   */
  applyToolFrame(threadId: string, event: ToolEventEvent): void {
    const dock = this.dockFor(threadId);
    const now = Date.now();
    // A delegation call is a main-level tool row (it is the parent's call) and
    // the metadata source of the subagent row it spawns.
    if (event.name === DELEGATE_TOOL) this.onDelegateFrame(threadId, dock, event, now);
    const subagentId = event.subagentId ?? '';
    if (this.host.subagentsEnabled && subagentId !== '') {
      const sub = this.subRowFor(dock, subagentId, event, now);
      this.applyCall(sub.calls, event, now);
      // A call landing in an already-terminal row means the subagent is still
      // issuing calls after the backend stopped counting it (the retire
      // signal already closed the row): the row outlives its own activity
      // instead of expiring under it and being re-synthesized running by the
      // next call, which would never end.
      if (sub.state !== 'running') sub.expiresAt = now + DOCK_TTL_MS;
      return;
    }
    this.applyCall(dock.tools, event, now);
  }

  /** Apply one `agent_event` frame to its chat's dock. */
  applyAgentFrame(event: AgentEventEvent): void {
    const now = Date.now();
    // The backend's force-emitted zero-active `finished` (label omitted) is
    // the authoritative retire signal: the thread counts no running subagent
    // anymore (a new request reset the counters, a stop flushed them), so no
    // per-row `finished` will follow for the rows still marked running. They
    // are closed here instead of staying running forever.
    if (event.event === 'finished' && event.name === undefined && event.active === 0) {
      const dock = this.host.docks[event.threadId];
      if (dock !== undefined) this.retireRunningSubs(dock, now);
      return;
    }
    const dock = this.dockFor(event.threadId);
    const wireId = event.id ?? '';
    if (event.event === 'started') {
      const existing = wireId !== '' ? dock.subs.find((row) => row.id === wireId) : undefined;
      if (existing !== undefined) {
        this.enrichSubRow(existing, event);
        return;
      }
      this.startSubRow(dock, wireId !== '' ? wireId : localId('sub'), event, now);
      return;
    }
    let row: DockSubRow | undefined;
    if (wireId !== '') {
      row = dock.subs.find((candidate) => candidate.id === wireId);
    } else if (event.name !== undefined) {
      // Legacy finish without an id: the name is the only key available, and
      // the OLDEST still-running row carrying it is the one retired.
      const label = event.name;
      row = dock.subs.find(
        (candidate) =>
          candidate.state === 'running' && (candidate.model === label || candidate.name === label),
      );
    }
    if (row === undefined) {
      this.synthesizeDoneSub(dock, wireId !== '' ? wireId : localId('sub'), event, now);
    } else if (row.state === 'running') {
      // A running row becomes done; a row already error keeps the error and its
      // earlier countdown (the failed delegation end is the truer outcome); a
      // row already done is a no-op.
      row.state = 'done';
      row.endedAt = now;
      row.expiresAt = now + DOCK_TTL_MS;
    }
    // A zero-active finish states that the thread counts nothing running: any
    // other row still marked running never got its own finish and is closed
    // here rather than left running forever.
    if (event.active === 0) this.retireRunningSubs(dock, now);
  }

  /**
   * Close every still-running subagent row of one chat as done at `now`, with
   * the standard countdown, and dead-reckon its still-running nested calls
   * done the same way the turn outcome does (a late `end` frame corrects
   * them). Used for the backend's authoritative zero-active finish, the only
   * completion signal left for the subagents it stops counting.
   */
  private retireRunningSubs(dock: ChatDockState, now: number): void {
    for (const row of dock.subs) {
      if (row.state !== 'running') continue;
      row.state = 'done';
      row.endedAt = now;
      row.expiresAt = now + DOCK_TTL_MS;
      for (const call of row.calls) {
        if (call.state === 'running') this.settleRow(call, 'done', now);
      }
    }
  }

  /**
   * Turn-outcome dead reckoning: every still-running tool row of the request,
   * main-level or nested in a subagent row, becomes terminal per the outcome.
   * Subagent rows themselves are untouched: background subagents outlive the
   * result frame and report their own terminal event.
   */
  applyTurnOutcome(threadId: string, requestId: string, outcome: DockOutcome): void {
    this.recordOutcome(requestId, outcome);
    const dock = this.host.docks[threadId];
    if (dock === undefined) return;
    const now = Date.now();
    for (const row of dock.tools) {
      if (row.requestId === requestId && row.state === 'running') this.settleRow(row, outcome, now);
    }
    for (const sub of dock.subs) {
      for (const call of sub.calls) {
        if (call.requestId === requestId && call.state === 'running') {
          this.settleRow(call, outcome, now);
        }
      }
    }
  }

  /**
   * Drop every terminal top-level row whose countdown ran out from every chat
   * record; a removed subagent row takes its nested calls with it. The caller
   * owns the clock (`now`), and nothing is allocated when nothing is due: a
   * row array is replaced only when a row of it is actually removed.
   */
  expire(now: number): void {
    for (const threadId in this.host.docks) {
      const dock = this.host.docks[threadId];
      if (dock === undefined) continue;
      if (hasDue(dock.tools, now)) this.expireTools(threadId, dock, now);
      if (hasDue(dock.subs, now)) this.expireSubs(dock, now);
    }
  }

  // ------------------------------------------------------------------
  // Tool calls
  // ------------------------------------------------------------------

  private applyCall(rows: DockToolRow[], event: ToolEventEvent, now: number): void {
    const wireId = event.toolCallId ?? '';
    if (event.phase === 'start') {
      this.startCall(rows, wireId, event, now);
      return;
    }
    const row = wireId !== '' ? rows.find((r) => r.id === wireId) : this.legacyPairingRow(rows, event.name);
    if (row === undefined) {
      // The start was lost (D5): synthesize the terminal row at the end.
      rows.push({
        id: wireId !== '' ? wireId : localId('tool'),
        requestId: event.requestId,
        name: event.name,
        state: event.ok === false ? 'error' : 'done',
        ok: event.ok ?? true,
        resultPreview: event.resultPreview,
        startedAt: now,
        endedAt: now,
        expiresAt: now + DOCK_TTL_MS,
      });
      return;
    }
    row.state = event.ok === false ? 'error' : 'done';
    row.ok = event.ok ?? true;
    row.resultPreview = event.resultPreview;
    // An already-terminal row keeps its countdown; a dead-reckoned one is
    // corrected by the real end frame, which restarts it from this frame.
    if (row.endedAt === undefined || row.deadReckoned === true) {
      row.endedAt = now;
      row.expiresAt = now + DOCK_TTL_MS;
      row.deadReckoned = false;
    }
  }

  private startCall(rows: DockToolRow[], wireId: string, event: ToolEventEvent, now: number): void {
    const id = wireId !== '' ? wireId : localId('tool');
    // Idempotent: a repeated start for an existing id touches nothing, and a
    // terminal row is never resurrected.
    if (rows.some((r) => r.id === id)) return;
    const row: DockToolRow = {
      id,
      requestId: event.requestId,
      name: event.name,
      args: event.args,
      state: 'running',
      startedAt: now,
    };
    // A start reordered behind its request's terminal frame opens terminal per
    // the recorded outcome instead of staying running forever (D5).
    const outcome = this.host.turnOutcomes.get(event.requestId);
    if (outcome !== undefined) {
      row.state = outcome;
      row.ok = outcome === 'done';
      row.endedAt = now;
      row.expiresAt = now + DOCK_TTL_MS;
      row.deadReckoned = true;
    }
    rows.push(row);
  }

  /**
   * Legacy pairing for an id-less `end`: the newest still-running row of that
   * name, or a row a turn outcome dead-reckoned (its end frame was late, and
   * this is its correction). No such row means the start was lost and the end
   * opens a terminal row of its own.
   */
  private legacyPairingRow(rows: DockToolRow[], name: string): DockToolRow | undefined {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.name === name && (row.state === 'running' || row.deadReckoned === true)) return row;
    }
    return undefined;
  }

  // ------------------------------------------------------------------
  // Subagent rows
  // ------------------------------------------------------------------

  /**
   * The subagent row of a subagent-internal call, synthesized first when its
   * `started` frame was lost: the call is still real and must not be dropped.
   */
  private subRowFor(
    dock: ChatDockState,
    id: string,
    event: ToolEventEvent,
    now: number,
  ): DockSubRow {
    const existing = dock.subs.find((row) => row.id === id);
    if (existing !== undefined) return existing;
    const label = event.subagentName?.trim() ?? '';
    dock.subs.push({
      id,
      tag: this.tagFor(dock, id),
      requestId: event.requestId,
      name: label !== '' ? label : FALLBACK_SUBAGENT_LABEL,
      model: null,
      state: 'running',
      startedAt: now,
      calls: [],
    });
    return dock.subs[dock.subs.length - 1];
  }

  /**
   * A `started` frame opens its row and binds the parked delegation metadata
   * to it. A row that already exists for that id (synthesized by a
   * subagent-internal call that arrived first) goes through `enrichSubRow`
   * instead: never restarted, reordered or duplicated.
   */
  private startSubRow(
    dock: ChatDockState,
    id: string,
    event: AgentEventEvent,
    now: number,
  ): DockSubRow {
    const label = event.name ?? FALLBACK_SUBAGENT_LABEL;
    const parked = this.takeDelegation(event.threadId, label);
    const model = parked?.meta.model ?? label;
    const row: DockSubRow = {
      id,
      tag: this.tagFor(dock, id),
      requestId: event.requestId,
      name: parked?.meta.subagentName ?? model,
      model,
      state: 'running',
      startedAt: now,
      calls: [],
    };
    if (parked?.task !== undefined) row.task = parked.task;
    if (parked?.callId !== null && parked?.callId !== undefined) row.delegateCallId = parked.callId;
    dock.subs.push(row);
    return dock.subs[dock.subs.length - 1];
  }

  /**
   * A `started` frame that lands behind the row it describes: a subagent's
   * internal `tool_event` can be delivered before its `agent_event started`
   * (the frame families are not ordered), and `subRowFor` has already
   * synthesized the row without any metadata. The row is enriched in place
   * with the label and the parked delegation: it keeps its position, its
   * `startedAt` and its state, is never duplicated, and a terminal row stays
   * terminal. A duplicate start on an already complete row consumes nothing.
   */
  private enrichSubRow(row: DockSubRow, event: AgentEventEvent): void {
    if (row.name !== FALLBACK_SUBAGENT_LABEL && row.model !== null) return;
    const label = event.name ?? FALLBACK_SUBAGENT_LABEL;
    const parked = this.takeDelegation(event.threadId, label);
    const model = parked?.meta.model ?? label;
    if (row.name === FALLBACK_SUBAGENT_LABEL) row.name = parked?.meta.subagentName ?? model;
    if (row.model === null) row.model = model;
    if (parked === null) return;
    if (row.task === undefined && parked.task !== undefined) row.task = parked.task;
    if (row.delegateCallId === undefined && parked.callId !== null) row.delegateCallId = parked.callId;
  }

  /** A finish without its start (D5): a terminal row appended at the end. */
  private synthesizeDoneSub(
    dock: ChatDockState,
    id: string,
    event: AgentEventEvent,
    now: number,
  ): void {
    dock.subs.push({
      id,
      tag: this.tagFor(dock, id),
      requestId: event.requestId,
      name: event.name ?? FALLBACK_SUBAGENT_LABEL,
      model: null,
      state: 'done',
      startedAt: now,
      endedAt: now,
      expiresAt: now + DOCK_TTL_MS,
      calls: [],
    });
  }

  /**
   * The row's permanent display tag: `sa-` plus the id prefix, extended while
   * that tag already belongs to another row of the same chat. The tag is a
   * pure function of the wire id (given the rows already there), so a
   * rehydrated row gets the same one.
   */
  private tagFor(dock: ChatDockState, id: string): string {
    return dockTagFor(dock.subs, id);
  }

  // ------------------------------------------------------------------
  // Delegation metadata
  // ------------------------------------------------------------------

  /**
   * A `delegate_task` start parks its parsed metadata under its call id (a
   * map, not a FIFO: the binding happens later by id). A failed end resolves
   * to the row bound to that call; only when nothing is bound does it fall
   * back to the oldest running row, the id-less legacy path.
   */
  private onDelegateFrame(
    threadId: string,
    dock: ChatDockState,
    event: ToolEventEvent,
    now: number,
  ): void {
    if (event.phase === 'start') {
      this.parkDelegation(threadId, event);
      return;
    }
    if (event.ok !== false) return;
    const callId = event.toolCallId ?? '';
    let row = callId !== '' ? dock.subs.find((sub) => sub.delegateCallId === callId) : undefined;
    if (row === undefined) row = dock.subs.find((sub) => sub.state === 'running');
    if (row === undefined) return;
    const wasRunning = row.state === 'running';
    row.state = 'error';
    row.error = shortErrorReason(event.resultPreview);
    if (wasRunning) {
      row.endedAt = now;
      row.expiresAt = now + DOCK_TTL_MS;
    }
  }

  private parkDelegation(threadId: string, event: ToolEventEvent): void {
    let parked = this.host.parkedDelegations.get(threadId);
    if (parked === undefined) {
      parked = new Map<string, ParkedDelegation>();
      this.host.parkedDelegations.set(threadId, parked);
    }
    const callId = event.toolCallId ?? '';
    parked.set(callId !== '' ? callId : localId('delegate'), {
      callId: callId !== '' ? callId : null,
      meta: parseDelegateArgs(event.args, event.subagentName),
      task: shortTaskLine(event.args),
    });
    while (parked.size > PARKED_DELEGATION_LIMIT) {
      const oldest = parked.keys().next().value;
      if (oldest === undefined) break;
      parked.delete(oldest);
    }
  }

  /**
   * Bind a spawning `agent_event` to one parked delegation: prefer an entry
   * whose parsed model matches the event label (the backend names the label
   * after the delegated model), otherwise take the oldest one.
   */
  private takeDelegation(threadId: string, label: string): ParkedDelegation | null {
    const parked = this.host.parkedDelegations.get(threadId);
    if (parked === undefined || parked.size === 0) return null;
    let key: string | undefined;
    for (const [candidate, entry] of parked) {
      const model = entry.meta.model;
      if (model !== null && model.toLowerCase() === label.toLowerCase()) {
        key = candidate;
        break;
      }
    }
    if (key === undefined) key = parked.keys().next().value;
    if (key === undefined) return null;
    const entry = parked.get(key);
    parked.delete(key);
    if (parked.size === 0) this.host.parkedDelegations.delete(threadId);
    return entry ?? null;
  }

  // ------------------------------------------------------------------
  // Bookkeeping
  // ------------------------------------------------------------------

  private settleRow(row: DockToolRow, outcome: DockOutcome, now: number): void {
    row.state = outcome === 'done' ? 'done' : 'error';
    row.ok = outcome === 'done';
    row.endedAt = now;
    row.expiresAt = now + DOCK_TTL_MS;
    row.deadReckoned = true;
  }

  /**
   * Remember the outcome of a request whose terminal frame was processed, so
   * a `start` reordered behind it cannot stay running forever. Refreshing an
   * existing id re-inserts it, so eviction drops the least recently recorded
   * request at the cap.
   */
  private recordOutcome(requestId: string, outcome: DockOutcome): void {
    const outcomes = this.host.turnOutcomes;
    outcomes.delete(requestId);
    outcomes.set(requestId, outcome);
    while (outcomes.size > TURN_OUTCOME_LIMIT) {
      const oldest = outcomes.keys().next().value;
      if (oldest === undefined) break;
      outcomes.delete(oldest);
    }
  }

  private expireTools(threadId: string, dock: ChatDockState, now: number): void {
    const kept: DockToolRow[] = [];
    const affected: string[] = [];
    for (const row of dock.tools) {
      if (row.expiresAt !== undefined && row.expiresAt <= now) {
        affected.push(row.requestId);
        continue;
      }
      kept.push(row);
    }
    dock.tools = kept;
    // The persisted transcript projection follows the store: a removed row is
    // no longer part of its message's `toolCalls`.
    for (const requestId of affected) this.host.events.projectMessage(threadId, requestId);
  }

  /** A removed subagent row takes its nested calls with it. */
  private expireSubs(dock: ChatDockState, now: number): void {
    const kept: DockSubRow[] = [];
    for (const sub of dock.subs) {
      if (sub.expiresAt !== undefined && sub.expiresAt <= now) continue;
      kept.push(sub);
    }
    dock.subs = kept;
  }
}
