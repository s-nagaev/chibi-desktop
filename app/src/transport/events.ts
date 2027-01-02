/**
 * Backend event names and the payload shapes the bridge emits
 * (`backend://*`, plus the two command-side progress events).
 */
import type { InstallPlan } from './commandTypes';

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
 * `toolCallId` is the stable per-call id the backend mints on the start frame
 * and echoes on the matching end frame, so start and end pair by id. `subagentId`
 * is the subagent instance id for calls issued inside a subagent (matching the
 * `agent_event` `id`); absent for parent-level calls and from an older bridge.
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
  /** Stable id shared by the start and end frames of one tool call. */
  toolCallId?: string;
  /** Subagent instance id for a subagent-internal call; absent otherwise. */
  subagentId?: string | null;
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

export type InstallModeId = 'install' | 'upgrade' | 'reinstall';

export type InstallProgressEvent = {
  phase: 'probe';
  plan: InstallPlan;
} | {
  phase: 'starting';
  rung: string;
  label: string;
  /** The requested action (absent in events from older backends). */
  mode?: InstallModeId;
} | {
  phase: 'running';
  rung: string;
  tail: string[];
  mode?: InstallModeId;
} | {
  phase: 'finished';
  rung: string;
  status: 'installed' | 'failed' | 'cancelled';
  tail: string[];
  mode?: InstallModeId;
  /**
   * Outcome extras, nested under `detail` on the wire (install.rs `finished`
   * emitter, stripped when null by `no_nulls`): `{binary, binDir, restarted}`
   * when installed, `{reason, code}` when failed, absent when cancelled.
   */
  detail?: {
    binary?: string;
    binDir?: string;
    /** Whether the desktop restarted the backend after the install. */
    restarted?: boolean;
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
