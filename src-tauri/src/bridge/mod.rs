//! The event bridge (design-doc section 3): the ONLY layer between the
//! frontend and the backend process. The frontend consumes `backend://*`
//! Tauri events and invokes commands; the child process, its pipes, the
//! installer and the dotenv file live entirely behind this module.
//!
//! Architecture (mirrors chibi-tui's `live.rs` glue, reshaped for the
//! desktop):
//!
//! * one actor task owns the connection state: a `RequestPipeline` (live
//!   mode) or a `MockBackend` session (mock mode, `--mock` dev flag,
//!   section 3.5), the `request_id → thread UUID` annotation table and the
//!   reverse wire-id map, filled at submit time so every forwarded event
//!   carries the frontend thread id;
//! * session-scoped pumps subscribe to the pipeline broadcasts BEFORE any
//!   request can be sent (the subscribe-before-send rule of the TUI glue,
//!   made structural), translating each update into its `backend://*`
//!   event;
//! * a per-request glue task awaits the terminal outcome and forwards
//!   exactly one `backend://result` / `backend://error` event;
//! * a stall ticker (section 9.1) watches in-flight requests: N seconds
//!   without a status/delta/agent_event frame emit a
//!   `backend://connection` stalled advisory (warning only — silence is
//!   legal during long tool runs, the user's choices stay cancel or wait);
//! * the link-lost signal (section 9.4): the pipeline's death broadcast
//!   flips the connection state machine to `disconnected` and clears the
//!   session (in-flight requests resolve as lost through the same
//!   broken-pipe path that fails their oneshots), then a bounded auto-retry
//!   (section 9.3) reconnects with exponential backoff, reporting every
//!   attempt as a `backend://connection` event whose string `detail` carries
//!   the attempt number and the delay;
//! * the per-request deadline (section 9.1) stays opt-in per request
//!   ([`Bridge::send_request_with_deadline`]): with no deadline a slow
//!   request is never cut off.
//!
//! Reconnects always go through a fresh `RequestPipeline::connect_with_bin_dir`
//! (section 9.3: app-level fresh connect, not the pipeline-level actor
//! respawn), which preserves the §5.2 PATH prepend and re-establishes the
//! whole session — re-handshake, refreshed advertised commands, fresh pumps
//! subscribed to the new pipeline's broadcasts — on every connect, the fix
//! over the TUI's reconnect path.

use std::sync::{Arc, RwLock};
use std::time::Duration;

use tokio::sync::{mpsc, oneshot};

mod actor;
mod answers;
mod events;
mod pumps;
mod state;
mod terminal;
mod util;
mod wire;

pub use events::{EventSink, RecordingSink, TauriEventSink, wire_thread_id};
pub use state::{BridgeConfig, BridgeMode, ConnectionState, PublicState};
pub(crate) use util::no_nulls;
pub use wire::{
    AttachmentWire, CursorWire, DefaultModelWire, EditorContext, ModelWire, ModelsCatalog,
    ReadyInfo, RequestAttachmentSpec, SelectionWire, SendRequestSpec,
};

use actor::{Actor, run_actor};
use state::Tables;

#[cfg(test)]
pub(crate) use answers::{await_models_answer, mock_models_catalog, models_payload};
#[cfg(test)]
pub(crate) use pumps::{
    agent_pump, attachment_pump, show_file_pump, status_pump, thread_renamed_pump, tool_pump,
};
#[cfg(test)]
pub(crate) use state::end_request;
#[cfg(test)]
pub(crate) use terminal::link_lost_applies;
#[cfg(test)]
pub(crate) use util::{auto_retry_delay, error_code_str};

// ---------------------------------------------------------------------------
// Event names and connection states (design-doc sections 3.2/3.4)
// ---------------------------------------------------------------------------

/// Handshake result: advertised slash commands + server identity.
pub const EVENT_READY: &str = "backend://ready";
/// Coarse request lifecycle (`queued` / `running`), thread-annotated.
pub const EVENT_STATUS: &str = "backend://status";
/// Live streaming text chunk (non-terminal).
pub const EVENT_DELTA: &str = "backend://delta";
/// Terminal success: the authoritative answer for one request.
pub const EVENT_RESULT: &str = "backend://result";
/// Terminal failure for one request (incl. `code: "cancelled"`).
pub const EVENT_ERROR: &str = "backend://error";
/// Backend-level global error (`request_id: null` frames, section 9.4).
pub const EVENT_BACKEND_ERROR: &str = "backend://backend_error";
/// Out-of-band background continuation answer.
pub const EVENT_MESSAGE: &str = "backend://message";
/// Mid-turn subagent progress.
pub const EVENT_AGENT_EVENT: &str = "backend://agent_event";
/// Foreground tool-call lifecycle (start/end), thread-annotated.
pub const EVENT_TOOL_EVENT: &str = "backend://tool_event";
/// Effective working directory update for a thread.
pub const EVENT_CWD_UPDATE: &str = "backend://cwd_update";
/// Agent-initiated thread rename (`thread_renamed` frame, section 8.4).
pub const EVENT_THREAD_RENAMED: &str = "backend://thread_renamed";
/// The `show_file` tool asked the client to display an existing file
/// (`show_file` frame, opt-in via the `file_viewer` capability).
pub const EVENT_SHOW_FILE: &str = "backend://show_file";
/// Structured model catalog (answer to a `models` request).
pub const EVENT_MODELS: &str = "backend://models";
/// Live-push media attachment (interactive `request_id` or background
/// `request_id: null` shape, routed per thread).
pub const EVENT_ATTACHMENT: &str = "backend://attachment";
/// Connection state machine + stalled advisory.
pub const EVENT_CONNECTION: &str = "backend://connection";

