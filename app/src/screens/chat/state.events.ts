/**
 * The transport event router: every `backend://*` handler that mutates state,
 * the sidebar working-status projection, and the snapshot builder and
 * persister the terminal frames drive.
 *
 * Stateless by design: the coordinator owns the whole state graph; this class
 * reaches it through the host reference.
 */
import { threads } from '../../stores/threads.svelte';
import type {
  AgentEventEvent,
  DefaultModel,
  ModelEntry,
  ReadyInfo,
  StoredMessage,
  StoredThread,
  ThreadRenamedEvent,
  ToolEventEvent,
  UsageWire,
} from '../../transport/types';
import { attachmentViewFromStored, toStoredAttachment } from './media';
import { fromStoredError, toStoredError } from './messageError';
import type { ChatStateHost } from './state.host';
import { newId } from './state.ids';
import type { ChatMessage, ToolCall } from './state.types';

/** Correlation cap (requests whose tool events can still be reattached). */
const REQUEST_MESSAGE_LIMIT = 200;

export class ChatEventRouter {
  constructor(private readonly host: ChatStateHost) {}

  onStatus(event: { requestId: string; threadId: string; state: string }): void {
    if (this.host.foreignFrame(event.threadId)) return;
    if (event.threadId !== this.host.threadId) return;
    // Lifecycle info only; deltas and the terminal frame carry the content.
  }

  onDelta(event: { requestId: string; threadId: string; text: string }): void {
    // Another pane owns this thread: drop the frame before any lookup or
    // stash (the orphan parking below must never hold foreign traffic).
    if (this.host.foreignFrame(event.threadId)) return;
    const found = this.host.turns.entry(event.requestId);
    if (!found) {
      // A superseded request may still stream deltas that left the backend
      // before its cancel landed: recover the delta into its settled
      // placeholder through the retained correlation instead of parking it
      // forever.
      if (this.host.turns.applyLateDelta(event)) return;
      // Unknown traffic from another thread is not ours to keep; only the
      // open thread's racing deltas are parked for the ack flush.
      if (event.threadId !== this.host.threadId) return;
      const stash = this.host.orphanDeltas.get(event.requestId) ?? [];
      stash.push(event.text);
      this.host.orphanDeltas.set(event.requestId, stash);
      return;
    }
    found.message.content += event.text;
  }

  onResult(event: {
    requestId: string;
    threadId: string;
    content: string;
    model?: string;
    usage?: UsageWire;
    thoughts?: string;
  }): void {
    if (this.host.foreignFrame(event.threadId)) return;
    const found = this.host.turns.entry(event.requestId);
    if (!found) {
      // No pending entry: a superseded request's late answer recovers into
      // its settled placeholder; anything else was already settled and stays
      // untouched.
      this.host.turns.settleLateTerminal(event.requestId, event.threadId, (message) => {
        message.content = event.content;
        message.model = event.model;
        // Terminal-only: thoughts never stream, they arrive whole with the
        // result.
        message.thoughts = event.thoughts;
        // The superseded turn is an older one: its model never touches the
        // open thread's selector and its usage never feeds the meter.
      });
      return;
    }
    const { entry, message } = found;
    message.content = event.content;
    message.model = event.model;
    // Terminal-only: thoughts never stream, they arrive whole with the result.
    message.thoughts = event.thoughts;
    // The result frame names the model the backend actually ran, which is the
    // id the selector shows: keep the single id space (and `lastModel`) in it.
    // A background turn's model never touches the open thread's selector.
    if (event.model !== undefined && entry.threadId === this.host.threadId) this.host.model = event.model;
    message.streaming = false;
    this.host.pending.delete(event.requestId);
    this.syncInFlight();
    // The terminal frame is the turn outcome of its request's dock rows: the
    // still-running tool rows close out as done and the message's persisted
    // projection follows. Subagent rows are untouched: background subagents
    // outlive the result frame and keep reporting their own terminal event.
    this.host.dockRegistry.applyTurnOutcome(entry.threadId, event.requestId, 'done');
    message.toolCalls = this.projectToolCalls(entry.threadId, event.requestId);
    if (entry.threadId !== this.host.threadId) {
      // The turn finished while its thread was in the background: persist it
      // there (the regular save below snapshots the open thread only).
      this.markBackgroundStreaming(entry.threadId, false);
      void this.host.persistBackgroundTurn(entry.threadId);
      return;
    }
    if (event.usage) this.host.lastUsage = event.usage;
    // The turn's uploads are now backend-persisted under their uuid names:
    // refresh the chips so they keep rendering past the send.
    this.host.attachments.refreshSettledTurnAttachments(entry);
    void this.save();
  }

