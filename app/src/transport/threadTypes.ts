/**
 * Persisted thread and collection shapes (`thread_store.rs` and
 * `collection_store.rs` mirrors).
 */

/** Sidebar projection of one thread snapshot (`thread_store::ThreadMeta`). */
export interface ThreadMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  lastModel?: string | null;
  /** Optional folder-group name; absent (or null) means ungrouped. */
  group?: string | null;
}

/**
 * One hit of `thread_search` (`thread_store::ThreadHit`): a `ThreadMeta` plus
 * how many message bodies matched and a one-line excerpt around the first
 * body match. A thread that matched through its title alone reports
 * `matchCount: 0` and no snippet.
 */
export interface ThreadHit extends ThreadMeta {
  matchCount: number;
  snippet?: string | null;
}

export interface StoredUsage {
  inputTokens: number;
  outputTokens: number;
  contextWindow?: number | null;
}

/**
 * Persisted foreground tool call of a turn (`ChatMessage.toolCalls` snapshot
 * form). The thread store keeps this field verbatim in `StoredMessage.extra`
 * (additive format: unknown fields are preserved, never dropped), so an older
 * shell round-trips it without knowing it.
 */
export interface StoredToolCall {
  id: string;
  name: string;
  args?: unknown;
  ok?: boolean | null;
  resultPreview?: string | null;
  running?: boolean;
}

/**
 * Persisted terminal-failure marker of a message (`ChatMessage.error`
 * snapshot form). The marker is written verbatim (the backend's
 * `backend://error` code and message, or the local `superseded` /
 * `send_failed` code); the bubble maps the friendly copy at render time.
 * The thread store keeps the field verbatim in `StoredMessage.extra`
 * (additive format), so an older shell round-trips it without knowing it.
 */
export interface StoredMessageError {
  code: string;
  message: string;
}

/**
 * One chat bubble (`thread_store::StoredMessage`).
 */
export interface StoredMessage {
  id: string;
  role: string;
  content: string;
  createdAt?: number;
  model?: string | null;
  provider?: string | null;
  thoughts?: string | null;
  usage?: StoredUsage | null;
  /** The turn's foreground tool calls, in arrival order; null when none. */
  toolCalls?: StoredToolCall[] | null;
  /**
   * Media attachments of the message (user uploads and agent media), in
   * arrival order; null when none. The thread store keeps this field
   * verbatim in `StoredMessage.extra` (additive format), so it survives a
   * reopen and an app restart like `toolCalls`.
   */
  attachments?: StoredAttachment[] | null;
  /**
   * The turn's terminal failure marker, null when the turn settled cleanly.
   * Rides `StoredMessage.extra` in the thread store, like `toolCalls` and
   * `attachments`.
   */
  error?: StoredMessageError | null;
}

/**
 * Persisted attachment metadata (the snapshot form of one media entry, the
 * subset of `AttachmentWire` that rendering needs). `payload` is the backend
 * storage path (or remote URL); the display URI is recomputed on render.
 */
export interface StoredAttachment {
  kind: 'image' | 'video' | 'audio' | 'file';
  mimeType: string;
  filename: string;
  size: number;
  /** `file` (backend storage path) or `url`. */
  source: 'file' | 'url';
  payload: string;
  caption?: string | null;
}

/**
 * One persisted dock row state. `stale` marks a row that came back from a
 * snapshot still marked running in a thread whose request is no longer live
 * (plan D4): the dock store never produces it from a frame.
 */
export type StoredDockRowState = 'running' | 'done' | 'error' | 'stale';

/**
 * One persisted dock tool-call row (`ChatDockState.tools` element or a
 * subagent row's nested call). Times are epoch ms and are persisted as they
 * are, so a terminal row's removal countdown resumes after a restart.
 */
export interface StoredDockToolRow {
  id: string;
  requestId: string;
  name: string;
  args?: unknown;
  state: StoredDockRowState;
  ok?: boolean;
  resultPreview?: string;
  startedAt: number;
  endedAt?: number;
  expiresAt?: number;
  deadReckoned?: boolean;
}

/** One persisted dock subagent row, with the tool calls it issued nested. */
export interface StoredDockSubRow {
  id: string;
  tag: string;
  requestId: string;
  name: string;
  model: string | null;
  task?: string;
  state: StoredDockRowState;
  error?: string;
  startedAt: number;
  endedAt?: number;
  expiresAt?: number;
  delegateCallId?: string;
  calls: StoredDockToolRow[];
}

/** One chat's persisted dock snapshot: the thread-level `dock` field. */
export interface StoredDock {
  tools: StoredDockToolRow[];
  subs: StoredDockSubRow[];
}

/** Full thread snapshot (`thread_store::StoredThread`). */
export interface StoredThread {
  id: string;
  title: string;
  createdAt?: number;
  updatedAt?: number;
  messages: StoredMessage[];
  lastModel?: string | null;
  lastUsage?: StoredUsage | null;
  /** Optional folder-group name; absent (or null) means ungrouped. */
  group?: string | null;
  /**
   * The chat's tool-call and subagent dock snapshot; absent (or null) means
   * the thread recorded no dock rows. The shell carries it as an opaque value
   * (`StoredThread::dock`), so the row shape is the frontend's own.
   */
  dock?: StoredDock | null;
}

/**
 * One forwarded message inside a collection (`collection_store::CollectionEntry`).
 * `message` is the content snapshot (same shape as [`StoredMessage`], unknown
 * fields preserved); the provenance fields are captured at forward time and
 * have no counterpart on a chat message.
 */
export interface CollectionEntry {
  /** Stable entry id inside the collection. */
  id: string;
  /** When the message was forwarded into the collection (epoch ms). */
  forwardedAt: number;
  /** Origin thread id the message was forwarded from. */
  sourceThreadId: string;
  /** Origin thread title at forward time, kept for display. */
  sourceThreadTitle: string;
  /** `user` | `agent`. */
  provenance: string;
  /**
   * `'file'` when the entry snapshots a single attachment instead of a whole
   * message (the attachment forward). Optional/additive: entries written
   * before the field exist without it, and the thread store round-trips it
   * verbatim in `extra`.
   */
  forwardKind?: string | null;
  /** The content snapshot. */
  message: StoredMessage;
}

/** Full collection snapshot (`collection_store::StoredCollection`). */
export interface StoredCollection {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: CollectionEntry[];
  /** Optional folder-group name; absent (or null) means ungrouped. */
  group?: string | null;
}

/** Sidebar projection of one collection (`collection_store::CollectionMeta`). */
export interface CollectionMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  entryCount: number;
  /** Optional folder-group name; absent (or null) means ungrouped. */
  group?: string | null;
}
