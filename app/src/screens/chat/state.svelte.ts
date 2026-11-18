/**
 * Chat state machine (lane 6): turns, streaming, terminal states, subagent
 * panel data, lost-request marking and thread persistence — all driven by
 * the transport event stream (design-doc §3.1/§9.2, §8.1). No process or
 * Tauri API access here; everything arrives as `backend://*` events and
 * leaves as commands over the `ChibiTransport` interface.
 */
import { transport } from '../../transport';
import { threads } from '../../stores/threads.svelte';
import {
  EVENT_AGENT_EVENT,
  EVENT_CONNECTION,
  EVENT_CWD_UPDATE,
  EVENT_DELTA,
  EVENT_ERROR,
  EVENT_MESSAGE,
  EVENT_MODELS,
  EVENT_READY,
  EVENT_RESULT,
  EVENT_STATUS,
  EVENT_THREAD_RENAMED,
  asCmdError,
} from '../../transport/types';
import type {
  AgentEventEvent,
  ChibiTransport,
  ModelEntry,
  ReadyInfo,
  StoredMessage,
  StoredThread,
  ThreadRenamedEvent,
  UsageWire,
} from '../../transport/types';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  model?: string;
  /** Assistant message still receiving deltas. */
  streaming: boolean;
  /** Request-scoped terminal failure (`backend://error`). */
  error?: { code: string; message: string };
  /** In flight when the connection dropped (§9.2); never reached terminal. */
  lost: boolean;
  requestId?: string;
}

export interface SubagentRow {
  name: string;
  state: 'running' | 'done';
}

export interface SubagentSummary {
  running: number;
  done: number;
  queued: number;
}

