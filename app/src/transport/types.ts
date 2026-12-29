/**
 * The transport contract (design-doc §4.2) and the wire types it carries.
 *
 * Every type below mirrors a Rust shape from `src-tauri/src/bridge.rs`,
 * `commands.rs`, `app_settings.rs`, `install.rs` and `thread_store.rs`
 * (serde `rename_all = "camelCase"`, `no_nulls` where noted). The frontend
 * never calls Tauri APIs directly: everything goes through `ChibiTransport`.
 */

// ---------------------------------------------------------------------------
// Events (`backend://*`, emitted by the bridge)
// ---------------------------------------------------------------------------

export const EVENT_CONNECTION = 'backend://connection';
export const EVENT_READY = 'backend://ready';
export const EVENT_STATUS = 'backend://status';
export const EVENT_DELTA = 'backend://delta';
export const EVENT_RESULT = 'backend://result';
export const EVENT_ERROR = 'backend://error';
export const EVENT_BACKEND_ERROR = 'backend://backend_error';
export const EVENT_MESSAGE = 'backend://message';
export const EVENT_AGENT_EVENT = 'backend://agent_event';
export const EVENT_TOOL_EVENT = 'backend://tool_event';
export const EVENT_CWD_UPDATE = 'backend://cwd_update';
export const EVENT_THREAD_RENAMED = 'backend://thread_renamed';
export const EVENT_SHOW_FILE = 'backend://show_file';
export const EVENT_MODELS = 'backend://models';
export const EVENT_ATTACHMENT = 'backend://attachment';
export const EVENT_INSTALL_PROGRESS = 'backend://install_progress';
/** Staging-copy progress (`commands.rs` `stage_upload`, NOT a backend frame). */
export const EVENT_UPLOAD_PROGRESS = 'upload://progress';
/** STT model download progress (`commands.rs` `voice_download_model`). */
export const EVENT_STT_MODEL_DOWNLOAD = 'voice://stt-model-download';

export type BackendEventName =
  | typeof EVENT_CONNECTION
  | typeof EVENT_READY
  | typeof EVENT_STATUS
  | typeof EVENT_DELTA
  | typeof EVENT_RESULT
  | typeof EVENT_ERROR
  | typeof EVENT_BACKEND_ERROR
  | typeof EVENT_MESSAGE
  | typeof EVENT_AGENT_EVENT
  | typeof EVENT_TOOL_EVENT
  | typeof EVENT_CWD_UPDATE
  | typeof EVENT_THREAD_RENAMED
  | typeof EVENT_SHOW_FILE
  | typeof EVENT_MODELS
  | typeof EVENT_ATTACHMENT
  | typeof EVENT_INSTALL_PROGRESS
  | typeof EVENT_UPLOAD_PROGRESS
  | typeof EVENT_STT_MODEL_DOWNLOAD;

/** `backend://connection` payload (`ConnectionState` + the stalled advisory extras). */
export interface ConnectionEvent {
  /** connecting | connected | disconnected | reconnecting | stalled */
  state: string;
  detail?: string;
  /**
   * Mock mode flag. The live `backend://connection` event omits it (the
   * bridge's `set_connection` emits only state+detail); the synchronous
   * `get_connection_state` query always carries it.
   */
  mock?: boolean;
  /** Present only on the stalled advisory (`bridge.rs` stall_ticker). */
  requestId?: string;
  threadId?: string;
  idleSeconds?: number;
}

