/**
 * Chat state machine (lane 6): turns, streaming, terminal states, subagent
 * panel data, lost-request marking and thread persistence, all driven by the
 * transport event stream (design-doc §3.1/§9.2, §8.1). No process or Tauri
 * API access here; everything arrives as `backend://*` events and leaves as
 * commands over the `ChibiTransport` interface.
 *
 * This class is the coordinator: it owns the whole state graph (every `$state`
 * field and every correlation map), the pane ownership protocol and the
 * transport wiring. The bookkeeping work lives in three stateless
 * collaborators that reach the state through the `ChatStateHost` reference:
 * `TurnRegistry`, `SubagentRegistry` and `AttachmentRegistry`.
 */
import { transport } from '../../transport';
import { errors } from '../../stores/errors.svelte';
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
  asCmdError,
} from '../../transport/types';
import type {
  AgentEventEvent,
  ChibiTransport,
  DefaultModel,
  ModelEntry,
  ReadyInfo,
  RequestAttachmentSpec,
  StoredAttachment,
  StoredMessage,
  StoredThread,
  ThreadRenamedEvent,
  ToolEventEvent,
  UsageWire,
} from '../../transport/types';
import {
  attachmentViewFromStored,
  toStoredAttachment,
  viewsFromSpecs,
  type AttachmentView,
} from './media';
import {
  clearHiddenMessageIds,
  hideMessageId,
  loadHiddenMessageIds,
  unhideMessageId,
} from './hiddenMessages';
import { claimThread, isOwnedByOther, releaseOwner } from './paneOwnership';
import { AttachmentRegistry } from './state.attachments';
import { DELEGATE_TOOL } from './state.delegate';
import type { ChatStateHost } from './state.host';
import { newId } from './state.ids';
import { mergeStash } from './state.stash';
import { SubagentRegistry } from './state.subagents';
import { TurnRegistry } from './state.turns';
import { freshSubagentPanel } from './state.types';
import type {
  ChatMessage,
  LiveTurn,
  PendingEntry,
  SubagentPanelState,
  SubagentRow,
  SubagentSummary,
} from './state.types';

export type { ChatMessage, SubagentRow, SubagentSummary, ToolCall } from './state.types';
export { mergeStash } from './state.stash';

/**
 * Client-side bound for the fork outcome wait (the frontend mirror of the
 * bridge's per-request deadlines, e.g. `MODELS_ANSWER_TIMEOUT`): a backend
 * that accepts `fork_thread` and never answers must release `forking` and
 * surface an error instead of disabling Fork for the rest of the session.
 */