  onError(event: {
    requestId: string;
    threadId: string;
    code: string;
    message: string;
  }): void {
    if (this.host.foreignFrame(event.threadId)) return;
    const found = this.host.turns.entry(event.requestId);
    if (!found) {
      // The `unknown_request` reply to a cancel of an already-finished
      // request is bookkeeping, not a failure: swallow it so it never
      // paints a red error strip (the placeholder keeps its superseded
      // marker until the real terminal frame lands).
      if (event.code === 'unknown_request') return;
      // No pending entry: a superseded request's late failure settles its
      // placeholder with the real error (the marker goes); anything else was
      // already settled and stays untouched.
      this.host.turns.settleLateTerminal(event.requestId, event.threadId, (message) => {
        message.error = { code: event.code, message: event.message };
      });
      return;
    }
    const { entry, message } = found;
    message.error = { code: event.code, message: event.message };
    message.streaming = false;
    this.host.pending.delete(event.requestId);
    this.syncInFlight();
    // A failed turn closes out its still-running dock rows as errors and
    // re-projects the message; subagent rows are untouched.
    this.host.dockRegistry.applyTurnOutcome(entry.threadId, event.requestId, 'error');
    message.toolCalls = this.projectToolCalls(entry.threadId, event.requestId);
    if (entry.threadId === this.host.threadId) {
      // A failed turn still consumed (and persisted) its staged uploads at
      // request validation: refresh the chips the same way a settled turn
      // does, so an errored send does not leave dead chips behind.
      this.host.attachments.refreshSettledTurnAttachments(entry);
      void this.save();
    } else {
      this.markBackgroundStreaming(entry.threadId, false);
      void this.host.persistBackgroundTurn(entry.threadId);
    }
  }

  onBackgroundMessage(event: {
    threadId?: string;
    content: string;
    model?: string;
    thoughts?: string;
  }): void {
    if (event.threadId === undefined) {
      // An untagged background frame names no thread: neither the live-turn
      // registry (keyed by id) nor any other client state can identify the
      // originating turn. Writing the answer into the open thread would
      // plant thread A's response in whatever thread B the user has since
      // switched to, so the frame is dropped for snapshot purposes instead.
      console.warn('[chat] background message without a thread id: origin unknown, dropped');
      return;
    }
    // Another pane shows this thread: the answer is its pane's business.
    // Without this guard the non-owner parks the frame into its live-turn
    // registry and persists it, duplicating the message across panes and
    // into the shared snapshot (the cross-pane leak this guard exists for).
    if (event.threadId !== this.host.threadId && this.host.foreignFrame(event.threadId)) return;
    if (event.threadId !== this.host.threadId) {
      // A background continuation completed while its thread was not focused:
      // park the answer on that thread's live turn and persist it there (Bug
      // C). Without this the frame is dropped outright: the answer never
      // renders on switch-back and the sidebar never flags the row unread
      // (the unread marker rides the same save-grows-messageCount mechanism
      // as normal messages).
      const message: ChatMessage = {
        id: newId(),
        role: 'assistant',
        content: event.content,
        createdAt: Date.now(),
        model: event.model,
        streaming: false,
        lost: false,
        thoughts: event.thoughts,
      };
      // Media frames of the scheduled turn may have landed before the answer
      // (order not guaranteed): they park per thread and drain here.
      this.host.attachments.drainBackgroundAttachments(event.threadId, message);
      const retained = this.host.liveTurns.get(event.threadId);
      if (retained) {
        retained.messages.push(message);
      } else {
        this.host.liveTurns.set(event.threadId, { messages: [message], needsPersist: false });
      }
      void this.host.persistBackgroundTurn(event.threadId);
      return;
    }
    const message: ChatMessage = {
      id: newId(),
      role: 'assistant',
      content: event.content,
      createdAt: Date.now(),
      model: event.model,
      streaming: false,
      lost: false,
      thoughts: event.thoughts,
    };
    this.host.attachments.drainBackgroundAttachments(this.host.threadId, message);
    this.host.messages.push(message);
    void this.save();
  }

