/**
 * Chat state machine (lane 6): turns, streaming, terminal states, dock data,
 * lost-request marking and thread persistence, all driven by the transport
 * event stream (design-doc §3.1/§9.2, §8.1). No process or Tauri API access
 * here; everything arrives as `backend://*` events and leaves as commands over
 * the `ChibiTransport` interface.
 *
 * This class is the coordinator: it owns the whole state graph (every `$state`
 * field and every correlation map), the pane ownership protocol and the
 * transport wiring. The bookkeeping work lives in five stateless
 * collaborators that reach the state through the `ChatStateHost` reference:
 * `TurnRegistry`, `DockRegistry`, `AttachmentRegistry`, `ChatEventRouter` and
 * `ChatApi`. Every public method name stays on this class as a thin delegator.
 */
import { transport } from '../../transport';
import { threads } from '../../stores/threads.svelte';
import {
  EVENT_AGENT_EVENT,
  EVENT_ATTACHMENT,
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
  EVENT_TOOL_EVENT,
} from '../../transport/types';
import type {
  ChibiTransport,
  DefaultModel,
  ModelEntry,
  ReadyInfo,
  RequestAttachmentSpec,
  StoredAttachment,
  StoredDock,
  StoredMessage,
  ToolEventEvent,
  UsageWire,
} from '../../transport/types';
import { attachmentViewFromStored, type AttachmentView } from './media';
import { fromStoredError } from './messageError';
import {
  clearHiddenMessageIds,
  hideMessageId,
  loadHiddenMessageIds,
  unhideMessageId,
} from './hiddenMessages';
import { claimThread, isOwnedByOther, releaseOwner } from './paneOwnership';
import { AttachmentRegistry } from './state.attachments';
import { ChatApi } from './state.api';
import { fromStoredDock, toStoredDock } from './state.dockPersist';
import { DockRegistry } from './state.docks';
import { ChatEventRouter } from './state.events';
import type { ChatStateHost } from './state.host';
import { newId } from './state.ids';
import { mergeStash } from './state.stash';
import { TurnRegistry } from './state.turns';
import { EMPTY_DOCK } from './state.types';
import type {
  ChatDockState,
  ChatMessage,
  DockOutcome,
  LiveTurn,
  ParkedDelegation,
  PendingEntry,
  SubagentRow,
  SubagentSummary,
} from './state.types';

export type {
  ChatDockState,
  ChatMessage,
  DockRowState,
  DockSubRow,
  DockToolRow,
  SubagentRow,
  SubagentSummary,
  ToolCall,
} from './state.types';
export { mergeStash } from './state.stash';
export { DOCK_TTL_MS } from './state.docks';

export class ChatState implements ChatStateHost {
  threadId = $state('');
  threadCreatedAt = $state(0);
  messages = $state<ChatMessage[]>([]);
  /**
   * UI-only hidden message ids of the open thread (the message-level
   * "Delete" action). A hide is a transcript filter, not a data change:
   * `save()`, `persistBackgroundTurn` and every other serialization path
   * keep reading `this.messages` untouched, so the stored snapshot and
   * everything the model sees are never modified by a hide. The ids ride the
   * localStorage mirror (hiddenMessages.ts) so a hide survives restarts.
   */
  hiddenMessageIds = $state<string[]>([]);
  /**
   * Model selected in the composer (UI state; no v1 wire field). Always the
   * model **id** (`ModelEntry.name`), the single id space shared with
   * `thread_save(lastModel)` and the result frame's `model`.
   */
  model = $state<string | undefined>(undefined);
  /**
   * Account-level default chat selection (`models_result.default`): the
   * preselect for a fresh new chat when the user has not picked a model.
   * `null` keeps the old behavior (no selection, the backend default runs).
   */
  defaultModel = $state<DefaultModel | null>(null);
  /** Backend-advertised model catalog (`list_models` / `backend://models`). */
  models = $state<ModelEntry[]>([]);
  /** The catalog fetch has settled (loaded, refused or failed). */
  modelsLoaded = $state(false);
  /**
   * A catalog fetch round is in flight (drives the picker's refresh button
   * and the in-flight dedupe in `refreshModels`).
   */
  modelsFetching = $state(false);
  /** Working directory shown in the topbar chip (`backend://cwd_update`). */
  cwd = $state<string | null>(null);
  /**
   * Backend-provided thread name (`backend://thread_renamed`); null keeps the
   * derived title. Restored from `stored.title` in `openThread` so renames
   * survive reload/restart.
   */
  titleOverride = $state<string | null>(null);
  /**
   * Folder group of the open thread (`group` in the snapshot); null means
   * ungrouped. Restored from `stored.group` in `openThread` so a group move
   * survives the regular per-turn snapshot save, exactly like the title.
   */
  groupOverride = $state<string | null>(null);
  /** Last `result` usage, for the context meter. Restored in `openThread`. */
  lastUsage = $state<UsageWire | null>(null);
  inFlight = $state(false);
  /** A sidebar `Fork` is running; guards a second click (roadmap item 5). */
  forking = $state(false);