const FORK_OUTCOME_TIMEOUT_MS = 30_000;
const FORK_TIMEOUT_MESSAGE =
  'The fork did not finish in time; the backend may still be working. Try again shortly.';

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
  private titleOverride = $state<string | null>(null);
  /**
   * Folder group of the open thread (`group` in the snapshot); null means
   * ungrouped. Restored from `stored.group` in `openThread` so a group move
   * survives the regular per-turn snapshot save, exactly like the title.
   */
  private groupOverride = $state<string | null>(null);
  /** Last `result` usage, for the context meter. Restored in `openThread`. */
  lastUsage = $state<UsageWire | null>(null);
  inFlight = $state(false);
  /** A sidebar `Fork` is running; guards a second click (roadmap item 5). */
  forking = $state(false);

  // Subagent panel (§8.1: only honest agent_event states). The panel is
  // gated on `capabilities.subagents` (the bridge's opt-in, surfaced through
  // the ready info): when the gate is off the listener is never attached and
  // the rows stay empty, so the feature is fully inert.
  subagentsEnabled = $state(false);
  /**
   * The open thread's panel record (see `SubagentPanelState`). Turn-scoped:
   * a switch away stashes it in `liveSubagentPanels` while the activity is
   * still live, and `adoptThread` restores the stash on the way back, so
   * in-flight rows survive chat switches exactly like the retained live turn.
   */
  subagentPanel = $state<SubagentPanelState>(freshSubagentPanel());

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
  /** Monotonic key source for tool-call list entries. */
  private toolCallSeq = 0;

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
  /** Correlation cap (requests whose tool events can still be reattached). */
  private static readonly REQUEST_MESSAGE_LIMIT = 200;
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
   * Subagent panel records stashed by `retainLiveTurn`, keyed by thread id:
   * a background thread's rows keep receiving `agent_event` and delegation
   * frames (routed through `resolveSubagentPanel`) and are restored by
   * `adoptThread` when the thread reopens. `maybeDropBackgroundPanel`
   * retires a stash once nothing about it is live anymore; finished rows of
   * a settled turn come from the thread history instead. Reactive: the
   * sidebar's `workingStatus` reads the stashes to keep a "working" ring on
   * a thread whose only activity is still-running background subagents.
   */
  liveSubagentPanels = $state(new Map<string, SubagentPanelState>());
  /**
   * Reactive projection of `liveTurns` for the sidebar's working ring: the
   * ids of background threads whose retained turn still streams. An array
   * (not a Map) because rows read membership per id and array reads track
   * reliably across add and remove. Maintained at the same transitions that
   * own the stash.
   */
  private backgroundStreaming = $state<string[]>([]);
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
  private defaultApplied = false;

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
   * The three bookkeeping collaborators. They hold no state of their own:
   * they reach this instance's `$state` fields through the `ChatStateHost`
   * contract, so reactivity is the coordinator's, unchanged.
   */
  readonly turns: TurnRegistry;
  readonly subagents: SubagentRegistry;
  readonly attachments: AttachmentRegistry;

  constructor(readonly client: ChibiTransport = transport, ownerId: string | null = null) {
    this.ownerId = ownerId;
    this.turns = new TurnRegistry(this);
    this.subagents = new SubagentRegistry(this);
    this.attachments = new AttachmentRegistry(this);
  }

  /**
   * Keep the ownership claim in step with the open thread (panes only;
   * `ownerId === null` never touches the registry). The registry claim rides
   * the current `threadId`, so a thread switch through any path (`openThread`,
   * `newThread`, the Fork that opens its copy) moves the claim atomically at
   * the same point the switch settles. `onThreadChange` fires here too: the
   * store persists the layout on every pane thread change.
   */
  private syncOwnershipClaim(): void {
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
    on(EVENT_STATUS, (e) => this.onStatus(e));
    on(EVENT_DELTA, (e) => this.onDelta(e));
    on(EVENT_RESULT, (e) => this.onResult(e));
    on(EVENT_ERROR, (e) => this.onError(e));
    on(EVENT_MESSAGE, (e) => this.onBackgroundMessage(e));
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

  /** The open thread's panel rows (read-only view for components and tests). */
  get subagentRows(): SubagentRow[] {
    return this.subagentPanel.rows;
  }

  get subagentSummary(): SubagentSummary {
    const running = this.subagentPanel.rows.filter((r) => r.state === 'running').length;
    return {
      running,
      // Counters, not row filters: the bounded list may evict finished rows,
      // and the counts must still be honest afterwards.
      done: this.subagentPanel.done,
      error: this.subagentPanel.error,
    };
  }

  /**
   * The tool call currently running in the newest in-flight turn, for the
   * activity line: the latest still-open entry of the last streaming
   * assistant message, or null when no tool is open (the line then falls back
   * to the honest status/subagent text). Honest by construction: it only
   * reports `tool_event` data, never an invented name.
   */
  get activeTool(): { name: string; args?: unknown } | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const message = this.messages[i];
      if (!message.streaming) continue;
      const calls = message.toolCalls ?? [];
      for (let j = calls.length - 1; j >= 0; j--) {
        if (calls[j].running) return { name: calls[j].name, args: calls[j].args };
      }
      return null;
    }
    return null;
  }

  /**
   * Gate the optional event families on the ready handshake. The ready info
   * is the single capability source; turning a gate off detaches its listener,
   * so an unsupported backend leaves the feature with no listeners and no DOM.
   */
  private applyCapabilities(ready: ReadyInfo | null | undefined): void {
    this.applySubagentCapability(ready);
    this.applyToolEventCapability(ready);
    this.applyMediaCapability(ready);
  }

  private applySubagentCapability(ready: ReadyInfo | null | undefined): void {
    const enabled = ready?.subagents === true;
    this.subagentsEnabled = enabled;
    if (enabled && this.agentEventUnlisten === null) {
      this.unlisten.push(this.client.on(EVENT_AGENT_EVENT, (e) => this.onAgentEvent(e)));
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
      this.unlisten.push(this.client.on(EVENT_TOOL_EVENT, (e) => this.onToolEvent(e)));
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
    // catalog has not arrived yet — `preselectDefault` also runs when it does.
    this.defaultApplied = false;
    this.preselectDefault();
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
      this.markBackgroundStreaming(id, false);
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
    this.turns.adoptThread();
    this.syncOwnershipClaim();
    // A restored background message may have completed after the last
    // successful save: snapshot it right away instead of waiting for the
    // next turn.
    if (retained?.messages.some((m) => !m.streaming)) void this.save();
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
   * instead. Best effort, and failure-tolerant: a transient failure (a busy
   * backend, a timeout, a backend error frame) keeps the previous non-empty
   * catalog usable instead of wiping it, so the picker never goes empty on a
   * hiccup. The list is cleared only when the ready info explicitly reports
   * the capability as unadvertised.
   */
  async refreshModels(): Promise<void> {
    if (this.modelsFetching) return;
    this.modelsFetching = true;
    try {
      const ready: ReadyInfo | null = await this.client.invoke('get_ready_info');
      this.applyCapabilities(ready);
      if (ready === null) {
        // No handshake info right now (not connected yet, mid-reconnect):
        // a transient state, keep the previous catalog instead of wiping it.
        this.modelsLoaded = true;
        return;
      }
      if (ready.models !== true) {
        // The ready info explicitly reports the capability as unadvertised:
        // this is the only case that clears the catalog.
        this.models = [];
        this.modelsLoaded = true;
        return;
      }
      const catalog = await this.client.invoke('list_models', {
        threadId: this.threadId === '' ? null : this.threadId,
      });
      this.models = catalog.models;
      this.defaultModel = catalog.default ?? null;
      this.preselectDefault();
      this.modelsLoaded = true;
    } catch {
      // Transient failure: keep the previous non-empty list. An empty start
      // still settles as loaded (the selector then reads unsupported).
      this.modelsLoaded = true;
    } finally {
      this.modelsFetching = false;
    }
  }

  /**
   * New-chat preselect (roadmap item 4): a blank chat with no user choice
   * adopts the account default the `models_result` frame reported. A manual
   * pick, an existing thread's stored model (consumed in `openThread`) or a
   * `default: null` catalog all keep the old no-selection behavior — the
   * backend then runs its own default, exactly as before.
   */
  private preselectDefault(): void {
    if (this.defaultApplied || this.model !== undefined) return;
    if (this.messages.length > 0 || this.defaultModel === null) return;
    this.model = this.defaultModel.model;
    this.defaultApplied = true;
  }

  /**
   * Mint the implicit thread id before the first send without sending: the
   * composer's upload staging needs the stable uuid (the backend uploads dir
   * is keyed by its wire hash) the moment a file is picked, not when the
   * prompt finally goes out. Keeps a model picked before the mint.
   */
  ensureThreadId(): string {
    this.newThreadIfNeeded();
    return this.threadId;
  }

  /**
   * Submit one turn: the prompt (possibly empty when the turn carries
   * attachments (the backend accepts an attachment-only request) plus the
   * optional staged-upload registrations. Resolves true when the request was
   * accepted (the ack arrived), false when the submit failed. The caller
   * keeps the draft (chips, text) so the send can be retried.
   */
  async sendUserMessage(
    prompt: string,
    attachments?: RequestAttachmentSpec[] | null,
  ): Promise<boolean> {
    const text = prompt.trim();
    if (text.length === 0 && (attachments === undefined || attachments === null || attachments.length === 0)) {
      return false;
    }
    this.newThreadIfNeeded();

    // Captured before the awaits (the same pinning as `rename`): a thread
    // switch while the snapshot save or the dispatch round trip is in flight
    // must not retarget the prompt to the newly open thread. The model rides
    // the capture too: `openThread` restores the incoming thread's stored
    // model, and dispatching the original thread's turn with it would run
    // the wrong selection.
    const id = this.threadId;
    const model = this.model ?? null;

    this.messages.push(
      {
        id: newId(),
        role: 'user',
        content: text,
        createdAt: Date.now(),
        streaming: false,
        lost: false,
        // The staged uploads render as the bubble's chips (the describe-copy
        // entries are backend-internal and dropped by the view conversion).
        attachments: viewsFromSpecs(attachments ?? []),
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
    // Keep the turn's own array reference: if the user switches away while
    // the save is in flight, the open view is rehydrated and these bubbles
    // leave `this.messages`; the stale branch below stashes this array as
    // the thread's live turn so the turn still renders on switch-back.
    const turnMessages = this.messages;
    this.lostCount = 0;
    this.lostPrompt = null;
    // A new send supersedes this thread's earlier in-flight requests; other
    // threads' live turns are untouched.
    this.turns.dropThreadRequests(id);
    this.inFlight = true;
    await this.save();

    let ack: { requestId: string };
    try {
      ack = await this.client.invoke('send_request', {
        prompt: text,
        threadId: id,
        // No selection keeps the backend default (the frame omits the field).
        model,
        attachments: attachments ?? null,
      });
    } catch (err) {
      assistantRef.streaming = false;
      const cmdError = asCmdError(err);
      assistantRef.error = cmdError ?? { code: 'send_failed', message: String(err) };
      if (this.threadId !== id) {
        // The dispatch failed and the user has already moved on: park the
        // failed turn on its own thread (the stash survives via needsPersist)
        // instead of snapshotting the newly open one.
        this.liveTurns.set(id, { messages: turnMessages, needsPersist: true });
        this.markBackgroundStreaming(id, false);
        this.syncInFlight();
        return false;
      }
      this.inFlight = false;
      await this.save();
      return false;
    }

    assistantRef.requestId = ack.requestId;
    this.pending.set(ack.requestId, {
      requestId: ack.requestId,
      messageId: assistantRef.id,
      prompt: text,
      threadId: id,
    });
    this.trackRequestMessage(ack.requestId, assistantRef.id);
    // Deltas that arrived before the ack resolve.
    const early = this.orphanDeltas.get(ack.requestId);
    if (early) {
      assistantRef.content += early.join('');
      this.orphanDeltas.delete(ack.requestId);
    }
    // Tool events that raced the ack replay in arrival order.
    const earlyTools = this.orphanToolEvents.get(ack.requestId);
    if (earlyTools) {
      for (const event of earlyTools) this.applyToolEvent(assistantRef, event);
      this.orphanToolEvents.delete(ack.requestId);
    }
    // Attachment frames that raced the ack replay in arrival order.
    const earlyAttachments = this.orphanAttachments.get(ack.requestId);
    if (earlyAttachments) {
      this.attachments.attachViews(assistantRef, earlyAttachments);
      this.orphanAttachments.delete(ack.requestId);
    }
    if (this.threadId !== id) {
      // The user switched while the save or the dispatch round trip was in
      // flight: the prompt still belongs to the thread it was typed into,
      // and the ack targets it. Park the turn on that thread's live-turn
      // stash (the same background flow a mid-stream switch takes): deltas
      // resolve through the retained messages, the terminal frame persists
      // via `persistBackgroundTurn`, and the sidebar flags the working row.
      this.liveTurns.set(id, { messages: turnMessages, needsPersist: false });
      this.markBackgroundStreaming(id, assistantRef.streaming);
      this.syncInFlight();
    }
    return true;
  }

  /** `esc to interrupt`: targeted cancel of the newest in-flight request of the open thread. */
  async cancel(): Promise<void> {
    const entries = [...this.pending.values()].filter((e) => e.threadId === this.threadId);
    const last = entries[entries.length - 1];
    if (!last) return;
    try {
      await this.client.invoke('cancel_request', { requestId: last.requestId });
    } catch {
      // Cancel is advisory; the terminal frame (or lost-marking) decides.
    }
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

  /** §9.2 re-submit offer: re-send the last lost prompt as a new request. */
  resubmit(): Promise<boolean> {
    const prompt = this.lostPrompt;
    if (prompt === null) return Promise.resolve(false);
    this.lostPrompt = null;
    this.lostCount = 0;
    return this.sendUserMessage(prompt);
  }

  /**
   * Append one local user-role message to the open thread and snapshot it, with
   * no backend turn (the collection "forward into an agent thread" path inserts
   * the forwarded text as a user message the user can then send or keep).
   * Stored attachments ride along when given (the forward-out path stages the
   * files into this thread's uploads dir first). The background-thread twin
   * lives on the threads store (`appendUserMessage`).
   */
  async appendLocalUserMessage(content: string, attachments?: StoredAttachment[]): Promise<void> {
    if (this.threadId === '') return;
    this.messages.push({
      id: newId(),
      role: 'user',
      content,
      createdAt: Date.now(),
      streaming: false,
      lost: false,
      attachments: attachments?.length ? attachments.map(attachmentViewFromStored) : undefined,
    });
    await this.save();
  }

  /**
   * User-initiated rename of the open thread (sidebar context menu): set the
   * override, patch the sidebar entry in place and persist via the regular
   * snapshot. The name is also pushed to the backend (fire-and-forget,
   * best-effort): the first request of a session echoes the backend's stored
   * name, so a rename that only lands locally would be reverted by it.
   * Accepted for v1: a later agent-side `backend://thread_renamed` for the
   * same open thread still overrides this user rename.
   */
  async rename(newTitle: string): Promise<void> {
    const title = newTitle.trim();
    if (title === '' || this.threadId === '') return;
    // Captured before the await: a thread switch while the save is in
    // flight must not retarget the backend rename to the newly open thread.
    const id = this.threadId;
    this.titleOverride = title;
    threads.applyRename(id, title);
    await this.save();
    void threads.persistBackendRename(id, title);
  }

  /**
   * User-initiated "Move to group" for the open thread (sidebar context
   * menu): set the override, patch the sidebar entry in place and persist
   * via the regular snapshot. `null` clears the group. Background threads
   * go through `threads.setGroup` instead (ThreadSidebar).
   */
  async moveToGroup(group: string | null): Promise<void> {
    if (this.threadId === '') return;
    const name = group?.trim() ?? '';
    this.groupOverride = name === '' ? null : name;
    threads.applyGroup(this.threadId, this.groupOverride);
    await this.save();
  }

  /**
   * Keep the open thread's group override in step with a sidebar group rename
   * (roadmap item 9 follow-up): when the open thread sat in the renamed group,
   * its override follows the new name, so the next regular snapshot save does
   * not restore the old one. A name comparison is case-insensitive, the same
   * identity the sidebar groups by.
   */
  applyGroupRename(from: string, to: string): void {
    const current = this.groupOverride;
    if (current === null || current.toLowerCase() !== from.trim().toLowerCase()) return;
    this.groupOverride = to.trim();
  }

  /**
   * Drop the open thread's group override when its group is deleted (roadmap
   * item 9 follow-up): the thread becomes ungrouped, so the next snapshot save
   * persists it without a group instead of resurrecting the deleted name.
   */
  clearGroup(name: string): void {
    const current = this.groupOverride;
    if (current === null || current.toLowerCase() !== name.trim().toLowerCase()) return;
    this.groupOverride = null;
  }

  /**
   * Sidebar `Fork` (roadmap item 5): clone the source thread's backend
   * history into a fresh thread via `fork_thread` (the backend's
   * `/new_thread_with_current_context`), then persist a local snapshot for
   * the copy and open it. The snapshot is only written after the backend's
   * terminal frame, so a failed fork leaves no ghost sidebar entry; failures
   * surface through the standard error banner.
   *
   * @param sourceId the thread to fork; defaults to the open thread.
   */
  async fork(sourceId?: string): Promise<void> {
    if (this.forking) return;
    const source = sourceId ?? this.threadId;
    if (source === '') return;
    this.forking = true;
    try {
      let stored: StoredThread;
      try {
        stored = await threads.load(source);
      } catch (err) {
        this.reportForkFailure(err);
        return;
      }
      const forkedId = newId();
      // The fork carries a human-readable name (the same title the local
      // snapshot gets): the backend registers it at clone time, so the
      // stored name never degrades to the numeric wire id placeholder.
      const forkTitle = `Fork of ${stored.title === '' ? 'New chat' : stored.title}`;
      // Subscribe before the invoke (the bridge arms its models wait the
      // same way, bridge.rs:1244): the destination id is minted here, so
      // the terminal frame is correlated by thread id and a frame emitted
      // while the invoke round trip is still in flight cannot be missed.
      const wait = this.awaitForkOutcome(forkedId);
      try {
        await this.client.invoke('fork_thread', {
          sourceThreadId: source,
          newThreadId: forkedId,
          name: forkTitle,
        });
      } catch (err) {
        wait.cancel();
        this.reportForkFailure(err);
        return;
      }
      const outcome = await wait.promise;
      if (!outcome.ok) {
        errors.push('fork_failed', outcome.message, 'fork_thread');
        return;
      }
      try {
        await threads.save({
          ...stored,
          id: forkedId,
          title: forkTitle,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        // Forking the open thread opens the copy; forking a background row
        // just leaves it in the (already refreshed) sidebar list.
        if (source === this.threadId) await this.openThread(forkedId);
      } catch (err) {
        // The copy either exists by now or was never written; either way
        // the failure reaches the banner instead of escaping unhandled.
        this.reportForkFailure(err);
        return;
      }
    } finally {
      this.forking = false;
    }
  }

  /**
   * Wait for the fork request's terminal frame, subscribed before the
   * `fork_thread` invoke and correlated by the minted destination thread id
   * (the request id is only known after the ack, so a frame emitted during
   * the invoke round trip must not be missed). The destination thread is
   * not the open one, so the regular handlers ignore its events; the wait
   * resolves on `result` (success), `error` (the backend's failure message),
   * a disconnect, or the `FORK_OUTCOME_TIMEOUT_MS` bound. `cancel()`
   * releases the subscription when the invoke itself already failed.
   */
  private awaitForkOutcome(forkedId: string): {
    promise: Promise<{ ok: boolean; message: string }>;
    cancel: () => void;
  } {
    let settled = false;
    let cleanup: () => void = () => {};
    let resolveOutcome: (outcome: { ok: boolean; message: string }) => void = () => {};
    const finish = (ok: boolean, message: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveOutcome({ ok, message });
    };
    const offResult = this.client.on(
      EVENT_RESULT,
      (e: { requestId: string; threadId: string }) => {
        if (e.threadId === forkedId) finish(true, '');
      },
    );
    const offError = this.client.on(
      EVENT_ERROR,
      (e: { requestId: string; threadId: string; message: string }) => {
        if (e.threadId === forkedId) finish(false, e.message);
      },
    );
    const offConnection = this.client.on(EVENT_CONNECTION, (e: { state: string }) => {
      if (e.state === 'disconnected') {
        finish(false, 'Connection lost before the fork completed.');
      }
    });
    const timer = setTimeout(() => finish(false, FORK_TIMEOUT_MESSAGE), FORK_OUTCOME_TIMEOUT_MS);
    cleanup = () => {
      offResult();
      offError();
      offConnection();
      clearTimeout(timer);
    };
    const promise = new Promise<{ ok: boolean; message: string }>((resolve) => {
      resolveOutcome = resolve;
    });
    return { promise, cancel: cleanup };
  }

  /** Standard failure surface: machine-readable codes to the banner. */
  private reportForkFailure(err: unknown): void {
    if (!errors.catchCommandFailure('fork_thread', err)) {
      errors.push('fork_failed', String(err), 'fork_thread');
    }
  }

  // ------------------------------------------------------------------
  // Event handlers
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
          .map((m) => this.toStoredMessage(m));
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

  private onStatus(event: { requestId: string; threadId: string; state: string }): void {
    if (this.foreignFrame(event.threadId)) return;
    if (event.threadId !== this.threadId) return;
    // Lifecycle info only; deltas and the terminal frame carry the content.
  }

  private onDelta(event: { requestId: string; threadId: string; text: string }): void {
    // Another pane owns this thread: drop the frame before any lookup or
    // stash (the orphan parking below must never hold foreign traffic).
    if (this.foreignFrame(event.threadId)) return;
    const found = this.turns.entry(event.requestId);
    if (!found) {
      // A superseded request may still stream deltas that left the backend
      // before its cancel landed: recover the delta into its settled
      // placeholder through the retained correlation instead of parking it
      // forever.
      if (this.turns.applyLateDelta(event)) return;
      // Unknown traffic from another thread is not ours to keep; only the
      // open thread's racing deltas are parked for the ack flush.
      if (event.threadId !== this.threadId) return;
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
    thoughts?: string;
  }): void {
    if (this.foreignFrame(event.threadId)) return;
    const found = this.turns.entry(event.requestId);
    if (!found) {
      // No pending entry: a superseded request's late answer recovers into
      // its settled placeholder; anything else was already settled and stays
      // untouched.
      this.turns.settleLateTerminal(event.requestId, event.threadId, (message) => {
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
    if (event.model !== undefined && entry.threadId === this.threadId) this.model = event.model;
    message.streaming = false;
    this.pending.delete(event.requestId);
    this.syncInFlight();
    if (entry.threadId !== this.threadId) {
      // The turn finished while its thread was in the background: persist it
      // there (the regular save below snapshots the open thread only). Its
      // panel stash goes too, unless subagents still report (their events
      // keep updating the stashed rows until the zero-active retire).
      this.markBackgroundStreaming(entry.threadId, false);
      const panel = this.liveSubagentPanels.get(entry.threadId);
      if (panel && panel.rows.every((r) => r.state !== 'running')) {
        this.liveSubagentPanels.delete(entry.threadId);
      }
      void this.persistBackgroundTurn(entry.threadId);
      return;
    }
    if (event.usage) this.lastUsage = event.usage;
    // Turn completion (researched backend semantics): the backend seals the
    // request state right before writing the result frame. Activity that
    // already drained is cleared now; background subagents that outlive the
    // result keep reporting (the backend still accepts their events), and
    // its authoritative zero-active finished retires them. The next turn's
    // send (or a thread switch) resets whatever remains.
    if (this.subagentPanel.rows.every((r) => r.state !== 'running')) {
      this.subagentPanel = freshSubagentPanel();
    }
    // The turn's uploads are now backend-persisted under their uuid names:
    // refresh the chips so they keep rendering past the send.
    this.attachments.refreshSettledTurnAttachments(entry);
    void this.save();
  }

  private onError(event: {
    requestId: string;
    threadId: string;
    code: string;
    message: string;
  }): void {
    if (this.foreignFrame(event.threadId)) return;
    const found = this.turns.entry(event.requestId);
    if (!found) {
      // The `unknown_request` reply to a cancel of an already-finished
      // request is bookkeeping, not a failure: swallow it so it never
      // paints a red error strip (the placeholder keeps its superseded
      // marker until the real terminal frame lands).
      if (event.code === 'unknown_request') return;
      // No pending entry: a superseded request's late failure settles its
      // placeholder with the real error (the marker goes); anything else was
      // already settled and stays untouched.
      this.turns.settleLateTerminal(event.requestId, event.threadId, (message) => {
        message.error = { code: event.code, message: event.message };
      });
      return;
    }
    const { entry, message } = found;
    message.error = { code: event.code, message: event.message };
    message.streaming = false;
    this.pending.delete(event.requestId);
    this.syncInFlight();
    if (entry.threadId === this.threadId) {
      // A failed turn still consumed (and persisted) its staged uploads at
      // request validation: refresh the chips the same way a settled turn
      // does, so an errored send does not leave dead chips behind.
      this.attachments.refreshSettledTurnAttachments(entry);
      void this.save();
    } else {
      this.markBackgroundStreaming(entry.threadId, false);
      void this.persistBackgroundTurn(entry.threadId);
    }
  }

  private onBackgroundMessage(event: {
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
    if (event.threadId !== this.threadId && this.foreignFrame(event.threadId)) return;
    if (event.threadId !== this.threadId) {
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
      this.attachments.drainBackgroundAttachments(event.threadId, message);
      const retained = this.liveTurns.get(event.threadId);
      if (retained) {
        retained.messages.push(message);
      } else {
        this.liveTurns.set(event.threadId, { messages: [message], needsPersist: false });
      }
      void this.persistBackgroundTurn(event.threadId);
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
    this.attachments.drainBackgroundAttachments(this.threadId, message);
    this.messages.push(message);
    void this.save();
  }

  private onAgentEvent(event: AgentEventEvent): void {
    // Another pane owns this thread: drop before `resolveSubagentPanel`
    // creates (and keeps growing) a background stash for it.
    if (this.foreignFrame(event.threadId)) return;
    // Frames are routed by thread, not gated on the open one: a background
    // thread's events update its stashed panel (see `resolveSubagentPanel`),
    // which is what keeps in-flight rows alive across a chat switch.
    const panel = this.subagents.resolveSubagentPanel(event.threadId);
    // The backend's force-emitted zero-active `finished` (name omitted) is
    // the authoritative retire signal: it closes out a turn's background
    // subagent activity after the result frame sealed the request (the
    // Python stdio runner emits it with name=None, force=True).
    if (event.name === undefined && event.active === 0) {
      this.subagents.retireAllRunningRows(panel);
      this.subagents.maybeDropBackgroundPanel(event.threadId);
      return;
    }
    const name = event.name ?? 'subagent';
    if (event.event === 'started') {
      this.subagents.startSubagentRow(panel, event.id, name, this.subagents.takeDelegation(panel, name));
      return;
    }
    if (event.event === 'finished') {
      this.subagents.finishSubagentRow(panel, event.id, name);
      // A zero-active finished retires every row still running.
      if (event.active === 0) this.subagents.retireAllRunningRows(panel);
      this.subagents.maybeDropBackgroundPanel(event.threadId);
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
  private onToolEvent(event: ToolEventEvent): void {
    // Another pane owns this thread: drop before the delegation stash or the
    // orphan parking sees the frame.
    if (this.foreignFrame(event.threadId)) return;
    // Delegation frames double as subagent-panel metadata; they are routed by
    // thread (the open thread's record, or the background thread's stash), so
    // the panel keeps its enrichment across a chat switch in both directions.
    if (event.name === DELEGATE_TOOL) {
      this.subagents.onDelegateToolEvent(this.subagents.resolveSubagentPanel(event.threadId), event);
      this.subagents.maybeDropBackgroundPanel(event.threadId);
    }
    const found = this.turns.entry(event.requestId);
    if (!found) {
      // The request already settled (or was superseded): reattach the event
      // to its turn's message from the retained correlation, draining any
      // events parked while the lookup failed, in arrival order.
      if (this.applyLateToolEvent(event)) return;
      // Unknown traffic from another thread is not ours to keep; only the
      // open thread's racing tool events are parked for the ack flush.
      if (event.threadId !== this.threadId) return;
      const stash = this.orphanToolEvents.get(event.requestId) ?? [];
      stash.push(event);
      this.orphanToolEvents.set(event.requestId, stash);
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
  private applyLateToolEvent(event: ToolEventEvent): boolean {
    const messageId = this.requestMessages.get(event.requestId);
    if (messageId === undefined) return false;
    const retained = this.liveTurns.get(event.threadId);
    const message =
      this.messages.find((m) => m.id === messageId) ??
      retained?.messages.find((m) => m.id === messageId);
    if (message) {
      this.drainParkedToolEvents(event.requestId, message, event);
      if (event.threadId === this.threadId) {
        // The turn is already snapshotted (its terminal frame was processed):
        // persist the late outcome instead of waiting for the next turn, or a
        // chat switch would rehydrate the stale running/stuck state.
        void this.save();
      } else if (retained) {
        // Background turn: re-persist through the load-merge-save round trip.
        void this.persistBackgroundTurn(event.threadId);
      }
      return true;
    }
    // The open thread's miss stays parked (the message may still appear).
    if (event.threadId === this.threadId) return false;
    // A settled background turn whose in-memory copy is already gone: apply
    // the late outcome straight onto the stored snapshot.
    void this.applyLateToolEventStored(event, messageId);
    return true;
  }

  /** Replay parked events (arrival order), then the late one, onto a message. */
  private drainParkedToolEvents(
    requestId: string,
    message: ChatMessage,
    event: ToolEventEvent,
  ): void {
    const parked = this.orphanToolEvents.get(requestId);
    if (parked) {
      this.orphanToolEvents.delete(requestId);
      for (const parkedEvent of parked) this.applyToolEvent(message, parkedEvent);
    }
    this.applyToolEvent(message, event);
  }

  /**
   * Apply a late tool event to an already-persisted message of a background
   * thread (its in-memory copy was dropped after the last save). A no-op when
   * the snapshot has no such message or the thread was opened meanwhile.
   */
  private async applyLateToolEventStored(event: ToolEventEvent, messageId: string): Promise<void> {
    try {
      // The load-modify-save runs under the thread's store lock and re-reads
      // the snapshot inside it, so the event is applied to the latest stored
      // state instead of a stale copy another queued save is replacing.
      await threads.serialize(event.threadId, async ({ load, save }) => {
        const stored = await load(event.threadId);
        if (this.threadId === event.threadId) return;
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
  private trackRequestMessage(requestId: string, messageId: string): void {
    this.requestMessages.delete(requestId);
    this.requestMessages.set(requestId, messageId);
    while (this.requestMessages.size > ChatState.REQUEST_MESSAGE_LIMIT) {
      const oldest = this.requestMessages.keys().next().value;
      if (oldest === undefined) break;
      this.requestMessages.delete(oldest);
    }
  }

  applyToolEvent(message: ChatMessage, event: ToolEventEvent): void {
    // Reassign the whole list rather than mutating through a `??=` value: an
    // assignment expression on a `$state` property yields the raw array, and
    // pushing into it bypasses the proxy (Svelte's `assignment_value_stale`).
    const calls = message.toolCalls ? [...message.toolCalls] : [];
    if (event.phase === 'start') {
      calls.push({
        id: `${event.requestId}:${this.toolCallSeq++}`,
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
      id: `${event.requestId}:${this.toolCallSeq++}`,
      name: event.name,
      ok: event.ok ?? true,
      resultPreview: event.resultPreview,
      running: false,
    });
    message.toolCalls = calls;
  }


  // ------------------------------------------------------------------
  // Media attachments (backend://attachment + history recovery)
  // ------------------------------------------------------------------






  /** Settles when the latest history recovery of the open thread is done. */
  recoverySettled: Promise<void> = Promise.resolve();




  private onConnection(event: { state: string }): void {
    if (event.state !== 'disconnected') return;
    const entries = [...this.pending.values()];
    if (entries.length === 0) return;
    // Every live request is dead: mark its message lost, whether the thread
    // is open (the banner) or in the background (persisted with the turn).
    const lostThreads = new Set<string>();
    let openCount = 0;
    let openPrompt: string | null = null;
    for (const pending of entries) {
      const found = this.turns.entry(pending.requestId);
      if (found) {
        found.message.lost = true;
        found.message.streaming = false;
      }
      if (pending.threadId === this.threadId) {
        openCount++;
        openPrompt = pending.prompt;
      } else {
        lostThreads.add(pending.threadId);
      }
    }
    this.pending.clear();
    this.orphanDeltas.clear();
    this.orphanToolEvents.clear();
    this.orphanAttachments.clear();
    // A new connection means a fresh backend process: no superseded request
    // will ever deliver its late terminal frame anymore.
    this.supersededRequests.clear();
    this.lostCount = openCount;
    this.lostPrompt = openPrompt;
    this.syncInFlight();
    for (const threadId of lostThreads) {
      // Every background request of the thread just died: nothing streams.
      this.markBackgroundStreaming(threadId, false);
      void this.persistBackgroundTurn(threadId);
    }
  }

  private onCwdUpdate(event: { threadId?: string; cwd: string }): void {
    if (event.threadId !== undefined && event.threadId !== this.threadId) return;
    this.cwd = event.cwd;
  }

  private onThreadRenamed(event: ThreadRenamedEvent): void {
    // Another pane owns this thread: its own instance applies (and persists)
    // the rename; a second writer here would race it for nothing.
    if (this.foreignFrame(event.threadId)) return;
    if (event.threadId !== this.threadId) {
      // A background thread has no in-memory copy: persist the rename so the
      // stored snapshot (and every later reopen) carries the new name.
      void threads.renameStored(event.threadId, event.name);
      return;
    }
    this.titleOverride = event.name;
    threads.applyRename(event.threadId, event.name);
    // The regular snapshot only rides send/terminal frames; persist here too,
    // so a rename landing after the last turn is not lost: the next reopen
    // restores `titleOverride` from the stored title, and a stale store would
    // bring the old name back (the stale active-title bug).
    void this.save();
  }

  /** A re-fetch (`list_models`) fans the same catalog out as this event. */
  private onModels(event: { models: ModelEntry[]; default?: DefaultModel | null }): void {
    this.models = event.models;
    this.defaultModel = event.default ?? null;
    this.preselectDefault();
    this.modelsLoaded = true;
  }

  /** The catalog became available after the first attempt missed it. */
  private onReady(event: ReadyInfo): void {
    // A fresh handshake re-advertises everything: re-apply the optional gates
    // even when the catalog was already loaded.
    this.applyCapabilities(event);
    // Re-fetch on every ready/reconnect, not only when the list is empty: the
    // backend's `list_models` is uncached, so a partial round (one provider's
    // enumeration failed) can leave a non-empty but incomplete catalog stuck
    // for the whole session. The next full fetch replaces it, no merge.
    if (event.models) void this.refreshModels();
    // A reconnect re-handshakes the backend: the open thread's persisted
    // media may have grown in a previous session or on another surface.
    if (event.media && this.threadId !== '') void this.attachments.recoverAttachments();
  }

  // ------------------------------------------------------------------
  // Persistence + internals
  // ------------------------------------------------------------------

  syncInFlight(): void {
    this.inFlight = [...this.pending.values()].some((e) => e.threadId === this.threadId);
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
    if (threadId === this.threadId) {
      if (this.inFlight || this.messages.some((m) => m.streaming)) return 'streaming';
      return this.subagentPanel.rows.some((r) => r.state === 'running') ? 'working' : null;
    }
    if (this.backgroundStreaming.includes(threadId)) return 'working';
    const panel = this.liveSubagentPanels.get(threadId);
    return panel !== undefined && panel.rows.some((r) => r.state === 'running')
      ? 'working'
      : null;
  }

  /** Add or remove one thread id on the sidebar's working projection. */
  markBackgroundStreaming(threadId: string, streaming: boolean): void {
    const idx = this.backgroundStreaming.indexOf(threadId);
    if (streaming && idx === -1) this.backgroundStreaming.push(threadId);
    if (!streaming && idx !== -1) this.backgroundStreaming.splice(idx, 1);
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
      id: this.threadId,
      title: this.title,
      createdAt: this.threadCreatedAt,
      updatedAt: Date.now(),
      messages: this.messages
        .filter((m) => !m.streaming)
        .map((m) => this.toStoredMessage(m)),
      lastModel: this.model ?? null,
      group: this.groupOverride,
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