  /**
   * Subagent lifecycle (`backend://agent_event`): routed by thread, not gated
   * on the open one: a background thread's rows live in its own dock record,
   * so a chat switch never has to move or stash anything. The rows are keyed
   * by the per-instance id; the id-less frames of an older bridge fall back to
   * the name (see `DockRegistry`).
   */
  onAgentEvent(event: AgentEventEvent): void {
    // Another pane owns this thread: drop before the dock record is created.
    if (this.host.foreignFrame(event.threadId)) return;
    this.host.dockRegistry.applyAgentFrame(event);
  }

  /**
   * Tool-call lifecycle (`backend://tool_event`): the frame goes to the chat's
   * dock store first, unconditionally: the store needs no request ack, no
   * message and no open thread, so even a background or reordered frame lands
   * in its own record. The message-level work below only keeps the persisted
   * `message.toolCalls` projection in step: the frame is projected onto its
   * turn's message when the request is still pending, reattached through the
   * retained correlation after the request left `pending`, or parked until the
   * `send_request` ack (a tool event can race ahead of it exactly like a
   * delta).
   */
  onToolEvent(event: ToolEventEvent): void {
    // Another pane owns this thread: drop before the dock store or the orphan
    // parking sees the frame.
    if (this.host.foreignFrame(event.threadId)) return;
    this.host.dockRegistry.applyToolFrame(event.threadId, event);
    const found = this.host.turns.entry(event.requestId);
    if (!found) {
      // The request already settled (or was superseded): reattach the event
      // to its turn's message from the retained correlation, draining any
      // events parked while the lookup failed, in arrival order.
      if (this.applyLateToolEvent(event)) return;
      // Unknown traffic from another thread is not ours to keep; only the
      // open thread's racing tool events are parked for the ack flush.
      if (event.threadId !== this.host.threadId) return;
      const stash = this.host.orphanToolEvents.get(event.requestId) ?? [];
      stash.push(event);
      this.host.orphanToolEvents.set(event.requestId, stash);
      return;
    }
    this.applyToolEvent(found.message, event);
  }

  /**
   * Correlate a tool event to its turn's message after the pending entry is
   * gone (terminal frame processed first, or the request superseded by a
   * newer send). Returns false when the correlation is unknown: the event is
   * then parked for the ack flush as before. Events for requests this shell
   * never submitted (subagent-internal ids) have no correlation and stay
   * parked; the bridge already drops the unroutable ones.
   */
  applyLateToolEvent(event: ToolEventEvent): boolean {
    const messageId = this.host.requestMessages.get(event.requestId);
    if (messageId === undefined) return false;
    const retained = this.host.liveTurns.get(event.threadId);
    const message =
      this.host.messages.find((m) => m.id === messageId) ??
      retained?.messages.find((m) => m.id === messageId);
    if (message) {
      this.drainParkedToolEvents(event.requestId, message, event);
      if (event.threadId === this.host.threadId) {
        // The turn is already snapshotted (its terminal frame was processed):
        // persist the late outcome instead of waiting for the next turn, or a
        // chat switch would rehydrate the stale running/stuck state.
        void this.save();
      } else if (retained) {
        // Background turn: re-persist through the load-merge-save round trip.
        void this.host.persistBackgroundTurn(event.threadId);
      }
      return true;
    }
    // The open thread's miss stays parked (the message may still appear).
    if (event.threadId === this.host.threadId) return false;
    // A settled background turn whose in-memory copy is already gone: apply
    // the late outcome straight onto the stored snapshot.
    void this.applyLateToolEventStored(event, messageId);
    return true;
  }

  /** Replay parked events (arrival order), then the late one, onto a message. */
  drainParkedToolEvents(
    requestId: string,
    message: ChatMessage,
    event: ToolEventEvent,
  ): void {
    const parked = this.host.orphanToolEvents.get(requestId);
    if (parked) {
      this.host.orphanToolEvents.delete(requestId);
      for (const parkedEvent of parked) this.applyToolEvent(message, parkedEvent);
    }
    this.applyToolEvent(message, event);
  }