  // Subagent panel (§8.1: only honest agent_event states). The panel is
  // gated on `capabilities.subagents` (the bridge's opt-in, surfaced through
  // the ready info): when the gate is off the listener is never attached, so
  // the feature is fully inert.
  subagentsEnabled = $state(false);

  /**
   * The per-chat dock store: one record per thread id holding the main-agent
   * tool rows and the subagent rows with their nested calls (see
   * `DockRegistry`). Keyed by the local thread uuid and created on demand for
   * any thread, open or not, so background frames land in the chat they belong
   * to and a thread switch never touches a record. A plain object rather than
   * a `Map`: the rows inside have to stay deeply reactive.
   */
  docks = $state<Record<string, ChatDockState>>({});
  /** Parked `delegate_task` starts per thread id, keyed by the call id. */
  parkedDelegations = new Map<string, Map<string, ParkedDelegation>>();
  /**
   * Outcome of every request whose terminal frame was processed, so a `start`
   * reordered behind it cannot stay running forever (D5). Requests are uuid
   * strings, so no thread key is needed; bounded FIFO, oldest dropped.
   */
  turnOutcomes = new Map<string, DockOutcome>();

  // Tool-call visibility (§8.2): gated on `capabilities.toolEvents` exactly
  // like the subagent panel, so a backend that never emits `tool_event` keeps
  // the feature inert (no listener, no rows).
  toolEventsEnabled = $state(false);
  /**
   * Media attachments (`backend://attachment`, `get_attachments` history and
   * the composer's upload affordance): a server-side advertisement on the
   * ready handshake. Off (absent flag) hides the upload button entirely and
   * detaches the attachment listener, so an older backend is never sent
   * frames it would reject and never reaches the UI through one.
   */
  mediaEnabled = $state(false);

  // Lost requests (§9.2): marked on `disconnected`, re-submit as offer only.
  lostCount = $state(0);
  lostPrompt = $state<string | null>(null);

  pending = new Map<string, PendingEntry>();
  /** Deltas that raced ahead of the `send_request` ack. */
  orphanDeltas = new Map<string, string[]>();
  /** Tool events that raced ahead of the `send_request` ack. */
  orphanToolEvents = new Map<string, ToolEventEvent[]>();
  /** Attachment frames that raced ahead of the `send_request` ack. */
  orphanAttachments = new Map<string, AttachmentView[]>();
  /**
   * Request-to-message correlation that outlives the pending entry. Tool
   * events can arrive when the request is no longer in `pending`: the
   * terminal frame was processed first (the bridge pumps `tool_event` and
   * `result` through separate tasks, so a lagged tool frame lands after
   * its result), or a newer send superseded the request. Without this map
   * such an event parks forever: the call never renders (a reordered
   * `start` erases the bubble) or stays stuck on `running` (a reordered
   * `end` erases the outcome), and the snapshot persists that wrong state.
   * Bounded FIFO: the oldest correlation is dropped at the cap.
   */
  requestMessages = new Map<string, string>();
  /**
   * Requests the pre-send reset superseded and whose terminal frame has not
   * landed yet. Membership is the recovery gate for their late frames: the
   * placeholder settled as superseded, and deltas/results/errors still route
   * into it through `requestMessages` instead of parking in the orphan maps.
   * Cleared when the late terminal frame settles the message. Bounded FIFO:
   * a superseded request whose frames never come drops at the cap.
   */
  supersededRequests = new Set<string>();
  /**
   * Live turns retained across chat switches, keyed by thread id (see
   * `LiveTurn`). Owned by `retainLiveTurn` / `openThread` /
   * `persistBackgroundTurn`. Plain bookkeeping: the reactive projection the
   * sidebar reads is `backgroundStreaming`.
   */
  liveTurns = new Map<string, LiveTurn>();
  /**
   * Reactive projection of `liveTurns` for the sidebar's working ring: the
   * ids of background threads whose retained turn still streams. An array
   * (not a Map) because rows read membership per id and array reads track
   * reliably across add and remove. Maintained at the same transitions that
   * own the stash.
   */
  backgroundStreaming = $state<string[]>([]);
  /**
   * Media frames of scheduled/background turns (`request_id: null`): parked
   * per thread until the thread's next background `message` frame lands (the
   * backend delivers the media around the answer, order not guaranteed).
   * A park whose message never arrives is recovered through the regular
   * `get_attachments` history path instead. Capped FIFO, oldest dropped.
   */
  backgroundAttachments = new Map<string, AttachmentView[]>();
  private unlisten: (() => void)[] = [];
  /** The live `agent_event` subscription, present only while gated on. */
  private agentEventUnlisten: (() => void) | null = null;
  /** The live `tool_event` subscription, present only while gated on. */
  private toolEventUnlisten: (() => void) | null = null;
  /** The live `attachment` subscription, present only while gated on. */
  private attachmentUnlisten: (() => void) | null = null;
  /**
   * The default preselect is a one-shot per new chat: consumed by the first
   * application, by a manual pick (any `model` value) or by opening an
   * existing thread (its stored model, including "none", always wins).
   */
  defaultApplied = false;

