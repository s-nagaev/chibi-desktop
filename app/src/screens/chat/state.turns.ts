/**
 * The turn registry: request-to-message correlation, live-turn retention
 * across chat switches and the superseded-request recovery path.
 *
 * Stateless by design: the correlation map, the live-turn stash, the supersede
 * record and the orphan maps live on the `ChatState` host.
 */
import type { ChatStateHost } from './state.host';
import type { ChibiTransport } from '../../transport/types';
import { freshSubagentPanel, type ChatMessage, type PendingEntry } from './state.types';

/** Supersede cap (requests whose late frames can still recover). */
const SUPERSEDED_LIMIT = 200;

export class TurnRegistry {
  constructor(
    private readonly host: ChatStateHost,
    private readonly client: ChibiTransport,
  ) {}

  entry(requestId: string): { entry: PendingEntry; message: ChatMessage } | null {
    const entry = this.host.pending.get(requestId);
    if (!entry) return null;
    // The open thread's messages live in the reactive array: resolve through
    // it so mutations re-render. A background turn's messages are retained in
    // the live-turn stash; mutating them there is enough (restored on open).
    const retained = this.host.liveTurns.get(entry.threadId);
    const message =
      this.host.messages.find((m) => m.id === entry.messageId) ??
      retained?.messages.find((m) => m.id === entry.messageId);
    if (!message) return null;
    return { entry, message };
  }

  /**
   * Keep the outgoing thread's live turn alive across a switch (see
   * `LiveTurn`). Without a live request, an older stash is either fully
   * persisted (a successful background save deletes it) or superseded; only a
   * failed background save (`needsPersist`) is worth keeping.
   */
  retainLiveTurn(): void {
    const id = this.host.threadId;
    if (id === '') return;
    const live = [...this.host.pending.values()].some((e) => e.threadId === id);
    // Stash the subagent panel with the turn: the rows are turn-scoped, and
    // background `agent_event` and delegation frames keep updating the
    // stashed copy until the thread reopens (`adoptThread`) or the activity
    // retires (`maybeDropBackgroundPanel`).
    const panel = this.host.subagentPanel;
    const panelLive =
      panel.rows.some((r) => r.state === 'running') || panel.pendingDelegations.length > 0;
    if (live || panelLive) {
      this.host.liveSubagentPanels.set(id, {
        rows: [...panel.rows],
        done: panel.done,
        error: panel.error,
        pendingDelegations: [...panel.pendingDelegations],
      });
    } else {
      this.host.liveSubagentPanels.delete(id);
    }
    if (live) {
      const messages = [...this.host.messages];
      this.host.liveTurns.set(id, { messages, needsPersist: false });
      this.host.markBackgroundStreaming(id, messages.some((m) => m.streaming));
      return;
    }
    const existing = this.host.liveTurns.get(id);
    if (!existing || !existing.needsPersist) this.host.liveTurns.delete(id);
    // No live request: whatever the stash held, nothing streams anymore.
    this.host.markBackgroundStreaming(id, false);
  }

  /**
   * Per-view reset on a thread switch: restore the incoming thread's stashed
   * subagent panel if its activity is still live, otherwise start from an
   * empty panel (finished subagents render from the thread history).
   * In-flight turns of other threads keep running (their pending correlation
   * and retained messages stay); `syncInFlight` recomputes the flag for the
   * newly open thread.
   */
  adoptThread(): void {
    const stashed = this.host.liveSubagentPanels.get(this.host.threadId);
    this.host.subagentPanel = stashed ?? freshSubagentPanel();
    this.host.liveSubagentPanels.delete(this.host.threadId);
    this.host.syncInFlight();
  }

  /**
   * Drop one thread's request bookkeeping. A new send in the same thread
   * supersedes its earlier in-flight requests (the pre-send reset); a thread
   * switch must NOT (see `retainLiveTurn`).
   */
  dropThreadRequests(threadId: string): void {
    for (const [requestId, entry] of [...this.host.pending]) {
      if (entry.threadId !== threadId) continue;
      this.host.pending.delete(requestId);
      // Tell the backend to stop computing the dropped request (fire and
      // forget, advisory like `cancel()`): without it the backend keeps
      // streaming a turn the user already replaced. A request the backend
      // already finished replies `error{unknown_request}`, which the error
      // path swallows; a still-running one replies `error{cancelled}`, which
      // settles the placeholder below through the late-terminal path.
      void this.client.invoke('cancel_request', { requestId }).catch(() => {});
      this.settleSuperseded(requestId, entry);
    }
    this.host.syncInFlight();
  }