  /**
   * Apply a late tool event to an already-persisted message of a background
   * thread (its in-memory copy was dropped after the last save). A no-op when
   * the snapshot has no such message or the thread was opened meanwhile.
   */
  async applyLateToolEventStored(event: ToolEventEvent, messageId: string): Promise<void> {
    try {
      // The load-modify-save runs under the thread's store lock and re-reads
      // the snapshot inside it, so the event is applied to the latest stored
      // state instead of a stale copy another queued save is replacing.
      await threads.serialize(event.threadId, async ({ load, save }) => {
        const stored = await load(event.threadId);
        if (this.host.threadId === event.threadId) return;
        const index = stored.messages.findIndex((m) => m.id === messageId);
        if (index === -1) return;
        const raw = stored.messages[index];
        const message: ChatMessage = {
          id: raw.id,
          role: raw.role === 'user' ? 'user' : 'assistant',
          content: raw.content,
          createdAt: raw.createdAt ?? 0,
          model: raw.model ?? undefined,
          streaming: false,
          lost: false,
          attachments: raw.attachments?.length
            ? raw.attachments.map(attachmentViewFromStored)
            : undefined,
          toolCalls: raw.toolCalls?.length
            ? raw.toolCalls.map((call) => ({
                id: call.id,
                name: call.name,
                args: call.args ?? undefined,
                ok: call.ok ?? undefined,
                resultPreview: call.resultPreview ?? undefined,
                running: call.running ?? false,
              }))
            : undefined,
          // Rebuild the marker from the snapshot too: this routine writes the
          // message back, so a stored marker it does not copy would be erased
          // by any late tool event of a background thread.
          error: fromStoredError(raw.error),
        };
        this.drainParkedToolEvents(event.requestId, message, event);
        stored.messages[index] = this.toStoredMessage(message);
        await save({
          ...stored,
          updatedAt: Date.now(),
          // The late frame already updated the in-memory record, so the
          // overlay is what makes the late outcome reach the snapshot.
          dock: this.host.dockSnapshotFor(event.threadId, stored.dock),
        });
      });
    } catch {
      // Best effort: the stored snapshot updates on the next save.
    }
  }

  /**
   * Remember which message owns a request's tool events. Refreshing an
   * existing id re-inserts it (Map iteration order), so the FIFO eviction
   * drops the least recently used correlation at the cap.
   */
  trackRequestMessage(requestId: string, messageId: string): void {
    this.host.requestMessages.delete(requestId);
    this.host.requestMessages.set(requestId, messageId);
    while (this.host.requestMessages.size > REQUEST_MESSAGE_LIMIT) {
      const oldest = this.host.requestMessages.keys().next().value;
      if (oldest === undefined) break;
      this.host.requestMessages.delete(oldest);
    }
  }

  /**
   * Re-project one message's persisted `toolCalls` from the chat dock's
   * main-level rows of the frame's request. The frame itself reached the dock
   * in `onToolEvent` (the store's single apply point); every replay path (the
   * ack replay, the parked drain, a superseded settle) reaches here with a
   * frame that is already in the store, so this only reassigns the projection:
   * a legacy id-less frame applied twice would otherwise duplicate its row.
   */
  applyToolEvent(message: ChatMessage, event: ToolEventEvent): void {
    // Reassign the whole list rather than mutating a `$state` array in place:
    // an assignment expression on a `$state` property yields the raw array,
    // and pushing into it bypasses the proxy (`assignment_value_stale`).
    message.toolCalls = this.projectToolCalls(event.threadId, event.requestId);
  }

  /**
   * Rebuild the `toolCalls` projection of whichever message owns a request,
   * resolved through the retained request correlation (the open transcript or
   * the retained live turn). A missing message is not an error: the dock row
   * is still correct and the projection catches up on the next frame.
   */
  projectMessage(threadId: string, requestId: string): void {
    const messageId = this.host.requestMessages.get(requestId);
    if (messageId === undefined) return;
    const retained = this.host.liveTurns.get(threadId);
    const message =
      this.host.messages.find((m) => m.id === messageId) ??
      retained?.messages.find((m) => m.id === messageId);
    if (message === undefined) return;
    message.toolCalls = this.projectToolCalls(threadId, requestId);
  }