  /**
   * Split view pane id of this instance (null in the classic single-instance
   * mode). When set, the instance ignores every frame that belongs to a
   * thread owned by ANOTHER pane (see `paneOwnership.ts`): each `ChatState`
   * subscribes to the whole transport stream, and without the guard a pane
   * would park and persist another pane's background turns.
   */
  private readonly ownerId: string | null;
  /** The thread this instance currently claims in the ownership registry. */
  private claimedThreadId: string | null = null;
  /**
   * Optional hook for the split view store: invoked after the open thread
   * changed, so the store can re-persist the pane layout (a thread switch
   * driven from inside `ChatState`, like Fork, would otherwise go unnoticed).
   * Null (the default) means no tracking.
   */
  onThreadChange: ((threadId: string) => void) | null = null;

  /**
   * The five bookkeeping collaborators. They hold no state of their own: they
   * reach this instance's `$state` fields through the `ChatStateHost`
   * contract, so reactivity is the coordinator's, unchanged.
   */
  readonly turns: TurnRegistry;
  readonly dockRegistry: DockRegistry;
  readonly attachments: AttachmentRegistry;
  readonly events: ChatEventRouter;
  readonly api: ChatApi;

  constructor(private readonly client: ChibiTransport = transport, ownerId: string | null = null) {
    this.ownerId = ownerId;
    this.turns = new TurnRegistry(this, client);
    this.dockRegistry = new DockRegistry(this);
    this.attachments = new AttachmentRegistry(this, client);
    this.events = new ChatEventRouter(this);
    this.api = new ChatApi(this, client);
  }

  /**
   * Keep the ownership claim in step with the open thread (panes only;
   * `ownerId === null` never touches the registry). The registry claim rides
   * the current `threadId`, so a thread switch through any path (`openThread`,
   * `newThread`, the Fork that opens its copy) moves the claim atomically at
   * the same point the switch settles. `onThreadChange` fires here too: the
   * store persists the layout on every pane thread change.
   */
  syncOwnershipClaim(): void {
    if (this.ownerId === null) return;
    if (this.claimedThreadId !== null) releaseOwner(this.ownerId);
    this.claimedThreadId = this.threadId === '' ? null : this.threadId;
    if (this.claimedThreadId !== null) claimThread(this.ownerId, this.claimedThreadId);
    this.onThreadChange?.(this.threadId);
  }

  /**
   * True when a frame names a thread owned by another split view pane: the
   * frame is not this instance's to handle. Unclaimed threads and frames
   * without a thread id are never foreign (the classic behavior applies).
   */
  foreignFrame(threadId: string | null | undefined): boolean {
    if (this.ownerId === null) return false;
    if (threadId === undefined || threadId === null || threadId === '') return false;
    return isOwnedByOther(this.ownerId, threadId);
  }

  /**
   * Tear a pane instance down: detach from the event stream and release every
   * ownership claim of the pane (a direct registry release, not a
   * claimed-thread-only one, so a drifted claim cannot leak).
   */
  dispose(): void {
    this.detach();
    if (this.ownerId !== null) releaseOwner(this.ownerId);
    this.claimedThreadId = null;
  }

