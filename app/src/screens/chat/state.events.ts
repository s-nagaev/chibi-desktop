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
import type { ChatStateHost } from './state.host';
import { newId } from './state.ids';
import { DELEGATE_TOOL } from './state.delegate';
import type { ChatMessage } from './state.types';
import { freshSubagentPanel } from './state.types';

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
    if (entry.threadId !== this.host.threadId) {
      // The turn finished while its thread was in the background: persist it
      // there (the regular save below snapshots the open thread only). Its
      // panel stash goes too, unless subagents still report (their events
      // keep updating the stashed rows until the zero-active retire).
      this.markBackgroundStreaming(entry.threadId, false);
      const panel = this.host.liveSubagentPanels.get(entry.threadId);
      if (panel && panel.rows.every((r) => r.state !== 'running')) {
        this.host.liveSubagentPanels.delete(entry.threadId);
      }
      void this.host.persistBackgroundTurn(entry.threadId);
      return;
    }
    if (event.usage) this.host.lastUsage = event.usage;
    // Turn completion (researched backend semantics): the backend seals the
    // request state right before writing the result frame. Activity that
    // already drained is cleared now; background subagents that outlive the
    // result keep reporting (the backend still accepts their events), and
    // its authoritative zero-active finished retires them. The next turn's
    // send (or a thread switch) resets whatever remains.
    if (this.host.subagentPanel.rows.every((r) => r.state !== 'running')) {
      this.host.subagentPanel = freshSubagentPanel();
    }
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

  onAgentEvent(event: AgentEventEvent): void {
    // Another pane owns this thread: drop before `resolveSubagentPanel`
    // creates (and keeps growing) a background stash for it.
    if (this.host.foreignFrame(event.threadId)) return;
    // Frames are routed by thread, not gated on the open one: a background
    // thread's events update its stashed panel (see `resolveSubagentPanel`),
    // which is what keeps in-flight rows alive across a chat switch.
    const panel = this.host.subagents.resolveSubagentPanel(event.threadId);
    // The backend's force-emitted zero-active `finished` (name omitted) is
    // the authoritative retire signal: it closes out a turn's background
    // subagent activity after the result frame sealed the request (the
    // Python stdio runner emits it with name=None, force=True).
    if (event.name === undefined && event.active === 0) {
      this.host.subagents.retireAllRunningRows(panel);
      this.host.subagents.maybeDropBackgroundPanel(event.threadId);
      return;
    }
    const name = event.name ?? 'subagent';
    if (event.event === 'started') {
      this.host.subagents.startSubagentRow(panel, event.id, name, this.host.subagents.takeDelegation(panel, name));
      return;
    }
    if (event.event === 'finished') {
      this.host.subagents.finishSubagentRow(panel, event.id, name);
      // A zero-active finished retires every row still running.
      if (event.active === 0) this.host.subagents.retireAllRunningRows(panel);
      this.host.subagents.maybeDropBackgroundPanel(event.threadId);
    }
  }

  /**
   * Foreground tool-call lifecycle (`backend://tool_event`): `start` opens a
   * running entry on the request's assistant message, `end` closes the newest
   * still-running entry with the same name (the main agent loop runs one
   * foreground tool at a time), or records the outcome alone when its start was
   * lost. A tool event can race ahead of the `send_request` ack exactly like a
   * delta, so it is parked until the request entry appears. A tool event can
   * also arrive after the request left `pending` (a lagged frame behind the
   * terminal one, or a superseded request): it is then reattached through the
   * retained request correlation instead of being parked forever.
   */
  onToolEvent(event: ToolEventEvent): void {
    // Another pane owns this thread: drop before the delegation stash or the
    // orphan parking sees the frame.
    if (this.host.foreignFrame(event.threadId)) return;
    // Delegation frames double as subagent-panel metadata; they are routed by
    // thread (the open thread's record, or the background thread's stash), so
    // the panel keeps its enrichment across a chat switch in both directions.
    if (event.name === DELEGATE_TOOL) {
      this.host.subagents.onDelegateToolEvent(this.host.subagents.resolveSubagentPanel(event.threadId), event);
      this.host.subagents.maybeDropBackgroundPanel(event.threadId);
    }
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
        };
        this.drainParkedToolEvents(event.requestId, message, event);
        stored.messages[index] = this.toStoredMessage(message);
        await save({ ...stored, updatedAt: Date.now() });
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

  applyToolEvent(message: ChatMessage, event: ToolEventEvent): void {
    // Reassign the whole list rather than mutating through a `??=` value: an
    // assignment expression on a `$state` property yields the raw array, and
    // pushing into it bypasses the proxy (Svelte's `assignment_value_stale`).
    const calls = message.toolCalls ? [...message.toolCalls] : [];
    if (event.phase === 'start') {
      calls.push({
        id: `${event.requestId}:${this.host.toolCallSeq++}`,
        name: event.name,
        args: event.args,
        running: true,
      });
      message.toolCalls = calls;
      return;
    }
    for (let i = calls.length - 1; i >= 0; i--) {
      if (calls[i].running && calls[i].name === event.name) {
        calls[i] = {
          ...calls[i],
          ok: event.ok ?? true,
          resultPreview: event.resultPreview,
          running: false,
        };
        message.toolCalls = calls;
        return;
      }
    }
    calls.push({
      id: `${event.requestId}:${this.host.toolCallSeq++}`,
      name: event.name,
      ok: event.ok ?? true,
      resultPreview: event.resultPreview,
      running: false,
    });
    message.toolCalls = calls;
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
   * Subagents outliving the main turn count as work too (Bug B): running
   * rows keep the "working" status on the open thread and on a background
   * thread's stashed panel until the last one retires. Reads only reactive
   * state, so template callers re-render on transitions.
   */
  workingStatus(threadId: string): 'streaming' | 'working' | null {
    if (threadId === this.host.threadId) {
      if (this.host.inFlight || this.host.messages.some((m) => m.streaming)) return 'streaming';
      return this.host.subagentPanel.rows.some((r) => r.state === 'running') ? 'working' : null;
    }
    if (this.host.backgroundStreaming.includes(threadId)) return 'working';
    const panel = this.host.liveSubagentPanels.get(threadId);
    return panel !== undefined && panel.rows.some((r) => r.state === 'running')
      ? 'working'
      : null;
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