  /**
   * Settle a request the newer send superseded instead of orphaning it. The
   * backend got a cancel (`dropThreadRequests` sends one), so it stops
   * computing, but frames that were already in flight keep arriving, and a
   * request the backend already finished only replies `unknown_request`
   * (swallowed in `onError`). The placeholder therefore settles right here
   * (no spinner
   * forever, the snapshot can carry it) with a visible superseded marker,
   * whatever already streamed stays in the bubble, and the correlation in
   * `requestMessages` (recorded at the ack) routes the late frames back into
   * the same message (`applyLateDelta` / `settleLateTerminal`) instead of
   * parking them in the orphan maps forever. The turn's stash placement is
   * untouched: settlement mutates whichever structure holds the message, so
   * a turn parked in `liveTurns` by a chat switch settles there and reaches
   * disk through the regular background-turn persistence.
   */
  settleSuperseded(requestId: string, entry: PendingEntry): void {
    const retained = this.host.liveTurns.get(entry.threadId);
    const message =
      this.host.messages.find((m) => m.id === entry.messageId) ??
      retained?.messages.find((m) => m.id === entry.messageId);
    // Drop the orphan state either way: without a placeholder the late
    // frames recover through the correlation, parking would only leak.
    const parked = this.host.orphanDeltas.get(requestId);
    const parkedTools = this.host.orphanToolEvents.get(requestId);
    const parkedAttachments = this.host.orphanAttachments.get(requestId);
    this.host.orphanDeltas.delete(requestId);
    this.host.orphanToolEvents.delete(requestId);
    this.host.orphanAttachments.delete(requestId);
    if (!message) return;
    // Whatever streamed before the supersede stays visible in the bubble.
    if (parked) message.content += parked.join('');
    if (parkedTools) {
      for (const event of parkedTools) this.host.applyToolEvent(message, event);
    }
    if (parkedAttachments) this.host.attachments.attachViews(message, parkedAttachments);
    message.streaming = false;
    message.error = { code: 'superseded', message: 'Superseded by a newer prompt' };
    this.markSuperseded(requestId);
  }

  /** Record a superseded request, evicting the oldest at the cap. */
  markSuperseded(requestId: string): void {
    this.host.supersededRequests.add(requestId);
    while (this.host.supersededRequests.size > SUPERSEDED_LIMIT) {
      const oldest = this.host.supersededRequests.values().next().value;
      if (oldest === undefined) break;
      this.host.supersededRequests.delete(oldest);
    }
  }

  /**
   * The message a settled request still owns, resolved through the retained
   * request correlation (`requestMessages`). Only a superseded request
   * recovers late frames: a message whose terminal frame was processed
   * normally has no supersede record, and a lagged frame behind it must not
   * append onto (or overwrite) the authoritative answer. The gate rides the
   * in-memory supersede record, so it survives a chat switch: the
   * rehydrated placeholder keeps its id and the correlation outlives the
   * switch (the session-only error marker on the message does not).
   */
  supersededMessage(requestId: string, threadId: string): ChatMessage | null {
    if (!this.host.supersededRequests.has(requestId)) return null;
    const messageId = this.host.requestMessages.get(requestId);
    if (messageId === undefined) return null;
    const retained = this.host.liveTurns.get(threadId);
    const message =
      this.host.messages.find((m) => m.id === messageId) ??
      retained?.messages.find((m) => m.id === messageId);
    return message ?? null;
  }

  /**
   * Route a delta of a superseded request into its settled placeholder
   * (returns false when the delta does not recover, leaving the ack-race
   * parking in charge). The streaming answer keeps filling the bubble until
   * the late terminal frame replaces the partial with the authoritative
   * content and clears the marker.
   */
  applyLateDelta(event: { requestId: string; threadId: string; text: string }): boolean {
    const message = this.supersededMessage(event.requestId, event.threadId);
    if (!message) return false;
    message.content += event.text;
    return true;
  }

  /**
   * Terminal frame (`result`/`error`) for a request without a pending entry:
   * it either settled earlier (the regular path ran) or was superseded. A
   * superseded placeholder carries the marker: fill it with the authoritative
   * outcome and clear the marker, so the computed answer is not silently
   * discarded. Returns false when nothing recovers (unknown correlation, no
   * marker), leaving the frame unhandled exactly like before.
   */
  settleLateTerminal(
    requestId: string,
    threadId: string,
    apply: (message: ChatMessage) => void,
  ): boolean {
    const message = this.supersededMessage(requestId, threadId);
    if (!message) return false;
    apply(message);
    message.streaming = false;
    message.error = undefined;
    // The late terminal frame retires the supersede record and whatever
    // still races the request.
    this.host.supersededRequests.delete(requestId);
    this.host.orphanDeltas.delete(requestId);
    this.host.orphanToolEvents.delete(requestId);
    this.host.orphanAttachments.delete(requestId);
    if (threadId === this.host.threadId) {
      void this.host.save();
    } else {
      const retained = this.host.liveTurns.get(threadId);
      if (retained) {
        this.host.markBackgroundStreaming(threadId, retained.messages.some((m) => m.streaming));
        void this.host.persistBackgroundTurn(threadId);
      }
    }
    return true;
  }
}
