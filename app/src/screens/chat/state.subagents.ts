/**
 * The subagent panel registry: the open thread's panel record, the per-thread
 * stashes of background panels and the row lifecycle driven by `agent_event`
 * frames and `delegate_task` tool events.
 *
 * Stateless by design: every record (the open panel, the stashes) lives on the
 * `ChatState` host and stays reactive there.
 */
import type { ToolEventEvent } from '../../transport/types';
import { UNLABELED_DELEGATION, parseDelegateArgs, shortErrorReason } from './state.delegate';
import type { ChatStateHost } from './state.host';
import { freshSubagentPanel, type DelegateMeta, type SubagentPanelState } from './state.types';

/**
 * Bounded panel (§8.1): a turn never renders more than this many rows. When
 * the cap is exceeded, the oldest finished row is evicted first (a running
 * row is only dropped when every row is still running, a rare deeply
 * concurrent run). The `done` count lives in a counter, so eviction never
 * corrupts the summary.
 */
const MAX_SUBAGENT_ROWS = 20;

export class SubagentRegistry {
  constructor(private readonly host: ChatStateHost) {}

  /**
   * The panel record a frame belongs to: the open thread's reactive record,
   * or the background thread's stash (created on demand, so a subagent that
   * spawns or finishes while its thread is in the background still has rows
   * to show when the thread reopens).
   */
  resolveSubagentPanel(threadId: string): SubagentPanelState {
    if (threadId === this.host.threadId) return this.host.subagentPanel;
    let panel = this.host.liveSubagentPanels.get(threadId);
    if (!panel) {
      panel = freshSubagentPanel();
      this.host.liveSubagentPanels.set(threadId, panel);
    }
    return panel;
  }

  /**
   * Retire a background thread's stash once nothing about it is live anymore:
   * no rows, no parked delegation metadata, no pending request and no running
   * row. Finished rows of a settled turn render from the thread history, so
   * keeping their stash would only resurrect stale pills on the next open.
   */
  maybeDropBackgroundPanel(threadId: string): void {
    if (threadId === this.host.threadId) return;
    const panel = this.host.liveSubagentPanels.get(threadId);
    if (!panel) return;
    if (panel.rows.length === 0 && panel.pendingDelegations.length === 0) {
      this.host.liveSubagentPanels.delete(threadId);
      return;
    }
    const live = [...this.host.pending.values()].some((e) => e.threadId === threadId);
    const running = panel.rows.some((r) => r.state === 'running');
    if (!live && !running) this.host.liveSubagentPanels.delete(threadId);
  }

  /**
   * Consume the oldest pending delegation metadata, preferring an entry whose
   * parsed model matches the spawning `agent_event` label (the backend names
   * the label after the delegated model, so a mismatch means the FIFO got
   * out of order and the oldest entry is the safer pick).
   */
  takeDelegation(panel: SubagentPanelState, model: string): DelegateMeta {
    if (panel.pendingDelegations.length === 0) return UNLABELED_DELEGATION;
    const index = panel.pendingDelegations.findIndex(
      (m) => m.model !== null && m.model.toLowerCase() === model.toLowerCase(),
    );
    const [meta] =
      index === -1
        ? panel.pendingDelegations.splice(0, 1)
        : panel.pendingDelegations.splice(index, 1);
    return meta;
  }