/** `backend://ready` payload and the `get_ready_info` return value. */
export interface ReadyInfo {
  serverVersion?: string;
  protocolVersion: number;
  commands: string[];
  /**
   * The backend advertises the model catalog (`capabilities.models`). Always
   * present, `false` when unadvertised: the UI must not call `list_models`
   * when it is false.
   */
  models: boolean;
  /**
   * Subagent event stream. The ready frame itself carries no server-side
   * `subagents` flag; the opt-in runs the other way (the bridge declares
   * `subagents: true` in its initialize frame and the backend then delivers
   * `agent_event` frames). Optional on the wire for an older bridge that
   * does not know the field; absent means off, keeping the subagent panel
   * fully inert.
   */
  subagents?: boolean;
  /**
   * Foreground tool-call stream (`backend://tool_event`). Mirror of
   * `subagents` for the `tool_events` opt-in: the bridge declares
   * `tool_events: true` in its initialize frame and the backend then
   * delivers `tool_event` start/end frames. Optional on the wire for an
   * older bridge; absent means off, keeping the tool-call UI fully inert.
   */
  toolEvents?: boolean;
  /**
   * Media feature pair (`backend://attachment` live pushes and the
   * `get_attachments` history command). Unlike `subagents`/`toolEvents` this
   * is a server-side advertisement: the backend's ready frame carries
   * `capabilities.media` and an older backend omits it (absent means off),
   * so the UI must gate the upload affordance on it instead of sending
   * `get_attachments` frames the backend would reject.
   */
  media?: boolean;
}

export type StatusEvent = { requestId: string; threadId: string; state: 'queued' | 'running' };
export type DeltaEvent = { requestId: string; threadId: string; text: string };

export interface UsageWire {
  inputTokens: number;
  outputTokens: number;
  contextWindow?: number;
}

export interface ResultEvent {
  requestId: string;
  threadId: string;
  content: string;
  model?: string;
  provider?: string;
  usage?: UsageWire;
  thoughts?: string;
}

/** Per-request terminal failure (`backend://error`). */
export interface RequestErrorEvent {
  requestId: string;
  threadId: string;
  code: string;
  message: string;
}

/** Global backend failure fan-out (`backend://backend_error`, §9.4 banner surface). */
export interface BackendErrorEvent {
  code: string;
  message: string;
}

/** Background continuation answer (`backend://message`, thread-scoped). */
export interface BackgroundMessageEvent {
  threadId?: string;
  content: string;
  model?: string;
  provider?: string;
  thoughts?: string;
}

/**
 * Mid-turn subagent lifecycle frame (`backend://agent_event`), gated on the
 * bridge's `subagents` opt-in. `event` is `started`/`finished`; `active` is
 * the backend's snapshot of running subagents for the request (a count, not
 * a flag) and `total` the spawned count. `name` is the subagent label; the
 * backend's force-emitted zero-active `finished` (its authoritative retire
 * signal for a turn's background activity) omits it.
 */
export interface AgentEventEvent {
  requestId: string;
  threadId: string;
  event: 'started' | 'finished';
  active: number;
  total?: number;
  name?: string;
  /**
   * Unique per-instance subagent id. Optional: an older backend omits it.
   * When present it is the only way to tell two same-named concurrent
   * subagents apart.
   */
  id?: string;
}

/**
 * Foreground tool-call lifecycle frame (`backend://tool_event`), gated on the
 * bridge's `toolEvents` opt-in. `phase` is `start` (with `name` and the
 * model-supplied `args`) or `end` (with `name`, a boolean `ok`, and an
 * optional `resultPreview`). The backend bounds `args`/`resultPreview` at
 * 2000 characters (`args` may arrive as the explicit `{"_truncated": true}`
 * marker); the bridge forwards them verbatim and strips absent optionals.
 * `subagentName` labels a delegation call's subagent row for the subagents
 * panel (null/absent when the model supplied no name or the backend predates
 * the field, in which case the panel falls back to the model label).
 */
export interface ToolEventEvent {
  requestId: string;
  threadId: string;
  phase: 'start' | 'end';
  name: string;
  /** Present on `start` only. */
  args?: unknown;
  /** Present on `end` only. */
  ok?: boolean;
  /** Present on `end` only, and only when there is a preview to show. */
  resultPreview?: string;
  /** The delegation call's human-readable subagent label, when known. */
  subagentName?: string | null;
}