interface PendingEntry {
  requestId: string;
  messageId: string;
  prompt: string;
}

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export class ChatState {
  threadId = $state('');
  threadCreatedAt = $state(0);
  messages = $state<ChatMessage[]>([]);
  /**
   * Model selected in the composer (UI state; no v1 wire field). Always the
   * model **id** (`ModelEntry.name`), the single id space shared with
   * `thread_save(lastModel)` and the result frame's `model`.
   */
  model = $state<string | undefined>(undefined);
  /** Backend-advertised model catalog (`list_models` / `backend://models`). */
  models = $state<ModelEntry[]>([]);
  /** The catalog fetch has settled (loaded, refused or failed). */
  modelsLoaded = $state(false);
  /** Working directory shown in the topbar chip (`backend://cwd_update`). */
  cwd = $state<string | null>(null);
  /**
   * Backend-provided thread name (`backend://thread_renamed`); null keeps the
   * derived title. Restored from `stored.title` in `openThread` so renames
   * survive reload/restart.
   */
  private titleOverride = $state<string | null>(null);
  /** Last `result` usage, for the context meter. Restored in `openThread`. */
  lastUsage = $state<UsageWire | null>(null);
  inFlight = $state(false);

  // Subagent panel (§8.1: only honest agent_event states).
  subagentRows = $state<SubagentRow[]>([]);
  private subagentTotal = 0;
  private subagentStarted = 0;

  // Lost requests (§9.2): marked on `disconnected`, re-submit as offer only.
  lostCount = $state(0);
  lostPrompt = $state<string | null>(null);

  private pending = new Map<string, PendingEntry>();
  /** Deltas that raced ahead of the `send_request` ack. */
  private orphanDeltas = new Map<string, string[]>();
  private unlisten: (() => void)[] = [];
  private modelsFetching = false;

  constructor(private readonly client: ChibiTransport = transport) {}

  /** Subscribe to the event stream. Returns the detach function. */
  attach(): () => void {
    this.detach();
    const on = <K extends Parameters<ChibiTransport['on']>[0]>(
      event: K,
      handler: (payload: never) => void,
    ): void => {
      this.unlisten.push(this.client.on(event, handler as never));
    };
    on(EVENT_STATUS, (e) => this.onStatus(e));
    on(EVENT_DELTA, (e) => this.onDelta(e));
    on(EVENT_RESULT, (e) => this.onResult(e));
    on(EVENT_ERROR, (e) => this.onError(e));
    on(EVENT_MESSAGE, (e) => this.onBackgroundMessage(e));
    on(EVENT_AGENT_EVENT, (e) => this.onAgentEvent(e));
    on(EVENT_CONNECTION, (e) => this.onConnection(e));
    on(EVENT_CWD_UPDATE, (e) => this.onCwdUpdate(e));
    on(EVENT_THREAD_RENAMED, (e) => this.onThreadRenamed(e));
    on(EVENT_MODELS, (e) => this.onModels(e));
    on(EVENT_READY, (e) => this.onReady(e));
    void this.refreshModels();
    return () => this.detach();
  }

  private detach(): void {
    for (const off of this.unlisten) off();
    this.unlisten = [];
  }

  // ------------------------------------------------------------------
  // Derived
  // ------------------------------------------------------------------

  get title(): string {
    if (this.titleOverride !== null) return this.titleOverride;
    const first = this.messages.find((m) => m.role === 'user');
    if (!first) return 'New chat';
    const line = first.content.trim().split('\n')[0];
    return line.length > 60 ? `${line.slice(0, 57)}…` : line;
  }

  /** Number of requests awaiting a terminal frame (also a test seam). */
  get pendingCount(): number {
    return this.pending.size;
  }

  get subagentSummary(): SubagentSummary {
    const running = this.subagentRows.filter((r) => r.state === 'running').length;
    const done = this.subagentRows.filter((r) => r.state === 'done').length;
    return {
      running,
      done,
      queued: Math.max(0, this.subagentTotal - this.subagentStarted),
    };
  }

  // ------------------------------------------------------------------
  // User actions
  // ------------------------------------------------------------------

  newThread(): void {
    this.threadId = newId();
    this.threadCreatedAt = Date.now();
    this.messages = [];
    this.model = undefined;
    this.cwd = null;
    this.titleOverride = null;
    this.lastUsage = null;
    this.resetRequestState();
  }

  async openThread(id: string): Promise<void> {
    const stored = await threads.load(id);
    this.threadId = stored.id;
    this.threadCreatedAt = stored.createdAt ?? Date.now();
    this.messages = stored.messages.map((m) => ({
      id: m.id,
      role: m.role === 'user' ? 'user' : 'assistant',
      content: m.content,
      createdAt: m.createdAt ?? 0,
      model: m.model ?? undefined,
      streaming: false,
      lost: false,
    }));
    this.model = stored.lastModel ?? undefined;
    this.cwd = null;
    // The snapshot's usage is the meter's persisted view (kept in sync by
    // `save`): reopening a thread shows its real context usage, not 0k.
    const storedUsage = stored.lastUsage;
    this.lastUsage = storedUsage
      ? {
          inputTokens: storedUsage.inputTokens,
          outputTokens: storedUsage.outputTokens,
          contextWindow: storedUsage.contextWindow ?? undefined,
        }
      : null;
    this.resetRequestState();
    // The stored title is the persisted view of the override (the getter
    // prefers it), so restoring it keeps backend renames across restarts.
    this.titleOverride = stored.title === '' ? null : stored.title;
    // The answer arrives as `backend://cwd_update`, not as the call's value;
    // a failed probe is best effort (the chip simply stays hidden).
    this.client.invoke('get_cwd', { threadId: id }).catch(() => {});
  }

  /**
   * Startup open (ChatScreen's mount, once per launch): load the most
   * recently updated thread instead of the blank new-chat state. Best
   * effort — an empty list, a failed refresh or a failed load all leave the
   * blank new chat. The blank state is re-checked after the refresh await,
   * so a prompt the user already sent before the list settles is never
   * clobbered.
   */
  async openMostRecentThread(): Promise<void> {
    if (this.threadId !== '' || this.messages.length > 0) return;
    try {
      await threads.refresh();
    } catch {
      return;
    }
    if (this.threadId !== '' || this.messages.length > 0) return;
    const newest = threads.list[0];
    if (!newest) return;
    try {
      await this.openThread(newest.id);
    } catch {
      // A broken snapshot stays blank rather than taking down the startup.
    }
  }

  /** Local `/clear`: abandon the conversation, the next turn starts fresh. */
  clearConversation(): void {
    this.newThread();
  }

  /**
   * Load the model catalog. Capability-gated (T4): the backend only answers a
   * `models` frame when its ready handshake advertised `capabilities.models`,
   * so an unadvertised backend is never asked, and the selector stays empty
   * instead. Best effort: a failure leaves an empty catalog, no UI error.
   */
  async refreshModels(): Promise<void> {
    if (this.modelsFetching) return;
    this.modelsFetching = true;
    try {
      const ready: ReadyInfo | null = await this.client.invoke('get_ready_info');
      if (ready?.models !== true) {
        this.models = [];
        this.modelsLoaded = true;
        return;
      }
      const catalog = await this.client.invoke('list_models', {
        threadId: this.threadId === '' ? null : this.threadId,
      });
      this.models = catalog.models;
      this.modelsLoaded = true;
    } catch {
      this.models = [];
      this.modelsLoaded = true;
    } finally {
      this.modelsFetching = false;
    }
  }

  async sendUserMessage(prompt: string): Promise<void> {
    const text = prompt.trim();
    if (text.length === 0) return;
    this.newThreadIfNeeded();

    this.messages.push(
      {
        id: newId(),
        role: 'user',
        content: text,
        createdAt: Date.now(),
        streaming: false,
        lost: false,
      },
      {
        id: newId(),
        role: 'assistant',
        content: '',
        createdAt: Date.now(),
        streaming: true,
        lost: false,
      },
    );
    // Keep the reactive proxy, not the raw literal: mutations must land on
    // the proxied instance the UI reads.
    const assistantRef = this.messages[this.messages.length - 1];
    this.lostCount = 0;
    this.lostPrompt = null;
    this.resetRequestState();
    this.inFlight = true;
    await this.save();

    let ack: { requestId: string };
    try {
      ack = await this.client.invoke('send_request', {
        prompt: text,
        threadId: this.threadId,
        // No selection keeps the backend default (the frame omits the field).
        model: this.model ?? null,
      });
    } catch (err) {
      assistantRef.streaming = false;
      const cmdError = asCmdError(err);
      assistantRef.error = cmdError ?? { code: 'send_failed', message: String(err) };
      this.inFlight = false;
      await this.save();
      return;
    }

    assistantRef.requestId = ack.requestId;
    this.pending.set(ack.requestId, {
      requestId: ack.requestId,
      messageId: assistantRef.id,
      prompt: text,
    });
    // Deltas that arrived before the ack resolve.
    const early = this.orphanDeltas.get(ack.requestId);
    if (early) {
      assistantRef.content += early.join('');
      this.orphanDeltas.delete(ack.requestId);
    }
  }

  /** `esc to interrupt`: targeted cancel of the newest in-flight request. */
  async cancel(): Promise<void> {
    const entries = [...this.pending.values()];
    const last = entries[entries.length - 1];
    if (!last) return;
    try {
      await this.client.invoke('cancel_request', { requestId: last.requestId });
    } catch {
      // Cancel is advisory; the terminal frame (or lost-marking) decides.
    }
  }

  /** §9.2 re-submit offer: re-send the last lost prompt as a new request. */
  resubmit(): Promise<void> {
    const prompt = this.lostPrompt;
    if (prompt === null) return Promise.resolve();
    this.lostPrompt = null;
    this.lostCount = 0;
    return this.sendUserMessage(prompt);
  }

  /**
   * User-initiated rename of the open thread (sidebar context menu): set the
   * override, patch the sidebar entry in place and persist via the regular
   * snapshot. Accepted for v1: a later agent-side `backend://thread_renamed`
   * for the same open thread still overrides this user rename.
   */
  async rename(newTitle: string): Promise<void> {
    const title = newTitle.trim();
    if (title === '' || this.threadId === '') return;
    this.titleOverride = title;
    threads.applyRename(this.threadId, title);
    await this.save();
  }

  // ------------------------------------------------------------------
  // Event handlers
  // ------------------------------------------------------------------

  private entry(requestId: string): { entry: PendingEntry; message: ChatMessage } | null {
    const entry = this.pending.get(requestId);
    if (!entry) return null;
    const message = this.messages.find((m) => m.id === entry.messageId);
    if (!message) return null;
    return { entry, message };
  }

  private onStatus(event: { requestId: string; threadId: string; state: string }): void {
    if (event.threadId !== this.threadId) return;
    // Lifecycle info only; deltas and the terminal frame carry the content.
  }

  private onDelta(event: { requestId: string; threadId: string; text: string }): void {
    if (event.threadId !== this.threadId) return;
    const found = this.entry(event.requestId);
    if (!found) {
      const stash = this.orphanDeltas.get(event.requestId) ?? [];
      stash.push(event.text);
      this.orphanDeltas.set(event.requestId, stash);
      return;
    }
    found.message.content += event.text;
  }

  private onResult(event: {
    requestId: string;
    threadId: string;
    content: string;
    model?: string;
    usage?: UsageWire;
  }): void {
    if (event.threadId !== this.threadId) return;
    const found = this.entry(event.requestId);
    if (!found) return;
    found.message.content = event.content;
    found.message.model = event.model;
    // The result frame names the model the backend actually ran, which is the
    // id the selector shows: keep the single id space (and `lastModel`) in it.
    if (event.model !== undefined) this.model = event.model;
    found.message.streaming = false;
    this.pending.delete(event.requestId);
    this.syncInFlight();
    if (event.usage) this.lastUsage = event.usage;
    void this.save();
  }

  private onError(event: {
    requestId: string;
    threadId: string;
    code: string;
    message: string;
  }): void {
    if (event.threadId !== this.threadId) return;
    const found = this.entry(event.requestId);
    if (!found) return;
    found.message.error = { code: event.code, message: event.message };
    found.message.streaming = false;
    this.pending.delete(event.requestId);
    this.syncInFlight();
    void this.save();
  }

  private onBackgroundMessage(event: {
    threadId?: string;
    content: string;
    model?: string;
  }): void {
    if (event.threadId !== undefined && event.threadId !== this.threadId) return;
    this.messages.push({
      id: newId(),
      role: 'assistant',
      content: event.content,
      createdAt: Date.now(),
      model: event.model,
      streaming: false,
      lost: false,
    });
    void this.save();
  }

  private onAgentEvent(event: AgentEventEvent): void {
    if (event.threadId !== this.threadId) return;
    const name = event.name ?? 'subagent';
    if (event.event === 'started') {
      this.subagentStarted++;
      this.subagentTotal = event.total ?? this.subagentTotal;
      const row = this.subagentRows.find((r) => r.name === name);
      if (row) row.state = 'running';
      else this.subagentRows.push({ name, state: 'running' });
      return;
    }
    if (event.event === 'finished') {
      const row = this.subagentRows.find((r) => r.name === name);
      if (row) row.state = 'done';
      else this.subagentRows.push({ name, state: 'done' });
      // The zero-active finished is the authoritative retire signal (§8.1).
      if (!event.active) {
        for (const r of this.subagentRows) r.state = 'done';
      }
    }
  }

  private onConnection(event: { state: string }): void {
    if (event.state !== 'disconnected') return;
    const entries = [...this.pending.values()];
    if (entries.length === 0) return;
    for (const entry of entries) {
      const message = this.messages.find((m) => m.id === entry.messageId);
      if (message) {
        message.lost = true;
        message.streaming = false;
      }
    }
    this.lostCount = entries.length;
    this.lostPrompt = entries[entries.length - 1].prompt;
    this.pending.clear();
    this.orphanDeltas.clear();
    this.syncInFlight();
  }

  private onCwdUpdate(event: { threadId?: string; cwd: string }): void {
    if (event.threadId !== undefined && event.threadId !== this.threadId) return;
    this.cwd = event.cwd;
  }

  private onThreadRenamed(event: ThreadRenamedEvent): void {
    if (event.threadId !== this.threadId) return;
    this.titleOverride = event.name;
    threads.applyRename(event.threadId, event.name);
  }

  /** A re-fetch (`list_models`) fans the same catalog out as this event. */
  private onModels(event: { models: ModelEntry[] }): void {
    this.models = event.models;
    this.modelsLoaded = true;
  }

  /** The catalog became available after the first attempt missed it. */
  private onReady(event: ReadyInfo): void {
    if (event.models && this.models.length === 0) void this.refreshModels();
  }

  // ------------------------------------------------------------------
  // Persistence + internals
  // ------------------------------------------------------------------

  private resetRequestState(): void {
    this.pending.clear();
    this.orphanDeltas.clear();
    this.inFlight = false;
    this.subagentRows = [];
    this.subagentTotal = 0;
    this.subagentStarted = 0;
  }

  private syncInFlight(): void {
    this.inFlight = this.pending.size > 0;
  }

  private newThreadIfNeeded(): void {
    if (this.threadId !== '') return;
    // The screen starts with no thread id: creating the implicit thread for
    // the first send must not discard a model picked before that send.
    const selected = this.model;
    this.newThread();
    this.model = selected;
  }

  toStoredMessage(message: ChatMessage): StoredMessage {
    return {
      id: message.id,
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
      model: message.model ?? null,
      provider: null,
      thoughts: null,
      usage: null,
    };
  }

  /** Best-effort snapshot; `not_connected` and friends stay non-fatal. */
  async save(): Promise<void> {
    const stored: StoredThread = {
      id: this.threadId,
      title: this.title,
      createdAt: this.threadCreatedAt,
      updatedAt: Date.now(),
      messages: this.messages
        .filter((m) => !m.streaming)
        .map((m) => this.toStoredMessage(m)),
      lastModel: this.model ?? null,
      lastUsage: this.lastUsage
        ? {
            inputTokens: this.lastUsage.inputTokens,
            outputTokens: this.lastUsage.outputTokens,
            contextWindow: this.lastUsage.contextWindow ?? null,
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