  /**
   * The projection itself: every main-level dock row of the request, arrival
   * order, mapped to the persisted `ToolCall` shape. Nested subagent calls are
   * not part of it.
   */
  projectToolCalls(threadId: string, requestId: string): ToolCall[] | undefined {
    const dock = this.host.docks[threadId];
    if (dock === undefined) return undefined;
    const rows = dock.tools.filter((row) => row.requestId === requestId);
    if (rows.length === 0) return undefined;
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      args: row.args,
      ok: row.ok,
      resultPreview: row.resultPreview,
      running: row.state === 'running',
    }));
  }

  onConnection(event: { state: string }): void {
    if (event.state !== 'disconnected') return;
    const entries = [...this.host.pending.values()];
    if (entries.length === 0) return;
    // Every live request is dead: mark its message lost, whether the thread
    // is open (the banner) or in the background (persisted with the turn).
    const lostThreads = new Set<string>();
    let openCount = 0;
    let openPrompt: string | null = null;
    for (const pending of entries) {
      const found = this.host.turns.entry(pending.requestId);
      if (found) {
        found.message.lost = true;
        found.message.streaming = false;
      }
      if (pending.threadId === this.host.threadId) {
        openCount++;
        openPrompt = pending.prompt;
      } else {
        lostThreads.add(pending.threadId);
      }
    }
    this.host.pending.clear();
    this.host.orphanDeltas.clear();
    this.host.orphanToolEvents.clear();
    this.host.orphanAttachments.clear();
    // A new connection means a fresh backend process: no superseded request
    // will ever deliver its late terminal frame anymore.
    this.host.supersededRequests.clear();
    this.host.lostCount = openCount;
    this.host.lostPrompt = openPrompt;
    this.syncInFlight();
    for (const threadId of lostThreads) {
      // Every background request of the thread just died: nothing streams.
      this.markBackgroundStreaming(threadId, false);
      void this.host.persistBackgroundTurn(threadId);
    }
  }

  onCwdUpdate(event: { threadId?: string; cwd: string }): void {
    if (event.threadId !== undefined && event.threadId !== this.host.threadId) return;
    this.host.cwd = event.cwd;
  }

  onThreadRenamed(event: ThreadRenamedEvent): void {
    // Another pane owns this thread: its own instance applies (and persists)
    // the rename; a second writer here would race it for nothing.
    if (this.host.foreignFrame(event.threadId)) return;
    if (event.threadId !== this.host.threadId) {
      // A background thread has no in-memory copy: persist the rename so the
      // stored snapshot (and every later reopen) carries the new name.
      void threads.renameStored(event.threadId, event.name);
      return;
    }
    this.host.titleOverride = event.name;
    threads.applyRename(event.threadId, event.name);
    // The regular snapshot only rides send/terminal frames; persist here too,
    // so a rename landing after the last turn is not lost: the next reopen
    // restores `titleOverride` from the stored title, and a stale store would
    // bring the old name back (the stale active-title bug).
    void this.save();
  }

  /** A re-fetch (`list_models`) fans the same catalog out as this event. */
  onModels(event: { models: ModelEntry[]; default?: DefaultModel | null }): void {
    this.host.models = event.models;
    this.host.defaultModel = event.default ?? null;
    this.host.api.preselectDefault();
    this.host.modelsLoaded = true;
  }

  /** The catalog became available after the first attempt missed it. */
  onReady(event: ReadyInfo): void {
    // A fresh handshake re-advertises everything: re-apply the optional gates
    // even when the catalog was already loaded.
    this.host.applyCapabilities(event);
    // Re-fetch on every ready/reconnect, not only when the list is empty: the
    // backend's `list_models` is uncached, so a partial round (one provider's
    // enumeration failed) can leave a non-empty but incomplete catalog stuck
    // for the whole session. The next full fetch replaces it, no merge.
    if (event.models) void this.host.api.refreshModels();
    // A reconnect re-handshakes the backend: the open thread's persisted
    // media may have grown in a previous session or on another surface.
    if (event.media && this.host.threadId !== '') void this.host.attachments.recoverAttachments();
  }

  syncInFlight(): void {
    this.host.inFlight = [...this.host.pending.values()].some((e) => e.threadId === this.host.threadId);
  }

  /**
   * Sidebar working status of one thread, derived from the turn state the
   * request pipeline already maintains (no polling): the open thread is
   * streaming while a request of its own is in flight, a background thread
   * is working while its retained live turn still holds a streaming message.
   * The thread's dock counts as work too (Bug B): a running subagent row, or
   * a running main-level tool row of a request that is still pending, keeps
   * the "working" status of the open thread and of any background thread its
   * own dock record names. Reads only reactive state, so template callers
   * re-render on transitions.
   */
  workingStatus(threadId: string): 'streaming' | 'working' | null {
    if (threadId === this.host.threadId) {
      if (this.host.inFlight || this.host.messages.some((m) => m.streaming)) return 'streaming';
      return this.dockWorking(threadId) ? 'working' : null;
    }
    if (this.host.backgroundStreaming.includes(threadId)) return 'working';
    return this.dockWorking(threadId) ? 'working' : null;
  }

  /**
   * True while the thread's dock shows live work: a running subagent row, or
   * a running main-level tool row whose request is still pending (a row left
   * running by a lost connection claims nothing).
   */
  private dockWorking(threadId: string): boolean {
    const dock = this.host.docks[threadId];
    if (dock === undefined) return false;
    if (dock.subs.some((row) => row.state === 'running')) return true;
    return dock.tools.some(
      (row) => row.state === 'running' && this.host.pending.has(row.requestId),
    );
  }

  /** Add or remove one thread id on the sidebar's working projection. */
  markBackgroundStreaming(threadId: string, streaming: boolean): void {
    const idx = this.host.backgroundStreaming.indexOf(threadId);
    if (streaming && idx === -1) this.host.backgroundStreaming.push(threadId);
    if (!streaming && idx !== -1) this.host.backgroundStreaming.splice(idx, 1);
  }

  newThreadIfNeeded(): void {
    if (this.host.threadId !== '') return;
    // The screen starts with no thread id: creating the implicit thread for
    // the first send must not discard a model picked before that send.
    const selected = this.host.model;
    this.host.newThread();
    this.host.model = selected;
  }

  toStoredMessage(message: ChatMessage): StoredMessage {
    return {
      id: message.id,
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
      model: message.model ?? null,
      provider: null,
      thoughts: message.thoughts ?? null,
      usage: null,
      // The turn's tool calls ride the snapshot (the thread store keeps the
      // field verbatim in `StoredMessage.extra`), so they survive a chat
      // switch, a reopen and an app restart instead of living only in the
      // turn-scoped live state.
      toolCalls: message.toolCalls?.length
        ? message.toolCalls.map((call) => ({
            id: call.id,
            name: call.name,
            args: call.args ?? null,
            ok: call.ok ?? null,
            resultPreview: call.resultPreview ?? null,
            running: call.running,
          }))
        : null,
      // The message's media rides the snapshot the same way (the thread
      // store keeps the field verbatim in `StoredMessage.extra`), so media
      // survives a chat switch, a reopen and an app restart.
      attachments: message.attachments?.length
        ? message.attachments.map(toStoredAttachment)
        : null,
      // The turn's terminal failure marker rides the snapshot like the tool
      // calls: without it a reopened interrupted/failed turn reads as a
      // plain completed answer (the stored and the live copy diverge).
      error: toStoredError(message.error),
    };
  }

  /** Best-effort snapshot; `not_connected` and friends stay non-fatal. */
  async save(): Promise<void> {
    const stored: StoredThread = {
      id: this.host.threadId,
      title: this.host.title,
      createdAt: this.host.threadCreatedAt,
      updatedAt: Date.now(),
      messages: this.host.messages
        .filter((m) => !m.streaming)
        .map((m) => this.toStoredMessage(m)),
      lastModel: this.host.model ?? null,
      group: this.host.groupOverride,
      // A fresh literal, so the dock is written explicitly: a field missing
      // here is erased from the snapshot on every save. The open thread's
      // record is always hydrated on open, so no fallback is needed.
      dock: this.host.dockSnapshotFor(this.host.threadId),
      lastUsage: this.host.lastUsage
        ? {
            inputTokens: this.host.lastUsage.inputTokens,
            outputTokens: this.host.lastUsage.outputTokens,
            contextWindow: this.host.lastUsage.contextWindow ?? null,
          }
        : null,
    };
    try {
      await threads.save(stored);
    } catch {
      // The thread store persists on the next terminal state.
    }
  }
}