export interface CwdUpdateEvent {
  threadId?: string;
  cwd: string;
}

/**
 * Agent-initiated rename of the current thread (`backend://thread_renamed`).
 * The bridge resolves the wire thread id to the local uuid at emission;
 * unknown ids never reach the frontend, so `threadId` is always the thread
 * the backend's `rename_thread` tool renamed.
 */
export interface ThreadRenamedEvent {
  threadId: string;
  name: string;
}

/**
 * The `show_file` tool asked the client to display an existing file
 * (`backend://show_file`, opt-in via the `file_viewer` capability). The bridge
 * has already resolved the wire thread id to the local uuid and drops unknown
 * ones; `path` is the canonical path the backend wants shown and still has to
 * be approved (`approve_view_file`) before the pane reads it. `requestId` is
 * present only when the tool ran inside a request context.
 */
export interface ShowFileEvent {
  threadId: string;
  path: string;
  requestId?: string;
}

/** One media attachment (`AttachmentWire` in bridge.rs). */
export interface AttachmentWire {
  /** Owning request id; absent for scheduled/background turns. */
  requestId?: string;
  /** Local thread uuid the media belongs to (annotated by the bridge). */
  threadId?: string | null;
  /** Backend message id the metadata is persisted on (history entries only);
   * the backend emits an integer (`Message.id`). */
  messageId?: number | null;
  /** Role of the owning message (history entries only). */
  role?: string | null;
  /** Presentation kind: image, video, audio or file. */
  kind: 'image' | 'video' | 'audio' | 'file';
  mimeType: string;
  filename: string;
  size: number;
  /** `file` (backend storage path) or `url`. */
  source: 'file' | 'url';
  /** Path-or-url the bytes load from. */
  payload: string;
  caption?: string | null;
}

/**
 * Live-push media attachment (`backend://attachment`), gated on the backend's
 * `media` capability. Request-scoped for interactive turns (`requestId`
 * present, routed like a tool event); plain thread-scoped updates for
 * scheduled/background turns (`requestId` absent, correlated by `threadId`).
 */
export type AttachmentEvent = AttachmentWire;

/** One entry of the model catalog (`ModelWire` in bridge.rs). */
export interface ModelEntry {
  /** The model id a `send_request` selects. */
  name: string;
  provider: string;
  /** Human-readable name for the selector label. */
  displayName: string;
  /** The model the requested thread currently uses. */
  active: boolean;
  imageGeneration: boolean;
}

/** Account-level default chat selection. */
export interface DefaultModel {
  provider: string;
  model: string;
}

/**
 * The model catalog: the `list_models` return value and the
 * `backend://models` payload. `default` is absent/null when no chat provider
 * is configured (the event omits it, the command answers `null`).
 */
export interface ModelsCatalog {
  models: ModelEntry[];
  default?: DefaultModel | null;
}

export type InstallProgressEvent = {
  phase: 'probe';
  plan: InstallPlan;
} | {
  phase: 'starting';
  rung: string;
  label: string;
} | {
  phase: 'running';
  rung: string;
  tail: string[];
} | {
  phase: 'finished';
  rung: string;
  status: 'installed' | 'failed' | 'cancelled';
  tail: string[];
  /**
   * Outcome extras, nested under `detail` on the wire (install.rs `finished`
   * emitter, stripped when null by `no_nulls`): `{binary, binDir}` when
   * installed, `{reason, code}` when failed, absent when cancelled.
   */
  detail?: {
    binary?: string;
    binDir?: string;
    reason?: string;
    code?: string;
  };
};

/**
 * One step of a staging copy (`upload://progress`, emitted by the
 * `stage_upload` command while it streams the file into the uploads dir).
 * `sourcePath` is the user's picked path (the composer chip's key), `copied`
 * the running byte count and `total` the source size. Events ride the same
 * global Tauri event bus as the `backend://*` frames; an upload without
 * progress events yet simply shows its indeterminate copying state.
 */