  /**
   * One row per `started`. With the per-instance `id` (task-2 backends) the
   * row is keyed by it, so two same-named concurrent subagents stay distinct;
   * without one (older backends) the name is the only key available and a
   * repeat start re-opens that row instead of duplicating it. The row's
   * display name is the delegation's `subagent_name` when the backend labeled
   * it, otherwise the model label; `meta` also carries the parsed delegated
   * model for the secondary line. A re-opened row restarts its timer.
   */
  startSubagentRow(
    panel: SubagentPanelState,
    id: string | undefined,
    name: string,
    meta: DelegateMeta = UNLABELED_DELEGATION,
  ): void {
    const model = meta.model ?? name;
    const display = meta.subagentName ?? model;
    const startedAt = Date.now();
    if (id !== undefined) {
      const existing = panel.rows.find((r) => r.id === id);
      if (existing) {
        existing.name = display;
        existing.model = model;
        existing.startedAt = existing.state === 'running' ? existing.startedAt : startedAt;
        existing.state = 'running';
        return;
      }
      panel.rows.push({ id, name: display, model, state: 'running', startedAt });
      this.trimSubagentRows(panel);
      return;
    }
    const row =
      panel.rows.find((r) => r.model === model) ?? panel.rows.find((r) => r.name === name);
    if (row) {
      row.name = display;
      row.model = model;
      row.startedAt = row.state === 'running' ? row.startedAt : startedAt;
      row.state = 'running';
    } else {
      panel.rows.push({ name: display, model, state: 'running', startedAt });
      this.trimSubagentRows(panel);
    }
  }

  /**
   * Retire a finished row: id-matched first, otherwise the OLDEST still-running
   * row with that name (the name fallback for an older backend whose `finished`
   * frame omits the id). An unmatched finish is still recorded as a done row
   * rather than dropped. An already-failed row keeps its error state (the
   * delegation's failed `end` frame is the truer outcome than the generic
   * finished).
   */
  finishSubagentRow(panel: SubagentPanelState, id: string | undefined, name: string): void {
    let index = -1;
    if (id !== undefined) {
      index = panel.rows.findIndex((r) => r.id === id);
    } else {
      // The display name may have been enriched away from the wire label, so
      // the model (which keeps the label) is matched first.
      index = panel.rows.findIndex(
        (r) => (r.model === name || r.name === name) && r.state === 'running',
      );
      if (index === -1) index = panel.rows.findIndex((r) => r.model === name || r.name === name);
    }
    if (index !== -1) {
      const row = panel.rows[index];
      if (row.state === 'running') {
        panel.done++;
        row.state = 'done';
      }
      return;
    }
    panel.rows.push(
      id !== undefined ? { id, name, model: null, state: 'done' } : { name, model: null, state: 'done' },
    );
    panel.done++;
    this.trimSubagentRows(panel);
  }

  /** The authoritative zero-active retire: every running row becomes done. */
  retireAllRunningRows(panel: SubagentPanelState): void {
    for (const row of panel.rows) {
      if (row.state === 'running') {
        row.state = 'done';
        panel.done++;
      }
    }
  }

  /**
   * Delegation lifecycle from `delegate_task` `tool_event` frames: a `start`
   * parks its metadata for the subagent row the matching `agent_event` will
   * open; an `end` with `ok: false` fails the OLDEST still-running row (the
   * delegate calls run concurrently, so the arrival order of the ends maps to
   * spawn order only as a heuristic). A failed end never arrives alone: the
   * generic `agent_event` finished is ignored for a row already failed. A
   * successful end needs no row work (the finished event retires the row).
   */
  onDelegateToolEvent(panel: SubagentPanelState, event: ToolEventEvent): void {
    if (event.phase === 'start') {
      panel.pendingDelegations.push(parseDelegateArgs(event.args, event.subagentName));
      while (panel.pendingDelegations.length > MAX_SUBAGENT_ROWS) {
        panel.pendingDelegations.shift();
      }
      return;
    }
    if (event.ok !== false) return;
    const row = panel.rows.find((r) => r.state === 'running');
    if (!row) return;
    row.state = 'error';
    row.error = shortErrorReason(event.resultPreview);
    panel.error++;
  }

  /** Enforce the bounded list: oldest finished rows go first. */
  trimSubagentRows(panel: SubagentPanelState): void {
    while (panel.rows.length > MAX_SUBAGENT_ROWS) {
      const doneIdx = panel.rows.findIndex((r) => r.state === 'done');
      panel.rows.splice(doneIdx === -1 ? 0 : doneIdx, 1);
    }
  }
}