/// Connection states carried by [`EVENT_CONNECTION`] (section 3.4), plus the
/// bridge-side `stalled` advisory (section 9.1: silence while a request
/// runs is legal, so the event only warns — no auto-cancel).
pub mod connection {
    pub const CONNECTING: &str = "connecting";
    pub const CONNECTED: &str = "connected";
    pub const DISCONNECTED: &str = "disconnected";
    pub const RECONNECTING: &str = "reconnecting";
    /// Advisory only: the request looks stalled, the user keeps cancel/wait.
    pub const STALLED: &str = "stalled";
}

// ---------------------------------------------------------------------------
// Bridge handle
// ---------------------------------------------------------------------------

/// Cloneable handle to the bridge actor.
#[derive(Clone)]
pub struct Bridge {
    cmd_tx: mpsc::Sender<BridgeCommand>,
    state: Arc<RwLock<PublicState>>,
}

/// Async command surface forwarded to the actor (plus the internal
/// link-lost notice from the live disconnect pump).
enum BridgeCommand {
    Send {
        /// Boxed: `SendRequestSpec` grew an attachments list and the command
        /// enum must not balloon the small control variants with it.
        spec: Box<SendRequestSpec>,
        /// Opt-in per-request hard deadline (section 9.1); `None` = no deadline.
        deadline: Option<Duration>,
        reply: oneshot::Sender<Result<String, String>>,
    },
    Cancel {
        request_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    GetCwd {
        thread_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    ListModels {
        thread_id: Option<String>,
        reply: oneshot::Sender<Result<ModelsCatalog, String>>,
    },
    GetAttachments {
        thread_id: String,
        reply: oneshot::Sender<Result<Vec<AttachmentWire>, String>>,
    },
    Shutdown {
        reply: oneshot::Sender<Result<(), String>>,
    },
    Reconnect {
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// Internal: the live reader died (sent by the disconnect pump). `session`
    /// names the session whose pump saw the death, so a notice that was
    /// already in flight while the bridge re-established a newer session
    /// cannot tear that newer session down.
    LinkLost { reason: String, session: u64 },
    /// Internal: one scheduled auto-retry tick (section 9.3). `generation`
    /// makes a stale timer harmless: teardown and manual actions bump the
    /// actor's generation, so a tick from a connection that is already gone
    /// is ignored instead of resurrecting a backend behind the user's back.
    AutoRetry { attempt: u32, generation: u64 },
}

impl Bridge {
    /// Launch the bridge actor. Must be called inside a tokio runtime (the
    /// Tauri async runtime in production, `#[tokio::test]` in tests). The
    /// first connect runs in the actor; its outcome surfaces as
    /// `backend://connection` + `backend://ready` events.
    pub fn launch(config: BridgeConfig, sink: Arc<dyn EventSink>) -> Self {
        let (cmd_tx, cmd_rx) = mpsc::channel(64);
        let state = Arc::new(RwLock::new(PublicState {
            connection: ConnectionState {
                state: connection::CONNECTING.to_owned(),
                detail: None,
                mock: config.mode == BridgeMode::Mock,
            },
            ready: None,
        }));
        let tables = Arc::new(Tables::new(Arc::clone(&state)));
        tokio::spawn(run_actor(Actor {
            mode: config.mode,
            stall_timeout: config.stall_timeout,
            workspace_root: config.workspace_root,
            extra_args: config.extra_args,
            max_auto_retries: config.max_auto_retries,
            retry_backoff: config.retry_backoff,
            auto_retry_attempt: 0,
            generation: 0,
            session_seq: 0,
            retry_timer: None,
            sink,
            public: Arc::clone(&state),
            tables,
            live: None,
            mock: None,
            self_tx: cmd_tx.clone(),
            cmd_rx,
        }));
        Self { cmd_tx, state }
    }

    /// Submit a prompt; returns the minted request UUID immediately. The
    /// outcome arrives as `backend://result` / `backend://error` events.
    /// No deadline (section 9.1 default): a slow request is never cut off.
    pub async fn send_request(&self, spec: SendRequestSpec) -> Result<String, String> {
        self.send_request_with_deadline(spec, None).await
    }

    /// [`Bridge::send_request`] with an opt-in per-request hard deadline
    /// (section 9.1). `None` is the default and identical to
    /// [`Bridge::send_request`]; `Some(limit)` bounds the wait for the
    /// terminal frame, and an expired deadline arrives as a
    /// `backend://error` with code `deadline_exceeded` while the request is
    /// best-effort cancelled. The connection itself stays up: a deadline is
    /// not a transport failure.
    pub async fn send_request_with_deadline(
        &self,
        spec: SendRequestSpec,
        deadline: Option<Duration>,
    ) -> Result<String, String> {
        self.roundtrip(|reply| BridgeCommand::Send {
            spec: Box::new(spec),
            deadline,
            reply,
        })
        .await
    }

    /// Cancel one in-flight request by id (unknown ids fail fast).
    pub async fn cancel_request(&self, request_id: &str) -> Result<(), String> {
        let request_id = request_id.to_owned();
        self.roundtrip(|reply| BridgeCommand::Cancel { request_id, reply })
            .await
    }

    /// Ask the backend to re-emit the effective cwd for a thread; the answer
    /// arrives as a `backend://cwd_update` event, never as the return value.
    pub async fn get_cwd(&self, thread_id: &str) -> Result<(), String> {
        let thread_id = thread_id.to_owned();
        self.roundtrip(|reply| BridgeCommand::GetCwd { thread_id, reply })
            .await
    }

    /// Structured model catalog of the current session (the model selector's
    /// data source), also emitted as a `backend://models` event.
    ///
    /// Capability-gated: a session whose `ready` frame did not advertise
    /// `capabilities.models` fails here instead of putting a `models` frame on
    /// the wire, because the backend answers unknown message types with an
    /// error and the bridge would only surface that noise. `thread_id` is the
    /// frontend thread whose `active` flag the answer describes (`None` asks
    /// for the backend's default thread).
    pub async fn list_models(&self, thread_id: Option<&str>) -> Result<ModelsCatalog, String> {
        let thread_id = thread_id.map(str::to_owned);
        self.roundtrip(|reply| BridgeCommand::ListModels { thread_id, reply })
            .await
    }

    /// Persisted attachment history of one thread (the media feature's
    /// single recovery path): the `get_attachments` answer, correlated by
    /// the minted request id, returned directly to the caller.
    ///
    /// Capability-gated like [`Bridge::list_models`]: a session whose ready
    /// frame did not advertise `capabilities.media` fails here instead of
    /// putting a `get_attachments` frame on the wire. This is the call the
    /// frontend makes on `thread_load` and after every reconnect; live
    /// `backend://attachment` pushes are best-effort only, and
    /// background/scheduled media has no terminal frame to drain at all.
    pub async fn get_attachments(&self, thread_id: &str) -> Result<Vec<AttachmentWire>, String> {
        let thread_id = thread_id.to_owned();
        self.roundtrip(|reply| BridgeCommand::GetAttachments { thread_id, reply })
            .await
    }

    /// Graceful shutdown of the backend (5 s budget inside the pipeline,
    /// SIGKILL on overrun; `kill_on_drop` is the last-resort backstop).
    pub async fn shutdown_backend(&self) -> Result<(), String> {
        self.roundtrip(|reply| BridgeCommand::Shutdown { reply })
            .await
    }

    /// App-level fresh connect (section 9.3): graceful teardown of the old
    /// handle, fresh `connect_with_bin_dir` spawn (§5.2 PATH prepend
    /// preserved), re-handshake, re-established session pumps.
    pub async fn reconnect(&self) -> Result<(), String> {
        self.roundtrip(|reply| BridgeCommand::Reconnect { reply })
            .await
    }

    /// Current connection state (synchronous; mirrors the last
    /// `backend://connection` event so a late-loading frontend can paint).
    pub fn connection_state(&self) -> ConnectionState {
        self.state.read().unwrap().connection.clone()
    }

    /// Handshake info of the live connection (`None` when not connected).
    pub fn ready_info(&self) -> Option<ReadyInfo> {
        self.state.read().unwrap().ready.clone()
    }

    /// Whether the bridge drives the mock backend (`--mock` dev flag).
    pub fn is_mock(&self) -> bool {
        self.state.read().unwrap().connection.mock
    }

    async fn roundtrip<T>(
        &self,
        build: impl FnOnce(oneshot::Sender<Result<T, String>>) -> BridgeCommand,
    ) -> Result<T, String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.cmd_tx
            .send(build(reply_tx))
            .await
            .map_err(|_| "bridge actor stopped".to_owned())?;
        reply_rx
            .await
            .map_err(|_| "bridge actor stopped".to_owned())?
    }
}

#[cfg(test)]
mod tests;