export interface UploadProgressEvent {
  sourcePath: string;
  copied: number;
  total: number;
}

// ---------------------------------------------------------------------------
// Commands (the command surface registered in `src-tauri/src/lib.rs`)
// ---------------------------------------------------------------------------

/** App-level settings (`AppSettings`, app_settings.rs). */
export interface AppSettings {
  theme: string;
  fontSize: number;
  fontFamily: string;
  backendBin?: string | null;
  /** Read-aloud on/off. The Rust store's serde defaults + normalize
   * guarantee every key of the document on load, so the mirror is strict. */
  ttsEnabled: boolean;
  /** Speech rate, clamped to [0.5, 2.0] on save. */
  ttsRate: number;
  /** System voice name; '' means the system default voice. */
  ttsVoice: string;
  /** Local dictation language hint; one of [`STT_LANGUAGES`] (`auto` or a
   * two-letter code the whisper task pins). */
  sttLanguage: string;
  /** On-device dictation model; one of [`STT_MODELS`]. */
  sttModel: string;
  window: WindowPrefs;
}

export interface WindowPrefs {
  width: number;
  height: number;
  maximized: boolean;
}

/** The sixteen themes of the app store (`THEMES` in app_settings.rs). */
export const THEMES = [
  'claude',
  'light',
  'tokyo-night',
  'github-dark',
  'dracula',
  'monokai',
  'catppuccin-mocha',
  'catppuccin-latte',
  'rose-pine',
  'rose-pine-dawn',
  'kanagawa',
  'nord',
  'gruvbox',
  'everforest',
  'vesper',
  'solarized-light',
] as const;
export type ThemeId = (typeof THEMES)[number];
export const DEFAULT_THEME: ThemeId = 'claude';

/** Dictation languages offered by the settings pickers (a subset of what
 * `voice_transcribe::whisper_language` accepts: `auto` plus two-letter codes). */
export const STT_LANGUAGES = ['auto', 'en', 'ru'] as const;
export type SttLanguage = (typeof STT_LANGUAGES)[number];

/** On-device dictation models (exactly the ids `voice_transcribe::parse_model`
 * accepts). */
export const STT_MODELS = ['tiny', 'base', 'small'] as const;
export type SttModel = (typeof STT_MODELS)[number];

/** Effective backend binary resolution (`get_backend_info`). */
export interface BackendInfo {
  envOverride?: string | null;
  persistedPath?: string | null;
  resolvedProgram?: string | null;
  mock: boolean;
  protocolVersion?: number | null;
  serverVersion?: string | null;
}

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


/** One key of the backend dotenv file (`KeyValueWire`). */
export interface KeyValueWire {
  /** active | commented | absent */
  state: string;
  value?: string | null;
  known: boolean;
}

export interface FileMetaWire {
  mtimeMs: number;
  len: number;
}

/** Whole-file view of the backend settings file (`backend_settings_read`). */
export interface SettingsSnapshot {
  path: string;
  existed: boolean;
  meta?: FileMetaWire | null;
  values: [string, KeyValueWire][];
  unknownKeys: string[];
  missingKeys: string[];
  appliedDefaults: string[];
}

export interface SettingsEdit {
  key: string;
  /** `undefined`/null comments the key out. */
  value?: string | null;
}

export interface SettingsSaveRequest {
  edits: SettingsEdit[];
  force?: boolean;
}

export interface ConflictReport {
  changed: boolean;
  meta?: FileMetaWire | null;
}

export interface PythonWire {
  program: string;
  version: string;
}

export interface RungWire {
  id: string;
  label: string;
  applicable: boolean;
}

export interface InstallPlan {
  python?: PythonWire | null;
  pipxOk: boolean;
  externallyManaged: boolean;
  rungs: RungWire[];
  recommended?: string | null;
}

