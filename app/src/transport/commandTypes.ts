/**
 * Command-side wire types: the arguments/answers of the Tauri command
 * surface (`src-tauri/src/lib.rs` registration) and the `CommandMap` that
 * maps every command to them.
 */
import type { AttachmentWire, ConnectionEvent, ModelsCatalog, ReadyInfo } from './events';
import type { AppSettings, BackendInfo } from './settingsTypes';
import type {
  CollectionMeta,
  StoredCollection,
  StoredThread,
  ThreadHit,
  ThreadMeta,
} from './threadTypes';

// ---------------------------------------------------------------------------
// Commands (the command surface registered in `src-tauri/src/lib.rs`)
// ---------------------------------------------------------------------------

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

/** `check_backend_update` answer: the latest `chibi-bot` version on PyPI, or
 * an honest failure (a null `latest` with a human-readable `error`). */
export interface BackendUpdateWire {
  latest?: string | null;
  error?: string | null;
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
   * Tiered poster capture for a video attachment: the shell parses the video
   * dimensions from the mp4 header and answers `null` for a light file (the
   * frontend keeps its WebKit seek+capture poster path) or the captured
   * preview frame as a jpeg data URL for a true-4K file, grabbed with the
   * system ffmpeg. A heavy file whose ffmpeg is missing fails with
   * `ffmpeg_missing` (the UI answers with the placeholder and a soft hint);
   * any other failure keeps the placeholder too, so a heavy file never
   * mounts a second WebKit media session.
   */
  capture_video_poster: [{ path: string }, string | null];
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
  /**
   * Start an install attempt. `mode` selects the action over an installed
   * backend: `install` (default when omitted), `upgrade` (`pipx upgrade`) or
   * `reinstall` (`pipx install --force`); both non-default modes are pipx-rung
   * only, and `upgrade` is refused for an editable (local-checkout) venv.
   */
  install_start: [{ rung?: string | null; mode?: 'install' | 'upgrade' | 'reinstall' | null }, string];
  install_status: [undefined, string | null];
  install_cancel: [undefined, boolean];
  /**
   * Latest `chibi-bot` version published on PyPI, answered from a short-lived
   * per-process cache. A failed (or unanswered) check comes back as a null
   * `latest` with an `error` detail, never as a thrown command error.
   */
  check_backend_update: [undefined, BackendUpdateWire];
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