  /** Subscribe to the event stream. Returns the detach function. */
  attach(): () => void {
    this.detach();
    const on = <K extends Parameters<ChibiTransport['on']>[0]>(
      event: K,
      handler: (payload: never) => void,
    ): void => {
      this.unlisten.push(this.client.on(event, handler as never));
    };
    on(EVENT_STATUS, (e) => this.events.onStatus(e));
    on(EVENT_DELTA, (e) => this.events.onDelta(e));
    on(EVENT_RESULT, (e) => this.events.onResult(e));
    on(EVENT_ERROR, (e) => this.events.onError(e));
    on(EVENT_MESSAGE, (e) => this.events.onBackgroundMessage(e));
    on(EVENT_CONNECTION, (e) => this.events.onConnection(e));
    on(EVENT_CWD_UPDATE, (e) => this.events.onCwdUpdate(e));
    on(EVENT_THREAD_RENAMED, (e) => this.events.onThreadRenamed(e));
    on(EVENT_MODELS, (e) => this.events.onModels(e));
    on(EVENT_READY, (e) => this.events.onReady(e));
    void this.api.refreshModels();
    return () => this.detach();
  }

  private detach(): void {
    for (const off of this.unlisten) off();
    this.unlisten = [];
    this.agentEventUnlisten = null;
    this.toolEventUnlisten = null;
    this.attachmentUnlisten = null;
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

  /**
   * The transcript projection: every message except the UI-only hidden ones.
   * This getter is the ONLY consumer of `hiddenMessageIds` in the whole
   * pipeline: a hide must stay cosmetic and must never leak into
   * serialization (save/persistBackgroundTurn read `this.messages` directly),
   * into what the model sees, or into the stored snapshot.
   */
  get visibleMessages(): ChatMessage[] {
    return this.messages.filter((m) => !this.hiddenMessageIds.includes(m.id));
  }

  /**
   * UI-only hide of one message of the open thread (the strict confirmation
   * lives in the UI). Write-through to the per-thread mirror; never touches
   * the snapshot. Hidden messages stay recoverable via `unhideMessage` /
   * `unhideAll` until the thread itself is deleted.
   */
  hideMessage(messageId: string): void {
    if (!this.messages.some((m) => m.id === messageId)) return;
    this.hiddenMessageIds = hideMessageId(this.threadId, messageId);
  }

  /** Restore one hidden message of the open thread. */
  unhideMessage(messageId: string): void {
    this.hiddenMessageIds = unhideMessageId(this.threadId, messageId);
  }

  /** Restore every hidden message of the open thread. */
  unhideAll(): void {
    clearHiddenMessageIds(this.threadId);
    this.hiddenMessageIds = [];
  }

  /** Number of requests awaiting a terminal frame (also a test seam). */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** Number of orphan delta stashes still parked (also a test seam). */
  get orphanDeltaCount(): number {
    return this.orphanDeltas.size;
  }

  /** The open thread's dock record (the read surface of the dock UI). */
  get dock(): ChatDockState {
    return this.docks[this.threadId] ?? EMPTY_DOCK;
  }

  /**
   * The dock record of any thread id, created on demand (sidebar and tests).
   * A thread without frames gets an empty record, so every reader can treat
   * the record as always present.
   */
  dockFor(threadId: string): ChatDockState {
    return this.dockRegistry.dockFor(threadId);
  }

  /**
   * Projection of the open thread's dock subagent rows, read by the still
   * mounted `SubagentPanel` and the existing tests (the dock rows are the
   * source of truth; this projection goes away with that component).
   */
  get subagentRows(): SubagentRow[] {
    // A stale row is skipped: this projection feeds the still mounted
    // `SubagentPanel`, which has no stale rendering (its spinner and live
    // timer would lie). Both projections go away with that component, which
    // then reads `chat.dock.subs` directly.
    const rows: SubagentRow[] = [];
    for (const row of this.dock.subs) {
      if (row.state === 'stale') continue;
      rows.push({
        id: row.id,
        name: row.name,
        model: row.model,
        state: row.state,
        error: row.error,
        startedAt: row.startedAt,
      });
    }
    return rows;
  }

  /**
   * Derived counts of the open thread's dock subagent rows. A stale row is
   * counted in none of them: this projection feeds the legacy panel, which
   * has no stale state and would otherwise report it as an error.
   */
  get subagentSummary(): SubagentSummary {
    const rows = this.dock.subs;
    let running = 0;
    let done = 0;
    let error = 0;
    for (const row of rows) {
      if (row.state === 'running') running += 1;
      else if (row.state === 'done') done += 1;
      else if (row.state === 'error') error += 1;
    }
    return { running, done, error };
  }

  /**
   * The tool call currently running in the open thread's dock (the newest
   * running main-level row), for the activity line. Subagent-internal calls
   * live in their subagent row and never become the activity tool; no tool
   * running means null (the line then falls back to the honest status or
   * subagent text).
   */
  get activeTool(): { name: string; args?: unknown } | null {
    const rows = this.docks[this.threadId]?.tools;
    if (rows === undefined) return null;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].state === 'running') return { name: rows[i].name, args: rows[i].args };
    }
    return null;
  }

  /**
   * Gate the optional event families on the ready handshake. The ready info
   * is the single capability source; turning a gate off detaches its listener,
   * so an unsupported backend leaves the feature with no listeners and no DOM.
   */
  applyCapabilities(ready: ReadyInfo | null | undefined): void {
    this.applySubagentCapability(ready);
    this.applyToolEventCapability(ready);
    this.applyMediaCapability(ready);
  }

  private applySubagentCapability(ready: ReadyInfo | null | undefined): void {
    const enabled = ready?.subagents === true;
    this.subagentsEnabled = enabled;
    if (enabled && this.agentEventUnlisten === null) {
      this.unlisten.push(this.client.on(EVENT_AGENT_EVENT, (e) => this.events.onAgentEvent(e)));
      this.agentEventUnlisten = this.unlisten[this.unlisten.length - 1];
    } else if (!enabled && this.agentEventUnlisten !== null) {
      this.agentEventUnlisten();
      this.unlisten = this.unlisten.filter((off) => off !== this.agentEventUnlisten);
      this.agentEventUnlisten = null;
    }
  }

  private applyToolEventCapability(ready: ReadyInfo | null | undefined): void {
    const enabled = ready?.toolEvents === true;
    this.toolEventsEnabled = enabled;
    if (enabled && this.toolEventUnlisten === null) {
      this.unlisten.push(this.client.on(EVENT_TOOL_EVENT, (e) => this.events.onToolEvent(e)));
      this.toolEventUnlisten = this.unlisten[this.unlisten.length - 1];
    } else if (!enabled && this.toolEventUnlisten !== null) {
      this.toolEventUnlisten();
      this.unlisten = this.unlisten.filter((off) => off !== this.toolEventUnlisten);
      this.toolEventUnlisten = null;
    }
  }

  private applyMediaCapability(ready: ReadyInfo | null | undefined): void {
    const enabled = ready?.media === true;
    this.mediaEnabled = enabled;
    if (enabled && this.attachmentUnlisten === null) {
      this.unlisten.push(this.client.on(EVENT_ATTACHMENT, (e) => this.attachments.onAttachment(e)));
      this.attachmentUnlisten = this.unlisten[this.unlisten.length - 1];
    } else if (!enabled && this.attachmentUnlisten !== null) {
      this.attachmentUnlisten();
      this.unlisten = this.unlisten.filter((off) => off !== this.attachmentUnlisten);
      this.attachmentUnlisten = null;
    }
  }

  // ------------------------------------------------------------------
  // User actions
  // ------------------------------------------------------------------

  newThread(): void {
    // A pending openThread load must not adopt its thread over the new chat.
    this.#openSeq++;
    this.turns.retainLiveTurn();
    this.threadId = newId();
    this.threadCreatedAt = Date.now();
    this.messages = [];
    this.hiddenMessageIds = [];
    this.model = undefined;
    this.cwd = null;
    this.titleOverride = null;
    this.groupOverride = null;
    this.lastUsage = null;
    this.turns.adoptThread();
    // A fresh chat preselects the account default (roadmap item 4) unless the
    // catalog has not arrived yet; `preselectDefault` also runs when it does.
    this.defaultApplied = false;
    this.api.preselectDefault();
    this.syncOwnershipClaim();
  }

  /**
   * Sequence number of the latest `openThread` call. Two fast thread clicks
   * can resolve out of order: only the run that still holds the latest
   * number after its `threads.load` await may adopt the thread, so an older
   * load can never overwrite a newer one (or consume another thread's stash).
   */
  #openSeq = 0;

  async openThread(id: string): Promise<void> {
    const seq = ++this.#openSeq;
    this.turns.retainLiveTurn();
    const stored = await threads.load(id);
    // A newer open started while this load was in flight: discard this run
    // before it touches the live-turn stash, the streaming projection or the
    // open view.
    if (seq !== this.#openSeq) return;
    const rehydrated: ChatMessage[] = stored.messages.map((m) => ({
      id: m.id,
      role: m.role === 'user' ? 'user' : 'assistant',
      content: m.content,
      createdAt: m.createdAt ?? 0,
      model: m.model ?? undefined,
      streaming: false,
      lost: false,
      thoughts: m.thoughts ?? undefined,
      error: fromStoredError(m.error),
      attachments: m.attachments?.length
        ? m.attachments.map(attachmentViewFromStored)
        : undefined,
      toolCalls: m.toolCalls?.length
        ? m.toolCalls.map((call) => ({
            id: call.id,
            name: call.name,
            args: call.args ?? undefined,
            ok: call.ok ?? undefined,
            resultPreview: call.resultPreview ?? undefined,
            running: call.running ?? false,
          }))
        : undefined,
    }));
    // A turn that ran (or is still running) while this thread was in the
    // background carries messages the snapshot has never seen: splice them
    // back in right after their live predecessors, before the view adopts
    // the list (a tail append would drop a row that streamed at the
    // switch-time save below every later message).
    const retained = this.liveTurns.get(id);
    let merged = rehydrated;
    if (retained) {
      merged = mergeStash(rehydrated, retained.messages);
      this.liveTurns.delete(id);
      // The stash is consumed: the thread is open now, its status comes from
      // the live message list (the streaming flag rides the messages).
      this.events.markBackgroundStreaming(id, false);
    }
    this.threadId = stored.id;
    this.threadCreatedAt = stored.createdAt ?? Date.now();
    this.messages = merged;
    // The hide markers are UI-only state (see `visibleMessages`): restored
    // with the same synchronous block that adopts the thread, so a reopen
    // hides exactly what was hidden before.
    this.hiddenMessageIds = loadHiddenMessageIds(stored.id);
    this.model = stored.lastModel ?? undefined;
    this.cwd = null;
    // The stored title is the persisted view of the override (the getter
    // prefers it), so restoring it keeps backend renames across restarts.
    // A rename event that has not landed in the store yet is already visible
    // in the sidebar list: that patch is the fresher copy, so it wins when
    // the two disagree (otherwise the reopen resurrects the old name).
    // Restored in the same synchronous block that sets `threadId`: the
    // switch-time snapshot save below reads `this.title` and the group
    // override, so a later restore would persist the outgoing thread's
    // title and group into the incoming thread's snapshot (the
    // cross-contamination bug).
    const listed = threads.list.find((t) => t.id === stored.id);
    const restored = listed && listed.title !== stored.title ? listed.title : stored.title;
    this.titleOverride = restored === '' ? null : restored;
    this.groupOverride = stored.group?.trim() ? stored.group : null;
    // An existing thread keeps its stored model (including "none"): the
    // default preselect is a new-chat-only behavior (roadmap item 4).
    this.defaultApplied = true;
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
    // The chat's tool-call and subagent rows survive a restart as the `dock`
    // field of the stored thread. Hydrate only a thread this pane has no
    // record for: a record this session made is the fresher copy of the same
    // rows, and reading the snapshot into it would turn a live turn's rows
    // stale on a switch-back and could duplicate rows already in memory.
    if (this.docks[stored.id] === undefined) {
      const liveRequestIds = new Set(
        [...this.pending.values()]
          .filter((entry) => entry.threadId === stored.id)
          .map((entry) => entry.requestId),
      );
      // `updatedAt` is the moment the snapshot was written, i.e. the last
      // moment a persisted running row was known to be running; without it
      // the row gets a full countdown from now. Known imprecision: a
      // background `appendUserMessage` bumps `updatedAt` without rewriting
      // the dock, so a stale row of that thread can gain up to one countdown
      // of remaining life.
      const snapshotAt =
        typeof stored.updatedAt === 'number' && stored.updatedAt > 0 ? stored.updatedAt : null;
      const hydrated = fromStoredDock(stored.dock, { now: Date.now(), snapshotAt, liveRequestIds });
      // A row still marked running whose request is not live comes back
      // stale (D4); `message.toolCalls` is left exactly as stored, because
      // the request-to-message correlation is session state.
      if (hydrated !== null) this.docks[stored.id] = hydrated;
    }
    this.turns.adoptThread();
    this.syncOwnershipClaim();
    // A restored background message may have completed after the last
    // successful save: snapshot it right away instead of waiting for the
    // next turn.
    if (retained?.messages.some((m) => !m.streaming)) void this.events.save();
    // Media history recovery (plan decision 11): pull the thread's persisted
    // attachments and merge them into the freshly rehydrated messages, so
    // past media renders after a restart. Best effort: a failed fetch (or an
    // unadvertised capability) leaves the snapshot's own attachments.
    void this.attachments.recoverAttachments();
    // The answer arrives as `backend://cwd_update`, not as the call's value;
    // a failed probe is best effort (the chip simply stays hidden).
    this.client.invoke('get_cwd', { threadId: id }).catch(() => {});
  }

  /**
   * History recovery of the open thread's media (plan decision 11). The
   * attachment registry does the work; the name stays on the class because
   * the lightbox deep link and the tests await it here.
   */
  recoverAttachments(threadId: string = this.threadId): Promise<void> {
    return this.attachments.recoverAttachments(threadId);
  }

  /**
   * Display URI for one stored attachment path (the deep-link seam and the
   * audio-queue registration). Resolutions are cached per path (the promise,
   * not the value): every caller of the same path shares one command round
   * trip, and a failed resolution stays failed instead of flapping.
   */
  #assetUriCache = new Map<string, Promise<string | null>>();

  assetUri(path: string): Promise<string | null> {
    let pending = this.#assetUriCache.get(path);
    if (pending === undefined) {
      pending = this.client
        .invoke('attachment_asset_uri', { path })
        .then((uri) => uri)
        .catch(() => null);
      this.#assetUriCache.set(path, pending);
    }
    return pending;
  }

  // ------------------------------------------------------------------
  // Coordinator-owned bookkeeping: thread switching and background persist
  // ------------------------------------------------------------------

  /**
   * Persist a finished turn of a background (not open) thread: the regular
   * `save()` snapshots the open thread only, so a turn that completed while
   * its thread was in the background needs this load-merge-save round trip
   * (like `renameStored`). The retained messages stay stashed until the save
   * succeeds, so a failed round trip still restores them on the next open.
   */
  async persistBackgroundTurn(threadId: string): Promise<void> {
    // Everything from the stash read to the store write runs inside the
    // thread's store lock, and the stash and the stored snapshot are both
    // re-read at run time. Two background frames arriving in one tick
    // therefore queue two runs: the second sees the first's saved rows and
    // the latest stash, so neither message can be lost to a stale base.
    try {
      await threads.serialize(threadId, async ({ load, save }) => {
        const retained = this.liveTurns.get(threadId);
        if (!retained) return;
        // Opened meanwhile: the regular save owns the snapshot now.
        if (this.threadId === threadId) return;
        const finished = retained.messages.filter((m) => !m.streaming);
        if (finished.length === 0) return;
        const stored = await load(threadId);
        // Opened while the load was in flight: the regular save owns it.
        if (this.threadId === threadId) return;
        // The stash may have grown while the load was in flight: re-read it
        // so a row that landed in the meantime rides this save too.
        const latest = this.liveTurns.get(threadId) ?? retained;
        const finishedStored = latest.messages
          .filter((m) => !m.streaming)
          .map((m) => this.events.toStoredMessage(m));
        if (finishedStored.length === 0) return;
        // The retained copies are the live truth for their turns: overlay
        // them onto the stored list by id, so a late tool-call outcome that
        // landed after the previous save replaces the stale stored entry,
        // then let the merge splice the rows the snapshot has never seen
        // right after their live predecessors (the full live list is the
        // stash: the known rows anchor the cursor, the unknown ones move).
        // The old Map merge tail-appended new rows, which wrote an inverted
        // order to disk whenever the snapshot missed an earlier streaming
        // placeholder.
        const overlay = new Map(finishedStored.map((m) => [m.id, m] as const));
        const snapshot = stored.messages.map((m) => overlay.get(m.id) ?? m);
        const savedSignature = JSON.stringify(latest.messages);
        await save({
          ...stored,
          messages: mergeStash(snapshot, finishedStored),
          updatedAt: Date.now(),
          // The spread keeps the old stored dock, so the in-memory record of
          // this thread is overlaid: a background turn's rows reach the
          // snapshot instead of staying only in memory.
          dock: this.dockSnapshotFor(threadId, stored.dock),
        });
        // A re-switch replaced the stash with a fresh record: leave that one.
        // A still-pending request of the thread keeps the stash too: its
        // deltas resolve through the retained messages, and the terminal
        // frame persists the rest (a dropped stash here would strand them).
        // Also keep it when the stash changed while the save was in flight
        // (a new background frame or delta arrived): the queued next run
        // picks it up instead of finding no stash and dropping the new rows.
        const stillLive = [...this.pending.values()].some((e) => e.threadId === threadId);
        const current = this.liveTurns.get(threadId);
        if (
          !stillLive &&
          this.threadId !== threadId &&
          current === latest &&
          JSON.stringify(current.messages) === savedSignature
        ) {
          this.liveTurns.delete(threadId);
        }
      });
    } catch {
      const retained = this.liveTurns.get(threadId);
      if (retained) retained.needsPersist = true;
    }
  }

  /** Settles when the latest history recovery of the open thread is done. */
  recoverySettled: Promise<void> = Promise.resolve();

  // ------------------------------------------------------------------
  // Public API: thin delegators into the collaborators
  // ------------------------------------------------------------------

  /** Load the model catalog. The API collaborator does the work. */
  refreshModels(): Promise<void> {
    return this.api.refreshModels();
  }

  /** Mint the implicit thread id before the first send. */
  ensureThreadId(): string {
    return this.api.ensureThreadId();
  }

  /** Submit one turn: prompt plus optional staged-upload registrations. */
  sendUserMessage(prompt: string, attachments?: RequestAttachmentSpec[] | null): Promise<boolean> {
    return this.api.sendUserMessage(prompt, attachments);
  }

  /** `esc to interrupt`: targeted cancel of the newest in-flight request. */
  cancel(): Promise<void> {
    return this.api.cancel();
  }

  /** §9.2 re-submit offer: re-send the last lost prompt as a new request. */
  resubmit(): Promise<boolean> {
    return this.api.resubmit();
  }

  /** Append one local user-role message to the open thread and snapshot it. */
  appendLocalUserMessage(content: string, attachments?: StoredAttachment[]): Promise<void> {
    return this.api.appendLocalUserMessage(content, attachments);
  }

  /** User-initiated rename of the open thread. */
  rename(newTitle: string): Promise<void> {
    return this.api.rename(newTitle);
  }

  /** User-initiated "Move to group" for the open thread. */
  moveToGroup(group: string | null): Promise<void> {
    return this.api.moveToGroup(group);
  }

  /** Follow a sidebar group rename with the open thread's group override. */
  applyGroupRename(from: string, to: string): void {
    this.api.applyGroupRename(from, to);
  }

  /** Drop the open thread's group override when its group is deleted. */
  clearGroup(name: string): void {
    this.api.clearGroup(name);
  }

  /** Sidebar `Fork`: clone the source thread's history into a fresh one. */
  fork(sourceId?: string): Promise<void> {
    return this.api.fork(sourceId);
  }

  /** Startup open: load the most recently updated thread. */
  openMostRecentThread(): Promise<void> {
    return this.api.openMostRecentThread();
  }

  /** Local `/clear`: abandon the conversation, the next turn starts fresh. */
  clearConversation(): void {
    this.api.clearConversation();
  }

  /** Sidebar working status of one thread. */
  workingStatus(threadId: string): 'streaming' | 'working' | null {
    return this.events.workingStatus(threadId);
  }

  /** The stored snapshot shape of one message. */
  toStoredMessage(message: ChatMessage): StoredMessage {
    return this.events.toStoredMessage(message);
  }

  /** Best-effort snapshot of the open thread. */
  save(): Promise<void> {
    return this.events.save();
  }

  /** Recompute `inFlight` for the open thread (host service). */
  syncInFlight(): void {
    this.events.syncInFlight();
  }

  /** Add or remove one thread id on the sidebar's working projection. */
  markBackgroundStreaming(threadId: string, streaming: boolean): void {
    this.events.markBackgroundStreaming(threadId, streaming);
  }

  /** Apply one `tool_event` to a message (host service). */
  applyToolEvent(message: ChatMessage, event: ToolEventEvent): void {
    this.events.applyToolEvent(message, event);
  }

  /**
   * Remove every terminal dock row whose countdown ran out (`expiresAt <=
   * now`) from every chat record; a removed subagent row takes its nested
   * calls with it. Deterministic in `now` so the dock UI's tick owns the
   * clock, and no row array is rebuilt when nothing is due.
   */
  expireDockRows(now: number = Date.now()): void {
    this.dockRegistry.expire(now);
  }

  /**
   * The dock snapshot to write for one thread id: the in-memory record when
   * this pane has one (it is the truth for that chat, including rows that
   * expired since the last save), otherwise `fallback` unchanged (a thread
   * this pane never touched, for example one owned by another pane, keeps
   * whatever the snapshot already holds).
   */
  dockSnapshotFor(threadId: string, fallback?: StoredDock | null): StoredDock | null {
    const record = this.docks[threadId];
    if (record === undefined) return fallback ?? null;
    return toStoredDock(record);
  }

}