export interface SendRequestArgs {
  prompt: string;
  threadId: string;
  /** Model id to run the turn on; omitted/null keeps the backend default. */
  model?: string | null;
  workspaceRoot?: string | null;
  editorContext?: EditorContext | null;
  /**
   * User uploads registered for this turn (media capability). Each path is a
   * file the composer already copied into the backend uploads directory
   * (`stage_upload`); the backend validates every path on receipt and
   * renames it to its own uuid. Omitted when the turn carries no uploads.
   */
  attachments?: RequestAttachmentSpec[] | null;
}

/**
 * One registered upload of a request (`RequestAttachment` on the wire, the
 * frontend's camelCase mirror). `describeCopy` marks a downscaled ≤10 MB jpeg
 * the composer rendered for an oversized image: the backend's vision path
 * describes the copy while the original keeps preview/lightbox.
 */
export interface RequestAttachmentSpec {
  path: string;
  filename?: string | null;
  mimeType?: string | null;
  size?: number | null;
  describeCopy?: boolean | null;
}

export interface EditorContext {
  activeFile?: string | null;
  languageId?: string | null;
  cursorPosition?: { line: number; character: number } | null;
  selection?: { startLine: number; endLine: number; text: string } | null;
}

export interface SendRequestAck {
  requestId: string;
}

/** Answer of `stage_upload` / `save_describe_copy` (commands.rs `StagedUpload`). */
export interface StagedUpload {
  /** Absolute path of the staged file inside the backend uploads dir. */
  path: string;
  /** Staged size in bytes, measured at write time. */
  size: number;
}

/**
 * `read_text_file` answer (commands.rs `ViewFileRead`, internally tagged by
 * `kind`): the capped text head of an approved file, or the placeholder for
 * a file whose first 8 KB contain a NUL byte.
 */
export type ViewFileRead =
  | {
      kind: 'text';
      content: string;
      /** True when the file is larger than the returned head. */
      truncated: boolean;
      /** Full file size in bytes. */
      size: number;
      /** Seconds since the UNIX epoch, or null when unavailable. */
      mtime: number | null;
    }
  | { kind: 'binary' };

/**
 * Answer of `fork_thread`: the minted request id plus the destination thread
 * id. The fork's outcome arrives as `backend://result` / `backend://error`
 * correlated to the request id, on the destination thread's identity.
 */
export interface ForkThreadAck {
  requestId: string;
  threadId: string;
}

/**
 * Microphone capture (STT chain): `voice_start_capture` answer. The shell is
 * recording into the named temp WAV (16 kHz mono i16) until
 * `voice_stop_capture` finalizes it.
 */
export interface CaptureStart {
  sessionId: string;
  path: string;
}

/** `voice_stop_capture` answer: the finalized WAV and what it holds. */
export interface CaptureStop {
  sessionId: string;
  path: string;
  durationSeconds: number;
  sampleCount: number;
}

/** One row of `voice_model_status`: where a model would live and whether a
 * usable copy is on disk (`size >= min_bytes` was checked shell-side). */
export interface VoiceModelStatus {
  /** Settings id: `tiny` | `base` | `small`. */
  id: string;
  /** Absolute path the model file lives at (present or not). */
  path: string;
  /** A usable copy is on disk. */
  present: boolean;
  /** Current on-disk size (0 when absent). */
  size: number;
  /** Expected download size of the current upstream file. */
  expectedBytes: number;
}

/** `voice_transcribe` answer: the dictation text plus what whisper used. */
export interface TranscribeResult {
  text: string;
  /** ISO code whisper detected (auto mode) or null when pinned/unknown. */
  languageDetected: string | null;
  /** Transcription wall time. */
  durationMs: number;
  /** Length of the transcribed audio. */
  audioSeconds: number;
  /** Model id that ran. */
  model: string;
}

/** `voice_download_model` answer: the download was accepted and runs in the
 * background; progress arrives as `voice://stt-model-download` events. */
export interface DownloadStart {
  model: string;
  expectedBytes: number;
}

/** `voice://stt-model-download` payload: state is `progress` | `done` |
 * `error`; `error` carries the message on the failure terminal. */
