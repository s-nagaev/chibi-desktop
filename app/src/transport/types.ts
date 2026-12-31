/**
 * The transport contract (design-doc §4.2) and the wire types it carries.
 *
 * Every type below mirrors a Rust shape from `src-tauri/src/bridge.rs`,
 * `commands.rs`, `app_settings.rs`, `install.rs` and `thread_store.rs`
 * (serde `rename_all = "camelCase"`, `no_nulls` where noted). The frontend
 * never calls Tauri APIs directly: everything goes through `ChibiTransport`.
 *
 * The declarations live in the sibling modules (`events`, `settingsTypes`,
 * `threadTypes`, `commandTypes`) and are re-exported here, so every importer
 * keeps this one entry point.
 */
import type { BackendCommand, CmdError, CommandMap, SttModelDownloadEvent } from './commandTypes';
import {
  EVENT_AGENT_EVENT,
  EVENT_ATTACHMENT,
  EVENT_BACKEND_ERROR,
  EVENT_CONNECTION,
  EVENT_CWD_UPDATE,
  EVENT_DELTA,
  EVENT_ERROR,
  EVENT_INSTALL_PROGRESS,
  EVENT_MESSAGE,
  EVENT_MODELS,
  EVENT_READY,
  EVENT_RESULT,
  EVENT_SHOW_FILE,
  EVENT_STATUS,
  EVENT_STT_MODEL_DOWNLOAD,
  EVENT_THREAD_RENAMED,
  EVENT_TOOL_EVENT,
  EVENT_UPLOAD_PROGRESS,
} from './events';
import type {
  AgentEventEvent,
  AttachmentEvent,
  BackendErrorEvent,
  BackgroundMessageEvent,
  BackendEventName,
  ConnectionEvent,
  CwdUpdateEvent,
  DeltaEvent,
  InstallProgressEvent,
  ModelsCatalog,
  ReadyInfo,
  RequestErrorEvent,
  ResultEvent,
  ShowFileEvent,
  StatusEvent,
  ThreadRenamedEvent,
  ToolEventEvent,
  UploadProgressEvent,
} from './events';

export * from './events';
export * from './settingsTypes';
export * from './threadTypes';
export * from './commandTypes';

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