export interface SttModelDownloadEvent {
  model: string;
  downloadedBytes: number;
  totalBytes: number | null;
  state: string;
  error: string | null;
}

/**
 * Machine-readable command failure (`CmdError`). The frontend branches on
 * `code`; `message` is for the user. Codes: not_connected, changed_on_disk,
 * invalid_value, not_found, invalid_thread_id, io, failed.
 */
export interface CmdError {
  code: string;
  message: string;
}

/** Command surface: name → args type → resolve type (camelCase invoke args). */
export interface CommandMap {
  send_request: [SendRequestArgs, SendRequestAck];
  /**
   * Clone a source thread's backend history into a fresh thread (the
   * backend's `/new_thread_with_current_context` hidden command). The caller
   * mints the destination thread id; the outcome arrives as a terminal frame
   * on that id, correlated to the returned request id.
   */
  fork_thread: [
    { sourceThreadId: string; newThreadId: string; name?: string | null },
    ForkThreadAck,
  ];
  /**
   * Persist a user rename to the backend (the hidden `/rename_thread`
   * command). The outcome arrives as a terminal frame on the renamed
   * thread's id, correlated to the returned request id; callers
   * fire-and-forget it (the local rename already landed and stays
   * authoritative).
   */
  rename_thread: [{ threadId: string; name: string }, SendRequestAck];
  cancel_request: [{ requestId: string }, void];
  get_cwd: [{ threadId: string }, void];
  /**
   * Model catalog for one thread (the frontend thread UUID; null asks for the
   * backend default thread). Capability-gated: a backend whose ready frame
   * does not advertise `models` fails instead of answering a catalog.
   */
  list_models: [{ threadId?: string | null }, ModelsCatalog];
  /**
   * Persisted attachment history of one thread (the media feature's single
   * recovery path; called on thread_load and after every reconnect).
   * Capability-gated: a backend whose ready frame does not advertise
   * `media` fails instead of answering a history.
   */
  get_attachments: [{ threadId: string }, AttachmentWire[]];
  /**
   * Copy one stored attachment to a user-chosen destination (the save flow
   * of file/media bubbles). The source is validated against the backend
   * attachment storage; the answer names the saved path.
   */
  download_attachment: [
    { sourcePath: string; destinationPath: string },
    { savedPath: string },
  ];
  /**
   * Display/save name for one stored attachment: returns `filename` with an
   * extension sniffed from the file bytes when it has none. The source must
   * be under the backend attachment storage or an approved file-pane path;
   * names that already have an extension come back unchanged without disk
   * access.
   */
  resolve_attachment_filename: [
    { sourcePath: string; filename: string },
    string,
  ];
  /**
   * Native multi-select file picker for the composer's upload affordance.
   * Cancel answers an empty list, never an error.
   */
  pick_upload_files: [{ title?: string | null }, string[]];
  /**
   * Native save-file picker for the attachment download flow: the user picks
   * (or names) the destination and the answer is the chosen absolute path,
   * `null` on cancel. The caller then copies the bytes with
   * `download_attachment`.
   */
  pick_save_path: [
    { title?: string | null; defaultName?: string | null },
    string | null,
  ];
  /**
   * Copy one picked file into the thread's uploads directory (lazy mkdir):
   * the answer names the staged absolute path and its byte size, which the
   * composer needs for the kind caps and the request metadata.
   */
  stage_upload: [{ sourcePath: string; threadId: string }, StagedUpload];
  /**
   * Write the downscaled describe-copy the webview rendered for an oversized
   * image into the same uploads directory. The bytes travel base64-encoded
   * (the webview cannot write files itself); the answer names the copy's
   * path and size.
   */
  save_describe_copy: [
    { threadId: string; dataBase64: string; filename: string },
    StagedUpload,
  ];
  /** Delete one staged upload the composer no longer needs. */
  discard_upload: [{ path: string }, void];
  /**
   * Displayable `asset://` URI for one stored attachment, so the webview can
   * load local media from the backend storage. Paths outside the backend
   * attachment storage fail with `invalid_value`.
   */
  attachment_asset_uri: [{ path: string }, string];
  /**
   * Approve one persisted file-pane path for viewing (store restore): the
   * path must exist (`not_found` otherwise); the answer is its canonical
   * form.
   */
  approve_view_file: [{ path: string }, string];
  /**
   * Read one approved file for a file pane. The path is re-checked against
   * the view allowlist at read time (an unapproved path fails with
   * `invalid_value`); the answer is the capped text head or the binary
   * placeholder.
   */
  read_text_file: [{ path: string; maxBytes?: number | null }, ViewFileRead];
  /**
   * Native save-file picker for a file pane: opens the platform save dialog
   * pre-named with the file's base name and defaulting to the user's
   * Downloads directory. Cancel answers `null`, never an error.
   */
  pick_save_view_file_path: [{ name: string }, string | null];
  /**
   * Copy one approved file-pane file to a user-chosen destination. The
   * source is validated against the view allowlist (an unapproved path fails
   * with `invalid_value`, the same file as both source and destination too);
   * the answer names the saved path.
   */
  save_view_file: [
    { sourcePath: string; destinationPath: string },
    { savedPath: string },
  ];
  shutdown_backend: [undefined, void];
  reconnect: [undefined, void];
  get_connection_state: [undefined, ConnectionEvent];
  get_ready_info: [undefined, ReadyInfo | null];
  get_backend_info: [undefined, BackendInfo];
  get_app_settings: [undefined, AppSettings];
  set_app_settings: [{ settings: AppSettings }, AppSettings];
  backend_settings_read: [undefined, SettingsSnapshot];
  backend_settings_reload: [undefined, SettingsSnapshot];
  backend_settings_save: [{ request: SettingsSaveRequest }, SettingsSnapshot];
  backend_settings_check_conflict: [undefined, ConflictReport];
  install_probe: [undefined, InstallPlan];
  install_start: [{ rung?: string | null }, string];
  install_status: [undefined, string | null];
  install_cancel: [undefined, boolean];
  thread_list: [undefined, ThreadMeta[]];
  thread_load: [{ threadId: string }, StoredThread];
  thread_save: [{ thread: StoredThread }, ThreadMeta];
  thread_delete: [{ threadId: string }, boolean];
  /**
   * Case-insensitive search over the stored titles and message bodies. The
   * shell answers locally (no backend traffic); the query travels trimmed.
   */
  thread_search: [{ query: string }, ThreadHit[]];
  /**
   * Persisted folder group names (roadmap item 9 follow-up), canonical
   * case-insensitive alphabetical order. The list lives beside the thread
   * snapshots, so a group that holds no thread survives a restart.
   */
  group_list: [undefined, string[]];
  /**
   * Create one persisted group. A blank name fails with `invalid_value`; an
   * existing name (case-insensitive, after trimming) is not duplicated.
   */
  group_create: [{ name: string }, string[]];
  /**
   * Rename one persisted group and re-file its threads. A blank name fails
   * with `invalid_value`; a target that already exists (case-insensitive)
   * merges the two groups.
   */
  group_rename: [{ from: string; to: string }, string[]];
  /**
   * Delete one persisted group and ungroup its threads; no chat is deleted.
   */
  group_delete: [{ name: string }, string[]];
  /**
   * Sidebar list of collection snapshots (desktop-client-only forwarded-message
   * canvases), newest first. Strictly local: nothing reaches the backend.
   */
  collection_list: [undefined, CollectionMeta[]];
  /** Full snapshot of one collection (forwarded entries included). */
  collection_load: [{ collectionId: string }, StoredCollection];
  /** Persist one collection snapshot atomically; answers its sidebar row. */
  collection_save: [{ collection: StoredCollection }, CollectionMeta];
  /** Delete one collection snapshot; `false` when it was already gone. */
  collection_delete: [{ collectionId: string }, boolean];
  /**
   * Microphone capture (STT chain task 5 spike): open the default input
   * device and start recording a 16 kHz mono i16 temp WAV. The first
   * invocation triggers the macOS TCC microphone prompt (click-triggered,
   * never at startup). Denials surface as `permission_denied`, a missing
   * device as `no_microphone`.
   */
  voice_start_capture: [undefined, CaptureStart];
  /** Stop the live session, finalize the WAV, answer path + duration. */
  voice_stop_capture: [undefined, CaptureStop];
  /**
   * Transcribe a capture WAV (STT chain task 6) with the configured
   * `stt_model`/`stt_language` settings: an explicit `path`, or the most
   * recent capture when omitted. Missing model fails with `model_missing`
   * (the UI offers the download).
   */
  voice_transcribe: [{ path?: string }, TranscribeResult];
  /** Which whisper models exist on disk and where. */
  voice_model_status: [undefined, VoiceModelStatus[]];
  /**
   * Start downloading a whisper model (`model` param, else the configured
   * `stt_model`, else the default) in the background. One download at a
   * time (`download_active` otherwise); progress streams as
   * `voice://stt-model-download` events.
   */
  voice_download_model: [{ model?: string }, DownloadStart];
  app_version: [undefined, string];
  /**
   * Open one web URL (`http` or `https` only; anything else fails with
   * `invalid_value`) in the system browser. The shell hands the URL to the
   * platform opener as a single argument, so the webview never navigates.
   */
  open_external: [{ url: string }, void];
}

export type BackendCommand = keyof CommandMap;

/**
 * The one transport interface every component consumes (design-doc §4.2).
 * `on` returns an unlisten function; `invoke` maps onto the Tauri command
 * surface one-to-one.
 */
export interface ChibiTransport {
  on<K extends BackendEventName>(
    event: K,
    handler: (payload: InferEventPayload<K>) => void,
  ): () => void;
  invoke<K extends BackendCommand>(
    cmd: K,
    ...args: CommandMap[K][0] extends undefined ? [] : [CommandMap[K][0]]
  ): Promise<CommandMap[K][1]>;
}

/** Map an event name to its payload type. */
export type EventPayloadMap = {
  [EVENT_CONNECTION]: ConnectionEvent;
  [EVENT_READY]: ReadyInfo;
  [EVENT_STATUS]: StatusEvent;
  [EVENT_DELTA]: DeltaEvent;
  [EVENT_RESULT]: ResultEvent;
  [EVENT_ERROR]: RequestErrorEvent;
  [EVENT_BACKEND_ERROR]: BackendErrorEvent;
  [EVENT_MESSAGE]: BackgroundMessageEvent;
  [EVENT_AGENT_EVENT]: AgentEventEvent;
  [EVENT_TOOL_EVENT]: ToolEventEvent;
  [EVENT_CWD_UPDATE]: CwdUpdateEvent;
  [EVENT_THREAD_RENAMED]: ThreadRenamedEvent;
  [EVENT_SHOW_FILE]: ShowFileEvent;
  [EVENT_MODELS]: ModelsCatalog;
  [EVENT_ATTACHMENT]: AttachmentEvent;
  [EVENT_INSTALL_PROGRESS]: InstallProgressEvent;
  [EVENT_UPLOAD_PROGRESS]: UploadProgressEvent;
  [EVENT_STT_MODEL_DOWNLOAD]: SttModelDownloadEvent;
};

export type InferEventPayload<K extends BackendEventName> = EventPayloadMap[K];

/** Narrow a `CmdError`-shaped rejection without trusting the thrower. */
export function asCmdError(err: unknown): CmdError | null {
  if (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    'message' in err &&
    typeof (err as CmdError).code === 'string' &&
    typeof (err as CmdError).message === 'string'
  ) {
    return err as CmdError;
  }
  return null;
}
