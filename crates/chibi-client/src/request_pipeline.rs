//! Request pipeline for the real backend client.
//!
//! Sits on top of [`crate::backend_client`] and adds what it
//! deliberately left out:
//!
//! * **Correlation** — every [`ClientMessage::Request`] gets a
//!   `request_id → sender` entry; the reader sub-task feeds parsed frames to
//!   the actor, which resolves the entry with the final
//!   [`ServerMessage::Result`].
//! * **Progress without blocking** — [`ServerMessage::Status`] frames go to a
//!   broadcast channel ([`RequestPipeline::subscribe_status`]); they are
//!   structurally unable to consume a request's final-outcome receiver.
//! * **Subagent progress without blocking** — mid-turn
//!   [`ServerMessage::AgentEvent`] frames fan out the same way
//!   ([`RequestPipeline::subscribe_agent_events`]), equally unable to end a
//!   request.
//! * **Per-request cancel** — [`RequestPipeline::cancel`] sends a targeted
//!   `cancel` frame; the backend answers `error { code: cancelled }`, which is
//!   routed to exactly that request. Never thread-wide.
//! * **Opt-in per-request hard deadline (desktop adaptation, design-doc section
//!   9.1)** — [`RequestPipeline::send_request_with_deadline`] wraps the
//!   final-outcome await in `tokio::time::timeout`; the default is NO deadline
//!   (`None`), because legitimate long tool runs make a fixed deadline
//!   dangerous. An expired deadline is reported as
//!   [`BackendError::DeadlineExceeded`] and best-effort cancels the abandoned
//!   request.
//! * **Broken-pipe handling + reconnect** — when stdout EOFs or I/O fails,
//!   all pending requests are failed with [`BackendError::Broken`], and
//!   [`RequestPipeline::reconnect`] respawns + re-handshakes a fresh backend.
//!
//! * **Global error fan-out (desktop adaptation, design-doc section 9.4)** —
//!   `error` frames with `request_id: null` used to be dropped; the desktop
//!   forwards them on a dedicated broadcast
//!   ([`RequestPipeline::subscribe_global_errors`]) so backend-level
//!   warnings surface in the UI (`backend://backend_error` in the shell).
//! * **Structured model catalog (model selector)**: [`RequestPipeline`]
//!   carries the `models` request frame (`models_result` answer) on a
//!   dedicated broadcast ([`RequestPipeline::subscribe_models`]) and resolves
//!   the awaiting caller through its own correlation table
//!   ([`RequestPipeline::request_models`] returns the answer receiver). That
//!   table is kept apart from the chat-request one: the catalog frame is not
//!   terminal for any chat request, yet an `error` frame carrying the models
//!   `request_id` MUST resolve the models wait with the backend's real error
//!   instead of leaving it to die on its deadline. The capability the ready
//!   frame advertised is queryable through
//!   [`RequestPipeline::models_capability`] so callers never put a `models`
//!   frame on the wire unconditionally (an unadvertised message type is
//!   rejected with an error frame).
//! * **Backend discovery across launch contexts**: the real spawn resolves
//!   `<program>` from `CHIBI_BACKEND_BIN`, then the persisted install path,
//!   then a bare `chibi` ([`resolve_backend_program`]). The bare name used to
//!   depend entirely on the launching environment, and a GUI-launched macOS app
//!   inherits only `/usr/bin:/bin:/usr/sbin:/sbin`, so a pipx or Homebrew
//!   `chibi` was invisible. The fallback therefore also searches the well-known
//!   install directories ([`backend_candidate_dirs`]) and spawns the first
//!   executable it finds by absolute path. Once the handshake proves that
//!   binary works, its path is persisted to [`crate::backend_store`], so later
//!   launches skip the search. Neither the search nor the persistence can
//!   override an explicit override or an already-persisted path.
//!
//! Architecture: ONE owner actor task holds the pending map (no locks, no
//! data races). The public handle only clones cheap channel endpoints:
//!
//! ```text
//! RequestPipeline (clone-able handle)
//!   ├─ cmd_tx ──────────────► Actor task (owns pending map + stdin)
//!   │                           ├─ reader sub-task: read_line → ActorEvent
//!   │                           ├─ Status    → broadcast fan-out
//!   │                           ├─ Result/Error → per-request oneshot pair
//!   │                           ├─ GlobalError (request_id: null) → fan-out
//!   │                           └─ Died      → fail all pending as Broken
//!   ├─ result rx (per request) ◄┘  (final outcome ONLY)
//!   └─ status_rx (broadcast)   ◄── statuses never touch the result path
//! ```
//!
//! Handshake-phase global errors are already handled inside
//! [`crate::backend_client`]. A repeated `ready`
//! after the handshake is likewise ignored.
//!
//! Spec: `.project/ide_integration/architecture_specification.md` §4.
//! Fixtures: `crates/chibi-protocol/tests/fixtures/ide_protocol/`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chibi_protocol::{
    AgentEventKind, Capabilities, ClientMessage, DefaultModel, ErrorCode, ModelEntry, Selection,
    ServerMessage, StatusState, ToolEventPhase,
};
use tokio::io::AsyncWriteExt;
use tokio::sync::{broadcast, mpsc, oneshot};

use crate::backend_client::{BackendError, ReapHandle, spawn_argv};
use crate::backend_install::{TargetOs, search_dirs};
use crate::diag_sink::{DiagLogSink, DiagSink, SharedDiagSink};

/// How long [`Command::Shutdown`] waits for the backend to exit gracefully
/// before escalating to kill. Same budget as the raw client.
const SHUTDOWN_BUDGET: Duration = Duration::from_secs(5);

/// Capacity of the internal actor-event queue (frames from the reader +
/// death notices). Deep enough that a chatty backend never blocks the reader.
const EVENT_CHANNEL_CAPACITY: usize = 256;

// ---------------------------------------------------------------------------
// Public data types
// ---------------------------------------------------------------------------

/// Coarse lifecycle update delivered out-of-band (never blocks or consumes
/// the per-request result channel).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StatusUpdate {
    pub request_id: StatusRequestId,
    pub state: StatusState,
}

/// Newtype over `String`: request ids stay opaque to consumers of the status
/// stream.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct StatusRequestId(pub String);

impl std::fmt::Display for StatusUpdate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.request_id.0, self.state)
    }
}

/// Mid-turn subagent progress delivered out-of-band from an `agent_event`
/// frame (mirrors [`StatusUpdate`]). Never terminal: it must never resolve
/// or consume a request's final-outcome receiver. `name` is carried for
/// wire fidelity; current consumers do not display it. `id` is the
/// backend's unique per-instance subagent id (`None` from a backend that
/// predates it), the only way two same-named concurrent subagents stay
/// distinguishable downstream.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentEventUpdate {
    pub request_id: String,
    pub event: AgentEventKind,
    pub active: u64,
    pub total: u64,
    pub name: Option<String>,
    pub id: Option<String>,
}

/// Foreground tool-call lifecycle delivered out-of-band from a `tool_event`
/// frame (opt-in via `capabilities.tool_events` at handshake). Request-
/// scoped like [`AgentEventUpdate`]: it correlates to the request whose turn
/// is running, yet is NON-terminal, so it must never resolve or consume a
/// request's final-outcome receiver. `args` (start only), `ok` (end only) and
/// `result_preview` (end only) are carried verbatim; the backend already
/// capped `args`/`result_preview` at 2000 chars (`args` may be the explicit
/// `{"_truncated": true}` marker). `subagent_name` labels a delegation tool
/// call's subagent row for the UI; absent (`None`) on frames from a backend
/// that predates the field.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolEventUpdate {
    pub request_id: String,
    pub phase: ToolEventPhase,
    pub name: String,
    pub args: Option<serde_json::Value>,
    pub ok: Option<bool>,
    pub result_preview: Option<String>,
    pub subagent_name: Option<String>,
}

/// Out-of-band continuation answer delivered from a `message` frame (opt-in
/// via `capabilities.background_messages` at handshake). Session-scoped like
/// [`AgentEventUpdate`]: it correlates to NO request — the parent request
/// that spawned the background work ended with its own result frame, so
/// routing happens by wire `thread_id` on the consumer side.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackgroundMessageUpdate {
    pub thread_id: i64,
    pub content: String,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub thoughts: Option<String>,
}

/// Effective working directory of the agent state for a thread, delivered
/// from a `cwd_update` frame (opt-in via `capabilities.cwd_updates` at
/// handshake). Thread-scoped like [`BackgroundMessageUpdate`]: it
/// correlates to NO request — it is a pure frontend-state update.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CwdUpdateUpdate {
    pub thread_id: i64,
    pub cwd: String,
}

/// Agent-initiated thread rename, delivered from a `thread_renamed` frame
/// (opt-in via `capabilities.thread_renames` at handshake). Thread-scoped
/// like [`CwdUpdateUpdate`]: it correlates to NO request — it is a pure
/// frontend-state update, keyed by the backend's wire thread id and mapped
/// to a local thread by the consumer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThreadRenamedUpdate {
    pub thread_id: i64,
    pub name: String,
}

/// A `show_file` frame: the backend's `show_file` tool asked the client to
/// display an existing file (opt-in via `capabilities.file_viewer` at
/// handshake). Thread-scoped like [`ThreadRenamedUpdate`]: it carries no
/// request lifecycle, and `request_id` is the owning request when the tool
/// ran inside one (`None` for a thread with no request context). `path` is a
/// canonical absolute path the backend already verified is an existing
/// regular file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShowFileUpdate {
    pub request_id: Option<String>,
    pub thread_id: i64,
    pub path: String,
}

/// Answer to one `models` request, delivered from a `models_result` frame.
/// Correlated by `request_id` in a table of its own (never the chat-request
/// one): the catalog frame is not terminal for any chat request, yet the
/// caller that asked MUST hear about an `error` frame carrying its id too.
/// `models` is the structured catalog the backend also renders for the bare
/// `/model` command, `default` the account-level fallback (`None` when no
/// chat provider is configured).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelsResultUpdate {
    pub request_id: String,
    pub models: Vec<ModelEntry>,
    pub default: Option<DefaultModel>,
}

/// Outcome of one `models` request delivered through its dedicated oneshot
/// ([`RequestPipeline::request_models`]): the structured catalog, or the
/// backend's own error frame (`request_failed` when the listing is down),
/// or [`BackendError::Broken`] when the pipe died mid-wait.
pub type ModelsOutcome = Result<ModelsResultUpdate, BackendError>;

/// Live-push media attachment delivered from an `attachment` frame
/// (opt-in via `capabilities.media` at handshake). The full wire body is
/// carried as-is ([`chibi_protocol::Attachment`]): for an interactive turn
/// `request_id` names the running request (routed like `tool_event`), for a
/// scheduled/background turn it is `None` and the frame correlates by
/// `thread_id` alone. NON-terminal by construction: it must never touch any
/// request's lifecycle.
pub type AttachmentUpdate = chibi_protocol::Attachment;

/// Answer to one `get_attachments` request, delivered from an
/// `attachments_result` frame. Request-scoped by correlation only: the
/// `get_attachments` request registers NO pending entry (nothing about it is
/// terminal for a chat request), so the frame can never resolve or consume a
/// request's final-outcome receiver. One entry per persisted attachment of
/// the thread, each carrying the owning `message_id` and `role`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttachmentsResultUpdate {
    pub request_id: String,
    pub thread_id: i64,
    pub attachments: Vec<chibi_protocol::Attachment>,
}

/// Live streaming text chunk delivered out-of-band from a `delta` frame
/// (opt-in via `capabilities.streaming` at handshake). Request-scoped like
/// [`AgentEventUpdate`]: it correlates to the request that is still
/// running, yet is NON-terminal — it must never resolve or consume a
/// request's final-outcome receiver. `text` is the incremental chunk, not
/// the body accumulated so far; consumers append.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeltaUpdate {
    pub request_id: String,
    pub thread_id: i64,
    pub text: String,
}

/// Backend-level global error delivered from an `error` frame with
/// `request_id: null` (design-doc section 9.4). Correlates to NO request:
/// it fans out on a dedicated broadcast
/// ([`RequestPipeline::subscribe_global_errors`]) instead of being dropped,
/// so backend-level warnings (overload, deprecation, internal failures)
/// surface in the UI. Non-terminal by construction: it must never resolve
/// any request's lifecycle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GlobalErrorUpdate {
    pub code: ErrorCode,
    pub message: String,
    /// Present only on `code = unsupported_protocol_version`; carried for
    /// wire fidelity.
    pub server_protocol_version: Option<u64>,
}

/// A fully-formed protocol request ready for
/// [`RequestPipeline::send_request`].
///
/// Construct with [`RequestArgs::new`] plus the optional builder methods.
/// Serialization happens inside the actor, so callers cannot emit multi-line
/// frames; the workspace root always comes from the pipeline's configuration.
#[derive(Clone, Debug)]
pub struct RequestArgs {
    pub(crate) request_id: String,
    pub(crate) thread_id: i64,
    pub(crate) prompt: String,
    /// Never serialized from here: the actor substitutes the pipeline's
    /// configured root (kept so a caller may inspect/override later).
    #[allow(dead_code)]
    pub(crate) workspace_root: String,
    pub(crate) active_file: Option<String>,
    /// Boxed: `Selection` carries inline file text and is rarely present,
    /// keeping `RequestArgs` cheap to clone.
    pub(crate) selection: Option<Box<Selection>>,
    pub(crate) cursor_position: Option<chibi_protocol::CursorPosition>,
    pub(crate) language_id: Option<String>,
    /// Optional per-request model override, in the id space the
    /// `models_result` listing reports (`name` within a `provider`). `None`
    /// (the default) leaves the frame exactly as it was before the field
    /// existed: it is omitted on the wire.
    pub(crate) model: Option<String>,
    /// User uploads registered for this turn (media capability). Empty (the
    /// default) leaves the frame exactly as it was before the field existed:
    /// `attachments` is omitted on the wire.
    pub(crate) attachments: Vec<chibi_protocol::RequestAttachment>,
}

impl RequestArgs {
    /// Minimal request: id, thread and prompt.
    pub fn new(request_id: impl Into<String>, thread_id: i64, prompt: impl Into<String>) -> Self {
        Self {
            request_id: request_id.into(),
            thread_id,
            prompt: prompt.into(),
            workspace_root: String::new(), // filled from config in the actor
            active_file: None,
            selection: None,
            cursor_position: None,
            language_id: None,
            model: None,
            attachments: Vec::new(),
        }
    }

    pub fn active_file(mut self, path: impl Into<String>) -> Self {
        self.active_file = Some(path.into());
        self
    }

    pub fn selection(mut self, selection: Selection) -> Self {
        self.selection = Some(Box::new(selection));
        self
    }

    pub fn cursor_position(mut self, position: chibi_protocol::CursorPosition) -> Self {
        self.cursor_position = Some(position);
        self
    }

    pub fn language_id(mut self, language: impl Into<String>) -> Self {
        self.language_id = Some(language.into());
        self
    }

    /// Pick the model that answers this request. Unset means "whatever the
    /// thread is already configured with".
    pub fn model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }

    /// Register one user upload for this turn (media capability): the file
    /// must already sit in the backend uploads directory; the backend
    /// validates the path on receipt. Repeatable; an empty list omits the
    /// wire field entirely.
    pub fn attachment(mut self, attachment: chibi_protocol::RequestAttachment) -> Self {
        self.attachments.push(attachment);
        self
    }
}

/// The final answer for one request, delivered through its dedicated channel.
pub(crate) type PipelineResult = Result<ServerMessage, BackendError>;

// ---------------------------------------------------------------------------
// Actor command/event protocol
// ---------------------------------------------------------------------------

enum Command {
    /// Serialize + send a request, register its correlation entry.
    Send {
        args: RequestArgs,
        result_tx: oneshot::Sender<PipelineResult>,
        reply: oneshot::Sender<Result<(), BackendError>>,
    },
    /// Targeted cancel of one in-flight request.
    Cancel {
        request_id: String,
        reply: oneshot::Sender<Result<(), BackendError>>,
    },
    /// Fire-and-forget `get_cwd`: ask the backend to re-emit the effective
    /// working directory for a thread (desktop shell bridge, design-doc
    /// section 3.3).
    GetCwd {
        thread_id: i64,
        reply: oneshot::Sender<Result<(), BackendError>>,
    },
    /// `models`: ask the backend for its structured model catalog. The
    /// answer (`models_result`, or an `error` frame carrying the same
    /// `request_id`) resolves the caller's own final-outcome receiver
    /// ([`RequestPipeline::request_models`]); the catalog also fans out on
    /// the models broadcast for the UI event.
    Models {
        request_id: String,
        thread_id: Option<i64>,
        result_tx: oneshot::Sender<ModelsOutcome>,
        reply: oneshot::Sender<Result<(), BackendError>>,
    },
    /// Fire-and-forget `get_attachments`: ask the backend for one thread's
    /// persisted attachment history. The answer (`attachments_result`)
    /// arrives on the attachments-result broadcast, correlated by
    /// `request_id`; never as this call's return value.
    GetAttachments {
        request_id: String,
        thread_id: i64,
        reply: oneshot::Sender<Result<(), BackendError>>,
    },
    /// Graceful shutdown of backend + actor.
    Shutdown {
        reply: oneshot::Sender<Result<(), BackendError>>,
    },
    /// Respawn + re-handshake after breakage.
    Reconnect {
        reply: oneshot::Sender<Result<(), BackendError>>,
    },
}

/// Events flowing from the reader sub-task into the actor.
enum ActorEvent {
    Frame(ServerMessage),
    /// Stdout EOF or I/O error; carries a human-readable reason.
    Died(String),
}

/// Static configuration for one pipeline lifetime (survives reconnects).
struct ActorConfig {
    workspace_root: String,
    script_path: String,
    /// Bin dirs prepended to the backend child's PATH (R1-A), surviving
    /// reconnects: a freshly installed `chibi` is usually NOT on the
    /// client's own PATH.
    extra_path_dirs: Vec<std::path::PathBuf>,
    /// Injected diagnostics seam (design-doc section 2.2): lifecycle events
    /// (pipe closed, reconnect ok/failed, unknown frame types) go through
    /// the sink instead of a hard `diag` dependency.
    diag: SharedDiagSink,
}

/// Everything mutable the actor owns. Single owner ⇒ no locks.
struct ActorState {
    stdin: Option<tokio::process::ChildStdin>,
    reaper: Option<ReapHandle>,
    /// Correlation table: request_id → sender half of the final-outcome pair.
    pending: HashMap<String, oneshot::Sender<PipelineResult>>,
    /// Correlation table for `models` requests: request_id → sender half of
    /// the catalog outcome. Kept apart from `pending` so a catalog frame can
    /// never resolve or consume a chat request's final-outcome receiver, yet
    /// an `error` frame carrying the models `request_id` still reaches the
    /// caller that asked instead of being dropped on the floor.
    models_pending: HashMap<String, oneshot::Sender<ModelsOutcome>>,
    broken_reason: Option<String>,
}

type PartsTuple = (
    Option<tokio::process::ChildStdin>,
    Option<tokio::io::BufReader<tokio::process::ChildStdout>>,
    ReapHandle,
);

impl ActorState {
    /// Serialize `message` and write it as one JSONL frame (line + `\n` +
    /// flush) to the backend's stdin. On write failure the pipe is treated as
    /// broken (all pending failed) and the I/O error surfaces to the caller.
    async fn send_frame(&mut self, message: &ClientMessage) -> Result<(), BackendError> {
        let line = serde_json::to_string(message)
            .map_err(|e| BackendError::Broken(format!("cannot serialize frame: {e}")))?;
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| BackendError::Broken("backend stdin already closed".to_owned()))?;

        if let Err(e) = stdin.write_all(line.as_bytes()).await {
            let reason = e.to_string();
            self.broken_pipe(reason);
            return Err(BackendError::Io(e));
        }
        if let Err(e) = stdin.write_all(b"\n").await {
            let reason = e.to_string();
            self.broken_pipe(reason);
            return Err(BackendError::Io(e));
        }
        if let Err(e) = stdin.flush().await {
            let reason = e.to_string();
            self.broken_pipe(reason);
            return Err(BackendError::Io(e));
        }
        Ok(())
    }

    /// Mark the pipeline broken and fail every pending request with
    /// [`BackendError::Broken`] (best-effort). The actor keeps running so
    /// [`Command::Reconnect`] / [`Command::Shutdown`] stay serviceable. A
    /// `models` wait in flight is failed the same way: it hangs otherwise
    /// until its caller-side deadline.
    fn broken_pipe(&mut self, reason: String) {
        for (_, tx) in self.pending.drain() {
            let _ = tx.send(Err(BackendError::Broken(reason.clone())));
        }
        for (_, tx) in self.models_pending.drain() {
            let _ = tx.send(Err(BackendError::Broken(reason.clone())));
        }
        self.broken_reason = Some(reason);
    }
}

// ---------------------------------------------------------------------------
// Handle
// ---------------------------------------------------------------------------

/// Cloneable handle to the running pipeline actor.
///
/// Obtain via [`RequestPipeline::connect_with_args`]; every clone talks to the
/// same backend process and shares the same correlation table.
#[derive(Clone)]
pub struct RequestPipeline {
    cmd_tx: mpsc::Sender<Command>,
    status_tx: broadcast::Sender<StatusUpdate>,
    agent_tx: broadcast::Sender<AgentEventUpdate>,
    tool_tx: broadcast::Sender<ToolEventUpdate>,
    background_tx: broadcast::Sender<BackgroundMessageUpdate>,
    cwd_tx: broadcast::Sender<CwdUpdateUpdate>,
    thread_renamed_tx: broadcast::Sender<ThreadRenamedUpdate>,
    show_file_tx: broadcast::Sender<ShowFileUpdate>,
    delta_tx: broadcast::Sender<DeltaUpdate>,
    models_tx: broadcast::Sender<ModelsResultUpdate>,
    attachment_tx: broadcast::Sender<AttachmentUpdate>,
    attachments_result_tx: broadcast::Sender<AttachmentsResultUpdate>,
    global_tx: broadcast::Sender<GlobalErrorUpdate>,
    /// Link-lost fan-out (desktop bridge, design-doc section 9.4): the
    /// reason string of the reader's `Died` event. A deliberate shutdown
    /// never fires it; a reconnect teardown fires it for the old reader.
    disconnect_tx: broadcast::Sender<String>,
    /// Version string the backend's `ready` frame advertised (`None` when
    /// the frame carried no server block). Consumed by the shell bridge for
    /// its ready UI event.
    server_version: Option<String>,
    /// The `capabilities` block the handshake `ready` frame advertised (`None`
    /// when the frame carried none). Captured once at connect, like
    /// [`RequestPipeline::commands`]: a reconnect spawns the same program, so
    /// the flags stay valid for the handle's life. The accessors below read
    /// gates out of it instead of assuming a feature exists.
    capabilities: Option<Capabilities>,
}

impl RequestPipeline {
    /// The script defaults to `chibi` (from PATH) and can be overridden
    /// with the `CHIBI_FAKE_BACKEND` env var (seam for running tests from
    /// other working directories). Diagnostics flow into the crate-global
    /// ring buffer ([`DiagLogSink`]).
    pub async fn connect(
        workspace_root: impl AsRef<Path>,
        status_channel_capacity: usize,
    ) -> Result<Self, BackendError> {
        Self::connect_with_sink(
            workspace_root,
            status_channel_capacity,
            &[],
            None,
            Arc::new(DiagLogSink),
        )
        .await
    }

    /// [`RequestPipeline::connect`] with extra argv appended after the script
    /// path (e.g. fake-backend mode flags like `--crash-after-running`).
    pub async fn connect_with_args(
        workspace_root: impl AsRef<Path>,
        status_channel_capacity: usize,
        extra_args: &[String],
    ) -> Result<Self, BackendError> {
        Self::connect_with_sink(
            workspace_root,
            status_channel_capacity,
            extra_args,
            None,
            Arc::new(DiagLogSink),
        )
        .await
    }

    /// [`RequestPipeline::connect`] with an extra bin dir prepended to the
    /// backend child's `PATH` (installer R1-A): points at the directory of
    /// a freshly installed `chibi` that the client's own `PATH` may lack.
    pub async fn connect_with_bin_dir(
        workspace_root: impl AsRef<Path>,
        status_channel_capacity: usize,
        extra_args: &[String],
        extra_bin_dir: Option<&Path>,
    ) -> Result<Self, BackendError> {
        Self::connect_with_sink(
            workspace_root,
            status_channel_capacity,
            extra_args,
            extra_bin_dir,
            Arc::new(DiagLogSink),
        )
        .await
    }

    /// The full connect surface: [`RequestPipeline::connect_with_bin_dir`]
    /// plus an injected diagnostics sink (design-doc section 2.2) so a
    /// future shell layer can route lifecycle events and backend stderr
    /// anywhere it wants without touching the transport.
    pub async fn connect_with_sink(
        workspace_root: impl AsRef<Path>,
        status_channel_capacity: usize,
        extra_args: &[String],
        extra_bin_dir: Option<&Path>,
        diag: SharedDiagSink,
    ) -> Result<Self, BackendError> {
        let workspace_root = workspace_root.as_ref().to_path_buf();
        let script_path =
            std::env::var("CHIBI_FAKE_BACKEND").unwrap_or_else(|_| "chibi".to_owned());

        // The extra bin dirs are computed before the argv is built: the search
        // for a bare `chibi` looks in them exactly like the child's own lookup.
        let mut extra_path_dirs: Vec<PathBuf> = extra_bin_dir
            .map(|d| vec![d.to_path_buf()])
            .unwrap_or_default();

        let (mut argv, discovered): (Vec<std::ffi::OsString>, Option<PathBuf>) =
            if script_path == "chibi" {
                let spawn = real_backend_spawn(&extra_path_dirs);
                (spawn.argv, spawn.discovered)
            } else {
                (
                    // Fake backend (tests): python3 tests/fake_backend.py --workspace <root>
                    vec![
                        "python3".into(),
                        script_path.clone().into(),
                        "--workspace".into(),
                        workspace_root.as_os_str().to_owned(),
                    ],
                    None,
                )
            };
        argv.extend(extra_args.iter().map(Into::into));

        // A discovered backend's directory also joins the child PATH prepend
        // (the existing extra_path_dirs mechanism), so the backend's own
        // helpers stay findable under the same minimal launch environment that
        // hid the binary itself.
        if let Some(dir) = discovered.as_deref().and_then(Path::parent) {
            let dir = dir.to_path_buf();
            if !extra_path_dirs.contains(&dir) {
                extra_path_dirs.push(dir);
            }
        }

        let mut client = spawn_argv(
            &workspace_root.display().to_string(),
            argv,
            &extra_path_dirs,
            Arc::clone(&diag),
        )
        .await?;
        let ready = client.handshake().await?;
        // Verified: the handshake answered, so the discovered binary is a
        // working backend. Record its absolute path (backend_store) so the next
        // launch resolves it without depending on the launching environment. An
        // explicit override and an already-persisted path are never searched,
        // so nothing is written for them, and nothing is written before the
        // handshake succeeds.
        if let Some(path) = discovered {
            crate::backend_store::save_backend_path(&path);
        }
        let server_version = ready.server.as_ref().map(|s| s.version.clone());
        // Feature gates captured from the same ready frame: the desktop bridge
        // reads them instead of sending `models` unconditionally.
        let capabilities = ready.capabilities.clone();

        let parts = client.into_parts();
        let (cmd_tx, cmd_rx) = mpsc::channel(64);
        let (status_tx, _) = broadcast::channel(status_channel_capacity.max(1));
        let (agent_tx, _) = broadcast::channel(status_channel_capacity.max(1));
        let (tool_tx, _) = broadcast::channel(status_channel_capacity.max(1));
        let (background_tx, _) = broadcast::channel(status_channel_capacity.max(1));
        let (cwd_tx, _) = broadcast::channel(status_channel_capacity.max(1));
        let (thread_renamed_tx, _) = broadcast::channel(status_channel_capacity.max(1));
        let (show_file_tx, _) = broadcast::channel(status_channel_capacity.max(1));
        let (delta_tx, _) = broadcast::channel(status_channel_capacity.max(1));
        let (models_tx, _) = broadcast::channel(status_channel_capacity.max(1));
        let (attachment_tx, _) = broadcast::channel(status_channel_capacity.max(1));
        let (attachments_result_tx, _) = broadcast::channel(status_channel_capacity.max(1));
        let (global_tx, _) = broadcast::channel(status_channel_capacity.max(1));
        let (disconnect_tx, _) = broadcast::channel(16);

        tokio::spawn(actor_loop(
            parts,
            cmd_rx,
            status_tx.clone(),
            agent_tx.clone(),
            tool_tx.clone(),
            background_tx.clone(),
            cwd_tx.clone(),
            thread_renamed_tx.clone(),
            show_file_tx.clone(),
            delta_tx.clone(),
            models_tx.clone(),
            attachment_tx.clone(),
            attachments_result_tx.clone(),
            global_tx.clone(),
            disconnect_tx.clone(),
            ActorConfig {
                workspace_root: workspace_root.display().to_string(),
                script_path,
                extra_path_dirs,
                diag,
            },
        ));

        Ok(Self {
            cmd_tx,
            status_tx,
            agent_tx,
            tool_tx,
            background_tx,
            cwd_tx,
            thread_renamed_tx,
            show_file_tx,
            delta_tx,
            models_tx,
            attachment_tx,
            attachments_result_tx,
            global_tx,
            disconnect_tx,
            server_version,
            capabilities,
        })
    }

    /// Slash-command set the backend advertised at handshake (empty when the
    /// `ready` frame carried no capabilities). Feature gates read this
    /// instead of assuming (protocol v1.1 rule: consume via detection).
    pub fn commands(&self) -> &[String] {
        static EMPTY: [String; 0] = [];
        self.capabilities
            .as_ref()
            .map(|caps| caps.commands.as_slice())
            .unwrap_or(&EMPTY)
    }

    /// `capabilities.models` of the handshake `ready` frame. Read this before
    /// [`RequestPipeline::request_models`]: a backend that did not advertise
    /// the capability rejects the unknown message type with an error frame, so
    /// an unconditional `models` request would only produce noise.
    pub fn models_capability(&self) -> bool {
        self.capabilities.as_ref().is_some_and(|caps| caps.models)
    }

    /// Whether the handshake `ready` frame advertised `capabilities.media`:
    /// the gate in front of every media frame (`get_attachments` requests,
    /// and the `attachment` frames the backend only emits to clients that
    /// opted in). Read this before [`RequestPipeline::request_attachments`]:
    /// a backend that did not advertise the feature answers the unknown
    /// message type with an error frame, so an unconditional request would
    /// only produce noise.
    pub fn media_capability(&self) -> bool {
        self.capabilities.as_ref().is_some_and(|caps| caps.media)
    }

    /// Submit a request; returns immediately with a one-shot receiver for the
    /// FINAL outcome (`result`, or `error` mapped onto [`BackendError`]).
    /// Status updates arrive on the broadcast status channel only — never
    /// here.
    pub async fn send_request(
        &self,
        request: RequestArgs,
    ) -> Result<oneshot::Receiver<PipelineResult>, BackendError> {
        let (result_tx, result_rx) = oneshot::channel();
        let (reply_tx, reply_rx) = oneshot::channel();
        self.cmd_tx
            .send(Command::Send {
                args: request,
                result_tx,
                reply: reply_tx,
            })
            .await
            .map_err(|_| actor_gone())?;
        reply_rx
            .await
            .map_err(|_| actor_gone())?
            .map(|()| result_rx)
    }

    /// Submit a request and await its FINAL outcome under an opt-in hard
    /// deadline (design-doc section 9.1).
    ///
    /// `deadline = None` is exactly [`RequestPipeline::send_request`] followed
    /// by an unbounded await — the default. `Some(limit)` reports
    /// [`BackendError::DeadlineExceeded`] once the deadline expires and
    /// best-effort cancels the abandoned request. Long tool runs with no
    /// streaming output are legal, so no deadline is ever applied implicitly.
    pub async fn send_request_with_deadline(
        &self,
        request: RequestArgs,
        deadline: Option<Duration>,
    ) -> PipelineResult {
        let request_id = request.request_id.clone();
        let result_rx = self.send_request(request).await?;
        await_terminal_with_deadline(Some(self), &request_id, result_rx, deadline).await
    }

    /// Cancel one in-flight request by id. Strictly per-request: unknown ids
    /// fail fast without touching the wire. The backend's
    /// `error { code: cancelled }` answer resolves only that request.
    pub async fn cancel(&self, request_id: &str) -> Result<(), BackendError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.cmd_tx
            .send(Command::Cancel {
                request_id: request_id.to_owned(),
                reply: reply_tx,
            })
            .await
            .map_err(|_| actor_gone())?;
        reply_rx.await.map_err(|_| actor_gone())?
    }

    /// Ask the backend to re-emit the effective working directory of a
    /// thread as a `cwd_update` frame (lightweight catch-up, design-doc
    /// section 3.3). Fire-and-forget at the protocol level: the answer
    /// arrives on [`RequestPipeline::subscribe_cwd_updates`], never as this
    /// call's return value. Backends without `cwd_updates` support answer a
    /// global `unknown_message` error instead.
    pub async fn get_cwd(&self, thread_id: i64) -> Result<(), BackendError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.cmd_tx
            .send(Command::GetCwd {
                thread_id,
                reply: reply_tx,
            })
            .await
            .map_err(|_| actor_gone())?;
        reply_rx.await.map_err(|_| actor_gone())?
    }

    /// Ask the backend for its structured model catalog (the `models` frame
    /// answered by one `models_result`, or by an `error` frame carrying the
    /// same `request_id`). Returns the dedicated outcome receiver for THIS
    /// request: a correlated answer resolves it once, `error` frames included,
    /// so the caller never learns about a backend refusal only when its own
    /// deadline expires. The same catalog also fans out on
    /// [`RequestPipeline::subscribe_models`] for the UI event.
    ///
    /// The caller MUST gate on [`RequestPipeline::models_capability`] first:
    /// the backend rejects message types it never advertised with an error
    /// frame, so sending unconditionally turns a missing feature into wire
    /// noise. `thread_id` picks which thread the answer's `active` flag is
    /// computed for (`None` lets the backend use its default thread).
    pub async fn request_models(
        &self,
        request_id: impl Into<String>,
        thread_id: Option<i64>,
    ) -> Result<oneshot::Receiver<ModelsOutcome>, BackendError> {
        let (result_tx, result_rx) = oneshot::channel();
        let (reply_tx, reply_rx) = oneshot::channel();
        self.cmd_tx
            .send(Command::Models {
                request_id: request_id.into(),
                thread_id,
                result_tx,
                reply: reply_tx,
            })
            .await
            .map_err(|_| actor_gone())?;
        reply_rx
            .await
            .map_err(|_| actor_gone())?
            .map(|()| result_rx)
    }

    /// Ask the backend for one thread's persisted attachment history (the
    /// `get_attachments` frame answered by one `attachments_result`).
    /// Fire-and-forget at the protocol level: the answer arrives on
    /// [`RequestPipeline::subscribe_attachments_results`], correlated by
    /// `request_id`, never as this call's return value.
    ///
    /// The caller MUST gate on [`RequestPipeline::media_capability`] first:
    /// the backend rejects message types it never advertised with an error
    /// frame, so sending unconditionally turns a missing feature into wire
    /// noise.
    pub async fn request_attachments(
        &self,
        request_id: impl Into<String>,
        thread_id: i64,
    ) -> Result<(), BackendError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.cmd_tx
            .send(Command::GetAttachments {
                request_id: request_id.into(),
                thread_id,
                reply: reply_tx,
            })
            .await
            .map_err(|_| actor_gone())?;
        reply_rx.await.map_err(|_| actor_gone())?
    }

    /// Version string the backend's `ready` frame advertised (`None` when
    /// the frame carried no server block). Consumed by the shell bridge for
    /// its ready UI event.
    pub fn server_version(&self) -> Option<&str> {
        self.server_version.as_deref()
    }

    /// Subscribe to link-lost signals (design-doc section 9.4): emitted once
    /// with the reason when the backend's stdout EOFs or its pipe fails.
    /// A deliberate shutdown never fires it (the actor stops before the
    /// reader's death notice is processed); a pipeline-level reconnect
    /// teardown fires it for the OLD reader before the fresh one attaches.
    pub fn subscribe_disconnects(&self) -> broadcast::Receiver<String> {
        self.disconnect_tx.subscribe()
    }

    /// Subscribe to coarse `queued`/`running` progress. Multiple consumers
    /// allowed (broadcast fan-out); a full buffer drops oldest updates rather
    /// than ever blocking the reader loop.
    pub fn subscribe_status(&self) -> broadcast::Receiver<StatusUpdate> {
        self.status_tx.subscribe()
    }

    /// Subscribe to mid-turn subagent progress (`agent_event` frames, emitted
    /// only for clients that declared `capabilities.subagents`). Same
    /// broadcast semantics as [`RequestPipeline::subscribe_status`]: these
    /// updates are structurally unable to consume a request's final-outcome
    /// receiver.
    pub fn subscribe_agent_events(&self) -> broadcast::Receiver<AgentEventUpdate> {
        self.agent_tx.subscribe()
    }

    /// Subscribe to foreground tool-call lifecycle (`tool_event` frames,
    /// emitted only for clients that declared `capabilities.tool_events`).
    /// Same broadcast semantics as [`RequestPipeline::subscribe_agent_events`]:
    /// these updates are request-scoped but structurally unable to consume a
    /// request's final-outcome receiver.
    pub fn subscribe_tool_events(&self) -> broadcast::Receiver<ToolEventUpdate> {
        self.tool_tx.subscribe()
    }

    /// Subscribe to out-of-band continuation answers (`message` frames,
    /// emitted only for clients that declared `capabilities.background_messages`).
    /// Same broadcast semantics as [`RequestPipeline::subscribe_status`]:
    /// session-scoped updates that are structurally unable to touch any
    /// request's lifecycle.
    pub fn subscribe_background_messages(&self) -> broadcast::Receiver<BackgroundMessageUpdate> {
        self.background_tx.subscribe()
    }

    /// Subscribe to effective-working-directory updates (`cwd_update`
    /// frames, emitted only for clients that declared
    /// `capabilities.cwd_updates`). Same broadcast semantics as
    /// [`RequestPipeline::subscribe_status`]: session-scoped updates that
    /// are structurally unable to touch any request's lifecycle.
    pub fn subscribe_cwd_updates(&self) -> broadcast::Receiver<CwdUpdateUpdate> {
        self.cwd_tx.subscribe()
    }

    /// Subscribe to agent-initiated thread renames (`thread_renamed` frames,
    /// emitted only for clients that declared `capabilities.thread_renames`).
    /// Same broadcast semantics as [`RequestPipeline::subscribe_status`]:
    /// session-scoped updates that are structurally unable to touch any
    /// request's lifecycle.
    pub fn subscribe_thread_renamed(&self) -> broadcast::Receiver<ThreadRenamedUpdate> {
        self.thread_renamed_tx.subscribe()
    }

    /// Subscribe to file display requests (`show_file` frames, emitted only
    /// for clients that declared `capabilities.file_viewer`). Same broadcast
    /// semantics as [`RequestPipeline::subscribe_thread_renamed`]: these
    /// frames carry no request lifecycle and can never consume a request's
    /// final-outcome receiver.
    pub fn subscribe_show_file(&self) -> broadcast::Receiver<ShowFileUpdate> {
        self.show_file_tx.subscribe()
    }

    /// Subscribe to structured model catalogs (`models_result` frames, emitted
    /// only for clients whose backend advertised `capabilities.models`). Same
    /// broadcast semantics as [`RequestPipeline::subscribe_status`]: these
    /// answers correlate to the standalone `models` request that asked, so
    /// they are structurally unable to consume any request's final-outcome
    /// receiver.
    pub fn subscribe_models(&self) -> broadcast::Receiver<ModelsResultUpdate> {
        self.models_tx.subscribe()
    }

    /// Subscribe to live-push media attachments (`attachment` frames,
    /// emitted only for clients that declared `capabilities.media`). Same
    /// broadcast semantics as [`RequestPipeline::subscribe_tool_events`]:
    /// request-scoped for interactive turns (`request_id` present), plain
    /// thread-scoped updates for scheduled/background turns (`request_id`
    /// `None`); either way structurally unable to consume a request's
    /// final-outcome receiver.
    pub fn subscribe_attachments(&self) -> broadcast::Receiver<AttachmentUpdate> {
        self.attachment_tx.subscribe()
    }

    /// Subscribe to attachment-history answers (`attachments_result` frames,
    /// emitted only for clients whose backend advertised
    /// `capabilities.media`). Same broadcast semantics as
    /// [`RequestPipeline::subscribe_models`]: these answers correlate to the
    /// standalone `get_attachments` request that asked, so they are
    /// structurally unable to consume any request's final-outcome receiver.
    pub fn subscribe_attachments_results(&self) -> broadcast::Receiver<AttachmentsResultUpdate> {
        self.attachments_result_tx.subscribe()
    }

    /// Subscribe to live streaming text chunks (`delta` frames, emitted
    /// only for clients that declared `capabilities.streaming`).
    /// Request-scoped like [`RequestPipeline::subscribe_agent_events`]:
    /// same broadcast semantics, and these updates are structurally unable
    /// to consume a request's final-outcome receiver.
    pub fn subscribe_deltas(&self) -> broadcast::Receiver<DeltaUpdate> {
        self.delta_tx.subscribe()
    }

    /// Subscribe to backend-level global errors (`error` frames with
    /// `request_id: null`, design-doc section 9.4). Same broadcast semantics
    /// as [`RequestPipeline::subscribe_status`]: these updates correlate to
    /// no request and are structurally unable to touch any request's
    /// lifecycle. Handshake-phase global errors never reach this channel
    /// (they fail the handshake itself).
    pub fn subscribe_global_errors(&self) -> broadcast::Receiver<GlobalErrorUpdate> {
        self.global_tx.subscribe()
    }

    /// Respawn the backend after a broken pipe / premature exit and restore
    /// handshake state. Pending requests were already failed with
    /// [`BackendError::Broken`] at breakage time.
    pub async fn reconnect(&mut self) -> Result<(), BackendError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.cmd_tx
            .send(Command::Reconnect { reply: reply_tx })
            .await
            .map_err(|_| actor_gone())?;
        reply_rx.await.map_err(|_| actor_gone())?
    }

    /// Graceful shutdown: best-effort `shutdown` frame, wait up to
    /// `SHUTDOWN_BUDGET` for exit 0 (kill on timeout), stop the actor.
    pub async fn shutdown(&self) -> Result<(), BackendError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.cmd_tx
            .send(Command::Shutdown { reply: reply_tx })
            .await
            .map_err(|_| actor_gone())?;
        reply_rx.await.map_err(|_| actor_gone())?
    }
}

/// Error returned when the actor task itself is gone (e.g. handle used after
/// shutdown).
fn actor_gone() -> BackendError {
    BackendError::Broken("pipeline actor stopped".to_owned())
}

/// Turn the actor's resolution of a request into a terminal outcome. A sender
/// dropped without resolving is reported as broken, never as a silent
/// success.
fn resolve_or_broken(
    resolved: Result<PipelineResult, oneshot::error::RecvError>,
) -> PipelineResult {
    resolved.unwrap_or_else(|_| Err(actor_gone()))
}

/// Await one request's terminal outcome under an opt-in hard deadline
/// (design-doc section 9.1).
///
/// `deadline = None` is a plain await of `result_rx`: the pre-9.1 behavior and
/// the documented default, because legitimate long tool runs make a fixed
/// deadline dangerous. `Some(limit)` bounds the wait with
/// `tokio::time::timeout`; when it expires the outcome is
/// [`BackendError::DeadlineExceeded`] and, if `pipeline` is given, a
/// best-effort targeted `cancel` frame stops the backend from continuing work
/// whose answer nobody will read.
///
/// A receiver whose sender was dropped unresolved (actor shutdown mid
/// request) resolves as [`BackendError::Broken`], exactly like the actor's own
/// broken-pipe resolution.
pub async fn await_terminal_with_deadline(
    pipeline: Option<&RequestPipeline>,
    request_id: &str,
    result_rx: oneshot::Receiver<PipelineResult>,
    deadline: Option<Duration>,
) -> PipelineResult {
    match deadline {
        None => resolve_or_broken(result_rx.await),
        Some(limit) => match tokio::time::timeout(limit, result_rx).await {
            Ok(resolved) => resolve_or_broken(resolved),
            Err(_elapsed) => {
                if let Some(pipeline) = pipeline {
                    // Best effort: the deadline verdict below is the answer
                    // even when the cancel cannot reach a dead backend.
                    let _ = pipeline.cancel(request_id).await;
                }
                Err(BackendError::DeadlineExceeded {
                    request_id: request_id.to_owned(),
                    timeout: limit,
                })
            }
        },
    }
}

// ---------------------------------------------------------------------------
// Actor
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
async fn actor_loop(
    initial_parts: PartsTuple,
    mut cmd_rx: mpsc::Receiver<Command>,
    status_tx: broadcast::Sender<StatusUpdate>,
    agent_tx: broadcast::Sender<AgentEventUpdate>,
    tool_tx: broadcast::Sender<ToolEventUpdate>,
    background_tx: broadcast::Sender<BackgroundMessageUpdate>,
    cwd_tx: broadcast::Sender<CwdUpdateUpdate>,
    thread_renamed_tx: broadcast::Sender<ThreadRenamedUpdate>,
    show_file_tx: broadcast::Sender<ShowFileUpdate>,
    delta_tx: broadcast::Sender<DeltaUpdate>,
    models_tx: broadcast::Sender<ModelsResultUpdate>,
    attachment_tx: broadcast::Sender<AttachmentUpdate>,
    attachments_result_tx: broadcast::Sender<AttachmentsResultUpdate>,
    global_tx: broadcast::Sender<GlobalErrorUpdate>,
    disconnect_tx: broadcast::Sender<String>,
    config: ActorConfig,
) {
    let mut state = ActorState {
        stdin: initial_parts.0,
        reaper: Some(initial_parts.2),
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };

    // Reader #1 over the initial stdout.
    let (event_tx, mut event_rx) = mpsc::channel(EVENT_CHANNEL_CAPACITY);
    if let Some(stdout) = initial_parts.1 {
        spawn_reader(stdout, event_tx.clone(), Arc::clone(&config.diag));
    }

    loop {
        tokio::select! {
            cmd = cmd_rx.recv() => {
                let Some(cmd) = cmd else { return };
                match cmd {
                    Command::Send { args, result_tx, reply } => {
                        let res = handle_send(&mut state, &config, args, result_tx).await;
                        let _ = reply.send(res);
                    }
                    Command::Cancel { request_id, reply } => {
                        let res = handle_cancel(&mut state, request_id).await;
                        let _ = reply.send(res);
                    }
                    Command::GetCwd { thread_id, reply } => {
                        let res = handle_get_cwd(&mut state, thread_id).await;
                        let _ = reply.send(res);
                    }
                    Command::Models {
                        request_id,
                        thread_id,
                        result_tx,
                        reply,
                    } => {
                        let res =
                            handle_models(&mut state, request_id, thread_id, result_tx).await;
                        let _ = reply.send(res);
                    }
                    Command::GetAttachments {
                        request_id,
                        thread_id,
                        reply,
                    } => {
                        let res = handle_get_attachments(&mut state, request_id, thread_id).await;
                        let _ = reply.send(res);
                    }
                    Command::Shutdown { reply } => {
                        let res = handle_shutdown(&mut state).await;
                        let _ = reply.send(res);
                        // Actor stops here; the old reader exits once the dead
                        // child's stdout EOFs (or its event send fails).
                        return;
                    }
                    Command::Reconnect { reply } => {
                        let res = handle_reconnect(&mut state, &config, &event_tx).await;
                        let _ = reply.send(res);
                    }
                }
            }
            event = event_rx.recv() => match event {
                Some(ActorEvent::Frame(msg)) => {
                    dispatch_frame(
                        &mut state,
                        &status_tx,
                        &agent_tx,
                        &tool_tx,
                        &background_tx,
                        &cwd_tx,
                        &thread_renamed_tx,
                        &show_file_tx,
                        &delta_tx,
                        &models_tx,
                        &attachment_tx,
                        &attachments_result_tx,
                        &global_tx,
                        msg,
                    )
                    .await;
                }
                Some(ActorEvent::Died(reason)) => {
                    // pipe death is a diagnostic lifecycle event too:
                    // one unified stream with stderr.
                    config.diag.append_event(format!("pipe closed: {reason}"));
                    // Link-lost fan-out (design-doc section 9.4): the shell
                    // bridge starts emitting the Disconnected UI state that
                    // chibi-tui defined but never emitted. Fire-and-forget:
                    // BroadcastError just means nobody subscribed.
                    let _ = disconnect_tx.send(reason.clone());
                    state.broken_pipe(reason);
                }
                // The reader is the only event sender: the task that recieves frames
                // from the child. None means it is gone (child death after shutdown):
                // nothing to do.
                None => {}
            },
        }
    }
}

/// `Command::Send`: register the correlation entry and put the request frame
/// on the wire. Broken pipelines resolve the returned receiver immediately;
/// duplicate ids are rejected before any state changes.
async fn handle_send(
    state: &mut ActorState,
    config: &ActorConfig,
    args: RequestArgs,
    result_tx: oneshot::Sender<PipelineResult>,
) -> Result<(), BackendError> {
    if let Some(reason) = &state.broken_reason {
        // Resolve this caller's receiver too, then surface the same failure.
        let _ = result_tx.send(Err(BackendError::Broken(reason.clone())));
        return Err(BackendError::Broken(reason.clone()));
    }
    if state.pending.contains_key(&args.request_id) {
        return Err(BackendError::Broken(format!(
            "duplicate request id: {}",
            args.request_id
        )));
    }

    let message = request_message(&args, &config.workspace_root);

    match state.send_frame(&message).await {
        Ok(()) => {
            state.pending.insert(args.request_id, result_tx);
            Ok(())
        }
        Err(err) => Err(err),
    }
}

/// The wire frame for one [`RequestArgs`]. Pure: the serialized shape (in
/// particular the optional `model` override, omitted when unset) is provable
/// without a backend process.
fn request_message(args: &RequestArgs, workspace_root: &str) -> ClientMessage {
    ClientMessage::Request {
        request_id: args.request_id.clone(),
        thread_id: args.thread_id,
        prompt: args.prompt.clone(),
        workspace_root: workspace_root.to_owned(),
        active_file: args.active_file.clone(),
        selection: args.selection.clone().map(|boxed| *boxed),
        cursor_position: args.cursor_position.clone(),
        language_id: args.language_id.clone(),
        model: args.model.clone(),
        attachments: if args.attachments.is_empty() {
            None
        } else {
            Some(args.attachments.clone())
        },
    }
}

/// `Command::Cancel`: strictly per-request; unknown ids fail fast without a
/// round trip.
async fn handle_cancel(state: &mut ActorState, request_id: String) -> Result<(), BackendError> {
    if let Some(reason) = &state.broken_reason {
        return Err(BackendError::Broken(reason.clone()));
    }
    if !state.pending.contains_key(&request_id) {
        return Err(BackendError::UnknownRequest { request_id });
    }
    state
        .send_frame(&ClientMessage::Cancel {
            request_id: request_id.clone(),
        })
        .await?;
    // The backend answers `error { code: cancelled }`; dispatch_frame routes
    // that frame to exactly this request. Nothing else to do here.
    Ok(())
}

/// `Command::GetCwd`: put a `get_cwd` frame on the wire. Fire-and-forget at
/// the protocol level: the backend answers with a `cwd_update` frame that
/// fans out on the cwd broadcast, so no correlation entry is registered (a
/// backend without cwd support answers a global `unknown_message` error).
async fn handle_get_cwd(state: &mut ActorState, thread_id: i64) -> Result<(), BackendError> {
    if let Some(reason) = &state.broken_reason {
        return Err(BackendError::Broken(reason.clone()));
    }
    state.send_frame(&ClientMessage::GetCwd { thread_id }).await
}

/// `Command::Models`: put a `models` frame on the wire and register its
/// correlation entry in `models_pending` (never the chat-request `pending`
/// table). The backend answers with either a `models_result` frame or an
/// `error` frame carrying the same `request_id`; both resolve the caller's
/// outcome receiver, and the catalog additionally fans out on the models
/// broadcast for the UI event. A backend without the capability answers a
/// global `unknown_message` error, which is exactly why callers gate on
/// [`RequestPipeline::models_capability`] first.
async fn handle_models(
    state: &mut ActorState,
    request_id: String,
    thread_id: Option<i64>,
    result_tx: oneshot::Sender<ModelsOutcome>,
) -> Result<(), BackendError> {
    if let Some(reason) = &state.broken_reason {
        let broken = BackendError::Broken(reason.clone());
        let _ = result_tx.send(Err(BackendError::Broken(reason.clone())));
        return Err(broken);
    }
    if state.models_pending.contains_key(&request_id) {
        let message = format!("duplicate request id: {request_id}");
        let _ = result_tx.send(Err(BackendError::Broken(message.clone())));
        return Err(BackendError::Broken(message));
    }
    match state
        .send_frame(&ClientMessage::Models {
            request_id: request_id.clone(),
            thread_id,
        })
        .await
    {
        Ok(()) => {
            state.models_pending.insert(request_id, result_tx);
            Ok(())
        }
        Err(err) => {
            // The pipe broke mid-write: resolve the caller's receiver with
            // the same broken-pipe verdict `send_frame` just latched.
            let _ = result_tx.send(Err(BackendError::Broken(err.to_string())));
            Err(err)
        }
    }
}

/// `Command::GetAttachments`: put a `get_attachments` frame on the wire.
/// Fire-and-forget at the protocol level: the backend answers with an
/// `attachments_result` frame that fans out on the attachments-result
/// broadcast and is correlated there by `request_id`, so no pending entry is
/// registered (a backend without the capability answers a global
/// `unknown_message` error, which is exactly why callers gate on
/// [`RequestPipeline::media_capability`] first).
async fn handle_get_attachments(
    state: &mut ActorState,
    request_id: String,
    thread_id: i64,
) -> Result<(), BackendError> {
    if let Some(reason) = &state.broken_reason {
        return Err(BackendError::Broken(reason.clone()));
    }
    state
        .send_frame(&ClientMessage::GetAttachments {
            request_id,
            thread_id,
        })
        .await
}

/// `Command::Shutdown`: best-effort `shutdown` frame, then reap within
/// [`SHUTDOWN_BUDGET`]; kill on timeout.
async fn handle_shutdown(state: &mut ActorState) -> Result<(), BackendError> {
    // Best effort only: the real verdict comes from the exit status below.
    let _ = state.send_frame(&ClientMessage::Shutdown {}).await;
    match state.reaper.take() {
        Some(mut reaper) => match reaper.graceful_reap(SHUTDOWN_BUDGET).await {
            Ok(status) if status.success() => Ok(()),
            Ok(status) => Err(BackendError::UnexpectedExit {
                status: status.into(),
            }),
            Err(err) => Err(err),
        },
        None => Err(BackendError::Broken(
            "no live backend to shut down".to_owned(),
        )),
    }
}

/// Backend program resolution order for the real spawn: explicit
/// `CHIBI_BACKEND_BIN` → persisted install path (`backend_store`, written by
/// the setup screen's installer and by a verified spawn of a discovered
/// `chibi`) → plain `chibi` to be looked up. Pure helper so the order itself
/// is unit-testable without touching process env or the store; the bare
/// fallback is turned into an absolute path by [`real_backend_spawn_at`].
fn resolve_backend_program(
    env_override: Option<&std::ffi::OsStr>,
    persisted: Option<&std::path::Path>,
) -> std::ffi::OsString {
    if let Some(v) = env_override {
        if !v.is_empty() {
            return v.to_owned();
        }
    }
    if let Some(p) = persisted {
        return p.as_os_str().to_owned();
    }
    std::ffi::OsString::from(BACKEND_PROGRAM_NAME)
}

/// Name the backend is looked up under. Also the marker for "nothing was
/// resolved explicitly", the only case in which a directory search runs.
const BACKEND_PROGRAM_NAME: &str = "chibi";

/// Is `path` a regular file the OS can execute? Symlinks are followed (a pipx
/// shim is a symlink into its venv), so what matters is the target's execute
/// bit. Mirrors what the child's own `PATH` lookup accepts: a directory entry
/// or a non-executable file never wins. Off Unix a regular file is enough,
/// because the platform resolves the extension itself.
fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = path.metadata() else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Directories searched for an installed `chibi` when neither
/// `CHIBI_BACKEND_BIN` nor a persisted path resolved, in order: the spawn's
/// `extra_path_dirs` (installer R1-A, the same list prepended to the child's
/// `PATH`), then the client's own `PATH` entries and the well-known install
/// locations. [`search_dirs`] supplies the last group (`/opt/homebrew/bin`,
/// `/usr/local/bin`, `$HOME/.local/bin`, `$HOME/.pyenv/shims` on Unix): a
/// GUI-launched macOS app inherits only `/usr/bin:/bin:/usr/sbin:/sbin`, so a
/// pipx or Homebrew install is otherwise invisible. Pure over its inputs.
fn backend_candidate_dirs(
    extra_path_dirs: &[PathBuf],
    path_env: Option<&std::ffi::OsStr>,
) -> Vec<PathBuf> {
    extra_path_dirs
        .iter()
        .cloned()
        .chain(search_dirs(TargetOs::current(), path_env))
        .collect()
}

/// The first `chibi` inside `dirs` that is an executable regular file, in
/// order. `dirs` is already ordered by precedence ([`backend_candidate_dirs`]),
/// so the first hit is the winner.
fn find_installed_backend(dirs: &[PathBuf]) -> Option<PathBuf> {
    dirs.iter()
        .map(|dir| dir.join(BACKEND_PROGRAM_NAME))
        .find(|candidate| is_executable_file(candidate))
}

/// One resolved real-backend spawn: the argv the child is started with, plus
/// the absolute path of the program when the bare `chibi` fallback was found
/// by the directory search.
struct RealBackendSpawn {
    argv: Vec<std::ffi::OsString>,
    /// `Some` only for the bare `chibi` fallback whose search found a file. An
    /// explicit `CHIBI_BACKEND_BIN` and a path already in the store are durable
    /// on their own, so there is nothing new to record for them and the search
    /// must not override either.
    discovered: Option<PathBuf>,
}

/// [`real_backend_spawn`] over explicit inputs, so the resolution and the
/// search are testable without touching the process environment or the store.
/// `candidate_dirs` is searched only for the bare `chibi` fallback; an
/// override or a persisted path is spawned exactly as it was given.
fn real_backend_spawn_at(
    env_override: Option<&std::ffi::OsStr>,
    persisted: Option<&Path>,
    candidate_dirs: &[PathBuf],
) -> RealBackendSpawn {
    let program = resolve_backend_program(env_override, persisted);
    let discovered = (program == std::ffi::OsStr::new(BACKEND_PROGRAM_NAME))
        .then(|| find_installed_backend(candidate_dirs))
        .flatten();
    let program = match &discovered {
        Some(path) => path.as_os_str().to_owned(),
        None => program,
    };
    RealBackendSpawn {
        argv: vec![program, "stdio".into(), "--tui".into()],
        discovered,
    }
}

/// Real-backend spawn resolution over the real process state:
/// `CHIBI_BACKEND_BIN` → persisted install path (R1-B) → a `chibi` found in
/// [`backend_candidate_dirs`], with that last win reported as `discovered` so
/// the caller can persist it once the handshake verified it.
fn real_backend_spawn(extra_path_dirs: &[PathBuf]) -> RealBackendSpawn {
    let persisted = crate::backend_store::load_backend_path();
    let env_override = std::env::var_os("CHIBI_BACKEND_BIN");
    let path_env = std::env::var_os("PATH");
    let candidate_dirs = backend_candidate_dirs(extra_path_dirs, path_env.as_deref());
    real_backend_spawn_at(
        env_override.as_deref(),
        persisted.as_deref(),
        &candidate_dirs,
    )
}

/// Real-backend spawn argv: `<program> stdio --tui`, nothing else; the
/// workspace root travels inside request frames, never on the command line.
/// Shared by the initial spawn and reconnect so the two never diverge.
/// `<program>` follows [`real_backend_spawn`]: `CHIBI_BACKEND_BIN`, then the
/// persisted install path (R1-B), then a `chibi` discovered in the standard
/// install directories.
fn real_backend_argv() -> Vec<std::ffi::OsString> {
    real_backend_spawn(&[]).argv
}

/// `Command::Reconnect`: tear down whatever is left, respawn + re-handshake a
/// fresh backend, replace pipes, start a new reader.
async fn handle_reconnect(
    state: &mut ActorState,
    config: &ActorConfig,
    event_tx: &mpsc::Sender<ActorEvent>,
) -> Result<(), BackendError> {
    if let Some(reaper) = state.reaper.take() {
        reaper.kill().await;
    }
    state.stdin = None;

    let argv: Vec<std::ffi::OsString> = if config.script_path == "chibi" {
        // Reconnect to real backend: same argv as initial spawn (no --workspace).
        real_backend_argv()
    } else {
        // Reconnect to fake backend: python3 <script> --workspace <root>.
        vec![
            "python3".into(),
            config.script_path.clone().into(),
            "--workspace".into(),
            config.workspace_root.clone().into(),
        ]
    };

    let spawn_result = async {
        let mut client = spawn_argv(
            &config.workspace_root,
            argv,
            &config.extra_path_dirs,
            Arc::clone(&config.diag),
        )
        .await?;
        client.handshake().await?;
        Ok::<_, BackendError>(client.into_parts())
    }
    .await;

    match spawn_result {
        Ok((stdin, stdout, reaper)) => {
            state.stdin = stdin;
            state.reaper = Some(reaper);
            if let Some(stdout) = stdout {
                spawn_reader(stdout, event_tx.clone(), Arc::clone(&config.diag));
            }
            state.broken_reason = None;
            config.diag.append_event("reconnect ok".to_owned());
            Ok(())
        }
        Err(err) => {
            state.broken_reason = Some(format!("reconnect failed: {err}"));
            config.diag.append_event(format!("reconnect failed: {err}"));
            Err(err)
        }
    }
}

/// Route one parsed server frame to its destination.
#[allow(clippy::too_many_arguments)]
async fn dispatch_frame(
    state: &mut ActorState,
    status_tx: &broadcast::Sender<StatusUpdate>,
    agent_tx: &broadcast::Sender<AgentEventUpdate>,
    tool_tx: &broadcast::Sender<ToolEventUpdate>,
    background_tx: &broadcast::Sender<BackgroundMessageUpdate>,
    cwd_tx: &broadcast::Sender<CwdUpdateUpdate>,
    thread_renamed_tx: &broadcast::Sender<ThreadRenamedUpdate>,
    show_file_tx: &broadcast::Sender<ShowFileUpdate>,
    delta_tx: &broadcast::Sender<DeltaUpdate>,
    models_tx: &broadcast::Sender<ModelsResultUpdate>,
    attachment_tx: &broadcast::Sender<AttachmentUpdate>,
    attachments_result_tx: &broadcast::Sender<AttachmentsResultUpdate>,
    global_tx: &broadcast::Sender<GlobalErrorUpdate>,
    msg: ServerMessage,
) {
    match msg {
        ServerMessage::Status {
            request_id,
            state: st,
        } => {
            // BroadcastError just means nobody is subscribed, that is fine.
            let _ = status_tx.send(StatusUpdate {
                request_id: StatusRequestId(request_id),
                state: st,
            });
        }
        // Mid-turn subagent progress: fan out to the agent-event channel and
        // leave the request's pending entry (and its final-outcome receiver)
        // strictly untouched — the frame must never end the request.
        ServerMessage::AgentEvent {
            request_id,
            event,
            active,
            total,
            name,
            id,
        } => {
            let _ = agent_tx.send(AgentEventUpdate {
                request_id,
                event,
                active,
                total,
                name,
                id,
            });
        }
        // Foreground tool-call lifecycle: fan out to the tool-event channel
        // and leave the request's pending entry (and its final-outcome
        // receiver) strictly untouched: the frame is NON-terminal and must
        // never end the request. `args`/`ok`/`result_preview` travel verbatim
        // (already capped by the backend).
        ServerMessage::ToolEvent {
            request_id,
            phase,
            name,
            args,
            ok,
            result_preview,
            subagent_name,
        } => {
            let _ = tool_tx.send(ToolEventUpdate {
                request_id,
                phase,
                name,
                args,
                ok,
                result_preview,
                subagent_name,
            });
        }
        // Out-of-band continuation answer: fan out to the background-message
        // channel and leave every pending entry untouched — the frame carries
        // no request id and must never resolve any request's lifecycle.
        ServerMessage::Message {
            thread_id,
            content,
            model,
            provider,
            thoughts,
        } => {
            let _ = background_tx.send(BackgroundMessageUpdate {
                thread_id,
                content,
                model,
                provider,
                thoughts,
            });
        }
        // Effective-cwd update: fan out to the cwd channel and leave every
        // pending entry untouched — the frame carries no request id and
        // must never resolve any request's lifecycle.
        ServerMessage::CwdUpdate { thread_id, cwd } => {
            let _ = cwd_tx.send(CwdUpdateUpdate { thread_id, cwd });
        }
        // Agent-initiated thread rename: fan out to the thread-renamed
        // channel and leave every pending entry untouched — the frame
        // carries no request id and must never resolve any request's
        // lifecycle.
        ServerMessage::ThreadRenamed { thread_id, name } => {
            let _ = thread_renamed_tx.send(ThreadRenamedUpdate { thread_id, name });
        }
        // The show_file tool asked the client to display an existing file:
        // fan out to the show-file channel and leave every pending entry
        // untouched: the frame is NON-terminal and thread-scoped, and its
        // `request_id` (when present) only labels the owning request, never
        // the lifecycle.
        ServerMessage::ShowFile {
            request_id,
            thread_id,
            path,
        } => {
            let _ = show_file_tx.send(ShowFileUpdate {
                request_id,
                thread_id,
                path,
            });
        }
        // Streaming text delta: request-scoped, NON-terminal, pure
        // frontend-state update — like `agent_event`/`cwd_update` it must
        // never touch a pending entry or resolve a request's lifecycle.
        // The terminal `result` stays authoritative; deltas fan out to the
        // UI through the delta channel.
        ServerMessage::Delta {
            request_id,
            thread_id,
            text,
        } => {
            let _ = delta_tx.send(DeltaUpdate {
                request_id,
                thread_id,
                text,
            });
        }
        // Structured model catalog: fan out to the models channel and
        // resolve the waiting `models` caller through its own correlation
        // table. The chat-request `pending` table is never touched: the
        // catalog frame is not terminal for any chat request.
        ServerMessage::ModelsResult {
            request_id,
            models,
            default,
        } => {
            let update = ModelsResultUpdate {
                request_id: request_id.clone(),
                models,
                default,
            };
            if let Some(tx) = state.models_pending.remove(&request_id) {
                let _ = tx.send(Ok(update.clone()));
            }
            let _ = models_tx.send(update);
        }
        // Live-push media attachment: fan out to the attachment channel and
        // leave every pending entry untouched; the frame is NON-terminal
        // and thread-scoped (its `request_id`, when present, only routes the
        // frontend correlation, never the lifecycle).
        ServerMessage::Attachment { attachment } => {
            let _ = attachment_tx.send(attachment);
        }
        // Attachment-history answer: fan out to the attachments-result
        // channel and leave every pending entry untouched: the frame answers
        // a standalone `get_attachments` request (which registers no
        // correlation entry), never a chat request.
        ServerMessage::AttachmentsResult {
            request_id,
            thread_id,
            attachments,
        } => {
            let _ = attachments_result_tx.send(AttachmentsResultUpdate {
                request_id,
                thread_id,
                attachments,
            });
        }
        ServerMessage::Result {
            request_id,
            content,
            model,
            provider,
            usage,
            thoughts,
        } => {
            if let Some(tx) = state.pending.remove(&request_id) {
                let _ = tx.send(Ok(ServerMessage::Result {
                    request_id,
                    content,
                    model,
                    provider,
                    usage,
                    thoughts,
                }));
            }
        }
        ServerMessage::Error {
            request_id: Some(id),
            code,
            message,
            ..
        } => {
            if let Some(tx) = state.pending.remove(&id) {
                let _ = tx.send(Err(BackendError::RequestFailed {
                    request_id: Some(id),
                    code,
                    message,
                }));
            } else if let Some(tx) = state.models_pending.remove(&id) {
                // A `models` request the backend refused (e.g. `request_failed`
                // on a listing outage): resolve the caller's wait with the
                // real error instead of letting it time out.
                let _ = tx.send(Err(BackendError::RequestFailed {
                    request_id: Some(id),
                    code,
                    message,
                }));
            }
        }
        // Global errors carry no request_id (design-doc section 9.4): the
        // desktop forwards them on a dedicated broadcast instead of dropping
        // them, so backend-level warnings surface in the UI
        // (`backend://backend_error` in the shell). Handshake-phase
        // artifacts never reach this dispatcher.
        ServerMessage::Error {
            request_id: None,
            code,
            server_protocol_version,
            message,
        } => {
            // BroadcastError just means nobody is subscribed, that is fine.
            let _ = global_tx.send(GlobalErrorUpdate {
                code,
                message,
                server_protocol_version,
            });
        }
        // A repeated `ready` after the handshake is a no-op for the pipeline.
        ServerMessage::Ready { .. } => {}
    }
}

// ---------------------------------------------------------------------------
// Reader sub-task
// ---------------------------------------------------------------------------

/// Parse one JSONL stdout line into a [`ServerMessage`]. Reader hardening:
/// a line that carries an unknown `type` tag (forward protocol growth) is
/// reported to the diagnostics sink instead of vanishing silently; a plain
/// parse failure (garbage line) keeps the old silent-drop behavior so a
/// noisy backend still cannot kill the pipeline. `None` = drop the line.
fn parse_frame(line: &str, diag: &dyn DiagSink) -> Option<ServerMessage> {
    match serde_json::from_str::<ServerMessage>(line) {
        Ok(msg) => Some(msg),
        Err(_) => {
            let unknown_tag = serde_json::from_str::<serde_json::Value>(line)
                .ok()
                .and_then(|v| v.get("type").and_then(|t| t.as_str()).map(str::to_owned));
            if let Some(tag) = unknown_tag {
                diag.append_event(format!("unknown frame type: {tag}"));
            }
            None
        }
    }
}

/// Owns the backend's stdout until it dies. Parses each JSONL line into a
/// [`ServerMessage`] and forwards it to the actor; malformed lines are
/// silently ignored (a noisy backend must not kill the pipeline), unknown
/// frame types leave a diagnostics trace via [`parse_frame`].
fn spawn_reader(
    stdout: tokio::io::BufReader<tokio::process::ChildStdout>,
    event_tx: mpsc::Sender<ActorEvent>,
    diag: SharedDiagSink,
) {
    tokio::spawn(async move {
        use tokio::io::AsyncBufReadExt;
        let mut stdout = stdout;
        loop {
            let mut buf = String::new();
            match stdout.read_line(&mut buf).await {
                Ok(0) => {
                    let _ = event_tx
                        .send(ActorEvent::Died("backend closed stdout (EOF)".to_owned()))
                        .await;
                    return;
                }
                Ok(_) => {
                    let line = buf.trim_end_matches(['\n', '\r']);
                    if let Some(msg) = parse_frame(line, diag.as_ref()) {
                        if event_tx.send(ActorEvent::Frame(msg)).await.is_err() {
                            // Actor gone (shutdown): nothing left to feed.
                            return;
                        }
                    }
                }
                Err(e) => {
                    let _ = event_tx.send(ActorEvent::Died(e.to_string())).await;
                    return;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The real-backend spawn command line is `<program> stdio --tui`:
    /// both the initial spawn and a reconnect build their argv from
    /// [`real_backend_argv`], so one tail assertion pins both paths. The
    /// program itself comes from the documented resolution order (tested
    /// separately below); the tail is the frozen contract.
    #[test]
    fn real_backend_spawn_argv_is_exactly_chibi_stdio_tui() {
        let argv = real_backend_argv();
        assert_eq!(
            &argv[1..],
            &[
                std::ffi::OsString::from("stdio"),
                std::ffi::OsString::from("--tui"),
            ]
        );
    }

    /// Resolution order for the spawned program: explicit
    /// `CHIBI_BACKEND_BIN` wins over the persisted install path, which wins
    /// over the bare PATH lookup. An empty env value is treated as unset.
    #[test]
    fn backend_program_resolution_prefers_env_then_persisted_then_path() {
        let env = std::ffi::OsStr::new("/explicit/chibi");
        let persisted = std::path::Path::new("/persisted/chibi");
        assert_eq!(
            resolve_backend_program(Some(env), Some(persisted)),
            std::ffi::OsString::from("/explicit/chibi"),
            "env override wins"
        );
        assert_eq!(
            resolve_backend_program(None, Some(persisted)),
            std::ffi::OsString::from("/persisted/chibi"),
            "persisted path wins over PATH"
        );
        assert_eq!(
            resolve_backend_program(None, None),
            std::ffi::OsString::from("chibi"),
            "plain PATH fallback"
        );
        assert_eq!(
            resolve_backend_program(Some(std::ffi::OsStr::new("")), Some(persisted)),
            std::ffi::OsString::from("/persisted/chibi"),
            "empty env value counts as unset"
        );
    }

    use std::ffi::OsString;

    /// A throwaway directory for the discovery tests, so no test touches the
    /// process environment or a real install.
    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "chibi-desktop-spawn-test-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// An executable file named `chibi` inside `dir` (mode 0o755 on Unix, so
    /// the execute-bit gate accepts it).
    fn write_executable_chibi(dir: &Path) -> PathBuf {
        let bin = dir.join(BACKEND_PROGRAM_NAME);
        std::fs::write(&bin, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        bin
    }

    /// The bare `chibi` fallback is resolved to the absolute path of the first
    /// executable candidate: the standard install directories the fix appends
    /// are searched exactly like the `PATH` entries, so a GUI-launched app
    /// (minimal `PATH`) spawns the binary by full path instead of a bare name
    /// the OS cannot resolve. A miss stays a miss.
    #[test]
    fn bare_chibi_is_resolved_to_the_first_executable_candidate() {
        let first = temp_dir("discover-first");
        let second = temp_dir("discover-second");
        let first_bin = write_executable_chibi(&first);
        let _second_bin = write_executable_chibi(&second);

        let spawn = real_backend_spawn_at(None, None, &[first.clone(), second.clone()]);
        assert_eq!(spawn.discovered, Some(first_bin.clone()));
        assert_eq!(
            spawn.argv[0],
            first_bin.clone().into_os_string(),
            "the spawn uses the absolute path, not the bare name"
        );
        assert_eq!(
            &spawn.argv[1..],
            &[OsString::from("stdio"), OsString::from("--tui")]
        );

        let empty = temp_dir("discover-empty");
        let missed = real_backend_spawn_at(None, None, std::slice::from_ref(&empty));
        assert_eq!(missed.discovered, None, "a miss is not a guess");
        assert_eq!(
            missed.argv[0],
            OsString::from(BACKEND_PROGRAM_NAME),
            "no candidate: the bare name is left to the OS lookup"
        );

        std::fs::remove_dir_all(first).unwrap();
        std::fs::remove_dir_all(second).unwrap();
        std::fs::remove_dir_all(empty).unwrap();
    }

    /// The search accepts only a real program: a directory named `chibi` and a
    /// non-executable file named `chibi` are both skipped in favour of a later
    /// executable, exactly like the OS's own `PATH` lookup. The pipx shim case
    /// (a symlink to the venv binary) is covered by `is_executable_file`
    /// following symlinks.
    #[cfg(unix)]
    #[test]
    fn a_directory_or_non_executable_chibi_is_not_a_candidate() {
        use std::os::unix::fs::PermissionsExt;

        let dir_as_name = temp_dir("candidate-dir");
        std::fs::create_dir_all(dir_as_name.join(BACKEND_PROGRAM_NAME)).unwrap();

        let flat = temp_dir("candidate-flat");
        let not_executable = flat.join(BACKEND_PROGRAM_NAME);
        std::fs::write(&not_executable, "data").unwrap();
        std::fs::set_permissions(&not_executable, std::fs::Permissions::from_mode(0o644)).unwrap();

        let real = temp_dir("candidate-real");
        let real_bin = write_executable_chibi(&real);

        let spawn = real_backend_spawn_at(
            None,
            None,
            &[dir_as_name.clone(), flat.clone(), real.clone()],
        );
        assert_eq!(spawn.discovered, Some(real_bin));

        std::fs::remove_dir_all(dir_as_name).unwrap();
        std::fs::remove_dir_all(flat).unwrap();
        std::fs::remove_dir_all(real).unwrap();
    }

    /// The search never fires for a program that is already durable: an
    /// explicit `CHIBI_BACKEND_BIN` and a persisted store path are taken
    /// verbatim, so the search can never override either and nothing durable is
    /// rewritten from a guess. An empty env value counts as unset, so it still
    /// falls through to the search.
    #[test]
    fn explicit_or_persisted_program_is_never_rediscovered() {
        let dir = temp_dir("no-rediscover");
        let bin = write_executable_chibi(&dir);
        let candidates = std::slice::from_ref(&dir);

        let explicit = real_backend_spawn_at(
            Some(std::ffi::OsStr::new("/explicit/chibi")),
            None,
            candidates,
        );
        assert_eq!(explicit.argv[0], OsString::from("/explicit/chibi"));
        assert_eq!(
            explicit.discovered, None,
            "an override needs no persistence"
        );

        let persisted = Path::new("/persisted/chibi");
        let from_store = real_backend_spawn_at(None, Some(persisted), candidates);
        assert_eq!(from_store.argv[0], OsString::from("/persisted/chibi"));
        assert_eq!(
            from_store.discovered, None,
            "an already persisted path needs no persistence"
        );

        let empty_env = real_backend_spawn_at(Some(std::ffi::OsStr::new("")), None, candidates);
        assert_eq!(
            empty_env.discovered,
            Some(bin),
            "an empty override counts as unset and falls through to the search"
        );

        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The standard install directories the fix appends are part of the
    /// production candidate list, after the spawn's extra bin dirs and the
    /// client's own `PATH` entries. Asserted on the Unix well-known absolutes
    /// (machine-independent), with the `HOME`-derived `~/.local/bin` checked
    /// only when `HOME` is set.
    #[test]
    fn candidate_dirs_append_the_standard_install_locations() {
        let extra = PathBuf::from("/extra/bin");
        let dirs = backend_candidate_dirs(
            std::slice::from_ref(&extra),
            Some(std::ffi::OsStr::new("/usr/bin:/bin")),
        );
        assert_eq!(dirs.first(), Some(&extra), "extra bin dirs come first");
        let has = |p: PathBuf| dirs.contains(&p);
        assert!(
            has(PathBuf::from("/usr/bin")),
            "PATH entries are searched: {dirs:?}"
        );
        #[cfg(unix)]
        {
            assert!(
                has(PathBuf::from("/usr/local/bin")),
                "system install dir is searched: {dirs:?}"
            );
            assert!(
                has(PathBuf::from("/opt/homebrew/bin")),
                "Apple-silicon Homebrew is searched: {dirs:?}"
            );
            if let Some(home) = std::env::var_os("HOME") {
                assert!(
                    has(PathBuf::from(home).join(".local/bin")),
                    "pipx ~/.local/bin is searched: {dirs:?}"
                );
            }
        }
    }

    /// Regression (a GUI launch lost a backend only the shell `PATH` could
    /// find): the absolute path a verified spawn discovered survives a store
    /// round trip, and the next resolution uses it verbatim instead of the
    /// search the GUI environment cannot satisfy.
    #[test]
    fn a_discovered_path_survives_the_store_round_trip_into_the_next_launch() {
        let root = temp_dir("round-trip-store");
        let bin_dir = temp_dir("round-trip-bin");
        let bin = write_executable_chibi(&bin_dir);

        // Launch 1: a rich candidate list finds the binary; the spawn reports
        // the absolute path so the pipeline can persist it after the handshake.
        let first = real_backend_spawn_at(None, None, std::slice::from_ref(&bin_dir));
        let discovered = first.discovered.expect("the search finds the binary");
        assert_eq!(discovered, bin);
        assert_eq!(first.argv[0], bin.clone().into_os_string());
        crate::backend_store::save_backend_path_at(&root, &discovered).unwrap();

        // Launch 2: the same store but a GUI-like minimal candidate list. The
        // persisted path answers, so the search is never consulted again.
        let persisted = crate::backend_store::load_backend_path_at(&root);
        let second = real_backend_spawn_at(
            None,
            persisted.as_deref(),
            &[PathBuf::from("/usr/bin"), PathBuf::from("/bin")],
        );
        assert_eq!(second.argv[0], bin.clone().into_os_string());
        assert_eq!(
            &second.argv[1..],
            &[OsString::from("stdio"), OsString::from("--tui")]
        );
        assert_eq!(
            second.discovered, None,
            "a persisted resolution is not rewritten"
        );

        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(bin_dir).unwrap();
    }

    /// Reader hardening: a frame with an unknown `type` tag must not vanish
    /// silently — a `[client]` diagnostics line names the tag, and the reader
    /// (parse_frame) keeps the loop alive by yielding `None` instead of an
    /// error. The global diag buffer is process state, so the assertion is
    /// delta-based (monotonic total) plus a marker scan, tolerant of
    /// parallel appends.
    #[test]
    fn unknown_frame_type_leaves_diag_trace_and_loop_continues() {
        let (_, before_total) = crate::diag::view();
        let line = r#"{"type":"holo_deck","request_id":"r1"}"#;

        assert!(
            parse_frame(line, &DiagLogSink).is_none(),
            "unknown type must not become a frame"
        );
        assert!(
            parse_frame(
                r#"{"type":"result","request_id":"r2","content":"ok"}"#,
                &DiagLogSink
            )
            .is_some(),
            "known types still parse after an unknown one"
        );

        let (lines, after_total) = crate::diag::view();
        assert_eq!(
            after_total,
            before_total + 1,
            "exactly one diag line for the unknown type"
        );
        let marker = "unknown frame type: holo_deck";
        assert!(
            lines.iter().any(|l| l.text.contains(marker)),
            "diag line must name the unknown tag; got {lines:?}"
        );
    }

    /// A garbage line (no `type` at all) keeps the pre-hardening behavior:
    /// dropped silently, no diag noise.
    #[test]
    fn garbage_line_still_dropped_silently() {
        let (_, before_total) = crate::diag::view();
        assert!(parse_frame("not json at all", &DiagLogSink).is_none());
        let (_, after_total) = crate::diag::view();
        assert_eq!(after_total, before_total, "no diag line for plain garbage");
    }

    /// agent_event lines parse through the reader seam into the dedicated
    /// variant, tolerant of both wire shapes (with/without `name`).
    #[test]
    fn agent_event_lines_parse_through_reader() {
        let started = r#"{"type":"agent_event","request_id":"r1","event":"started","active":2,"total":5,"name":"scout"}"#;
        match parse_frame(started, &DiagLogSink).expect("started frame parses") {
            ServerMessage::AgentEvent {
                request_id,
                event,
                active,
                total,
                name,
                ..
            } => {
                assert_eq!(request_id, "r1");
                assert_eq!(event, AgentEventKind::Started);
                assert_eq!(active, 2);
                assert_eq!(total, 5);
                assert_eq!(name.as_deref(), Some("scout"));
            }
            other => panic!("expected AgentEvent, got {other:?}"),
        }

        let finished =
            r#"{"type":"agent_event","request_id":"r1","event":"finished","active":0,"total":5}"#;
        match parse_frame(finished, &DiagLogSink).expect("finished frame parses") {
            ServerMessage::AgentEvent {
                event,
                active,
                name,
                ..
            } => {
                assert_eq!(event, AgentEventKind::Finished);
                assert_eq!(active, 0);
                assert_eq!(name, None);
            }
            other => panic!("expected AgentEvent, got {other:?}"),
        }
    }

    /// `thread_renamed` lines parse through the reader seam into the
    /// dedicated variant: the type tag is a known frame, not an
    /// unknown-frame diag drop.
    #[test]
    fn thread_renamed_lines_parse_through_reader() {
        let line = r#"{"type":"thread_renamed","thread_id":7,"name":"Road trip plan"}"#;
        match parse_frame(line, &DiagLogSink).expect("thread_renamed frame parses") {
            ServerMessage::ThreadRenamed { thread_id, name } => {
                assert_eq!(thread_id, 7);
                assert_eq!(name, "Road trip plan");
            }
            other => panic!("expected ThreadRenamed, got {other:?}"),
        }
    }

    /// `show_file` lines parse through the reader seam into the dedicated
    /// variant in both wire shapes: the owning `request_id` and the explicit
    /// `null` the backend writes when no request context exists.
    #[test]
    fn show_file_lines_parse_through_reader() {
        let line =
            r#"{"type":"show_file","request_id":"r1","thread_id":7,"path":"/Users/dev/notes.md"}"#;
        match parse_frame(line, &DiagLogSink).expect("show_file frame parses") {
            ServerMessage::ShowFile {
                request_id,
                thread_id,
                path,
            } => {
                assert_eq!(request_id.as_deref(), Some("r1"));
                assert_eq!(thread_id, 7);
                assert_eq!(path, "/Users/dev/notes.md");
            }
            other => panic!("expected ShowFile, got {other:?}"),
        }

        let background =
            r#"{"type":"show_file","request_id":null,"thread_id":7,"path":"/Users/dev/notes.md"}"#;
        match parse_frame(background, &DiagLogSink).expect("request-less show_file parses") {
            ServerMessage::ShowFile {
                request_id,
                thread_id,
                ..
            } => {
                assert_eq!(request_id, None);
                assert_eq!(thread_id, 7);
            }
            other => panic!("expected ShowFile, got {other:?}"),
        }
    }

    /// Non-terminal lifecycle: an `agent_event` frame fans out to the
    /// agent-event channel but must NEVER resolve the request's pending
    /// final-outcome receiver — unlike `result`/`error`, the pending entry
    /// survives the dispatch intact.
    #[tokio::test]
    async fn agent_event_dispatch_never_resolves_pending() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, mut agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, _models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("r1".to_owned(), result_tx);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"agent_event","request_id":"r1","event":"started","active":2,"total":5}"#,
        )
        .expect("agent_event frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(
            state.pending.contains_key("r1"),
            "mid-turn frame must not consume the pending entry"
        );
        assert!(
            result_rx.try_recv().is_err(),
            "final-outcome receiver must stay unresolved"
        );
        let update = agent_rx.try_recv().expect("agent event fanned out");
        assert_eq!(
            update,
            AgentEventUpdate {
                request_id: "r1".to_owned(),
                event: AgentEventKind::Started,
                active: 2,
                total: 5,
                name: None,
                id: None,
            }
        );
    }

    /// Non-terminal lifecycle: a `tool_event` frame fans out to the
    /// tool-event channel (args on start, ok + result_preview on end, each
    /// carried verbatim) but must NEVER resolve the request's pending
    /// final-outcome receiver: the pending entry survives the dispatch.
    #[tokio::test]
    async fn tool_event_dispatch_never_resolves_pending() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, mut tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, _models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("r1".to_owned(), result_tx);

        let start: ServerMessage = serde_json::from_str(
            r#"{"type":"tool_event","request_id":"r1","phase":"start","name":"read_file","args":{"file_path":"/tmp/notes.md"}}"#,
        )
        .expect("tool_event start parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            start,
        )
        .await;

        assert!(
            state.pending.contains_key("r1"),
            "a tool_event frame must not consume the pending entry"
        );
        assert!(
            result_rx.try_recv().is_err(),
            "final-outcome receiver must stay unresolved"
        );
        assert_eq!(
            tool_rx.try_recv().expect("tool event fanned out"),
            ToolEventUpdate {
                request_id: "r1".to_owned(),
                phase: ToolEventPhase::Start,
                name: "read_file".to_owned(),
                args: Some(serde_json::json!({ "file_path": "/tmp/notes.md" })),
                ok: None,
                result_preview: None,
                subagent_name: None,
            }
        );

        let end: ServerMessage = serde_json::from_str(
            r#"{"type":"tool_event","request_id":"r1","phase":"end","name":"read_file","ok":true,"result_preview":"done"}"#,
        )
        .expect("tool_event end parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            end,
        )
        .await;

        assert!(
            state.pending.contains_key("r1"),
            "the end frame is non-terminal too"
        );
        assert_eq!(
            tool_rx.try_recv().expect("tool event fanned out"),
            ToolEventUpdate {
                request_id: "r1".to_owned(),
                phase: ToolEventPhase::End,
                name: "read_file".to_owned(),
                args: None,
                ok: Some(true),
                result_preview: Some("done".to_owned()),
                subagent_name: None,
            }
        );
    }

    /// `agent_event` carries the backend's per-instance `id` through the
    /// fan-out unchanged (two same-named subagents stay distinguishable
    /// downstream); an older backend without one surfaces `None`.
    #[tokio::test]
    async fn agent_event_dispatch_passes_per_instance_id() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, mut agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, _models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"agent_event","request_id":"r1","event":"started","active":1,"total":2,"name":"gpt-example","id":"abc-123"}"#,
        )
        .expect("id-bearing agent_event parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        let update = agent_rx.try_recv().expect("agent event fanned out");
        assert_eq!(update.id.as_deref(), Some("abc-123"));
        assert_eq!(update.name.as_deref(), Some("gpt-example"));
    }

    /// Non-terminal lifecycle: a `message` frame (background continuation
    /// answer) fans out to the background-message channel and must NEVER
    /// resolve any request's pending final-outcome receiver — it carries no
    /// request id at all.
    #[tokio::test]
    async fn background_message_dispatch_never_resolves_pending() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, mut background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, _models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("r1".to_owned(), result_tx);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"message","thread_id":42,"content":"done","model":"gpt-example","provider":"openai","thoughts":"why"}"#,
        )
        .expect("message frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(
            state.pending.contains_key("r1"),
            "request-less frame must not consume the pending entry"
        );
        assert!(
            result_rx.try_recv().is_err(),
            "final-outcome receiver must stay unresolved"
        );
        let update = background_rx
            .try_recv()
            .expect("background message fanned out");
        assert_eq!(
            update,
            BackgroundMessageUpdate {
                thread_id: 42,
                content: "done".to_owned(),
                model: Some("gpt-example".to_owned()),
                provider: Some("openai".to_owned()),
                thoughts: Some("why".to_owned()),
            }
        );
    }

    /// Non-terminal lifecycle: a `cwd_update` frame fans out to the
    /// cwd channel and must NEVER resolve any request's pending
    /// final-outcome receiver — it carries no request id at all.
    #[tokio::test]
    async fn cwd_update_dispatch_never_resolves_pending() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, mut cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, _models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("r1".to_owned(), result_tx);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"cwd_update","thread_id":42,"cwd":"/Users/dev/chibi"}"#,
        )
        .expect("cwd_update frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(
            state.pending.contains_key("r1"),
            "request-less frame must not consume the pending entry"
        );
        assert!(
            result_rx.try_recv().is_err(),
            "final-outcome receiver must stay unresolved"
        );
        let update = cwd_rx.try_recv().expect("cwd update fanned out");
        assert_eq!(
            update,
            CwdUpdateUpdate {
                thread_id: 42,
                cwd: "/Users/dev/chibi".to_owned(),
            }
        );
    }

    /// Non-terminal lifecycle: a `thread_renamed` frame fans out to the
    /// thread-renamed channel and must NEVER resolve any request's pending
    /// final-outcome receiver — it carries no request id at all.
    #[tokio::test]
    async fn thread_renamed_dispatch_never_resolves_pending() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, mut thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, _models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("r1".to_owned(), result_tx);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"thread_renamed","thread_id":42,"name":"Refactor session"}"#,
        )
        .expect("thread_renamed frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(
            state.pending.contains_key("r1"),
            "request-less frame must not consume the pending entry"
        );
        assert!(
            result_rx.try_recv().is_err(),
            "final-outcome receiver must stay unresolved"
        );
        let update = thread_renamed_rx.try_recv().expect("rename fanned out");
        assert_eq!(
            update,
            ThreadRenamedUpdate {
                thread_id: 42,
                name: "Refactor session".to_owned(),
            }
        );
    }

    /// Non-terminal lifecycle: a `show_file` frame fans out to the
    /// show-file channel and must NEVER resolve any request's pending
    /// final-outcome receiver, whether or not it names an owning request id.
    #[tokio::test]
    async fn show_file_dispatch_never_resolves_pending() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        // Subscribed the way `subscribe_show_file` does: the receiver has to
        // be attached before the frame is dispatched.
        let (show_file_tx, _) = broadcast::channel(4);
        let mut show_file_rx = show_file_tx.subscribe();
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, _models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("r1".to_owned(), result_tx);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"show_file","request_id":"r1","thread_id":42,"path":"/Users/dev/notes.md"}"#,
        )
        .expect("show_file frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(
            state.pending.contains_key("r1"),
            "show_file frame must not consume the pending entry"
        );
        assert!(
            result_rx.try_recv().is_err(),
            "final-outcome receiver must stay unresolved"
        );
        let update = show_file_rx.try_recv().expect("show_file fanned out");
        assert_eq!(
            update,
            ShowFileUpdate {
                request_id: Some("r1".to_owned()),
                thread_id: 42,
                path: "/Users/dev/notes.md".to_owned(),
            }
        );

        // A frame outside a request context still fans out, with no owner.
        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"show_file","request_id":null,"thread_id":42,"path":"/Users/dev/plot.png"}"#,
        )
        .expect("request-less show_file frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;
        let update = show_file_rx.try_recv().expect("show_file fanned out");
        assert_eq!(
            update,
            ShowFileUpdate {
                request_id: None,
                thread_id: 42,
                path: "/Users/dev/plot.png".to_owned(),
            }
        );
        assert!(
            state.pending.contains_key("r1"),
            "a request-less frame must not consume the pending entry"
        );
    }

    /// Non-terminal lifecycle: a `delta` frame fans out to the delta
    /// channel and must NEVER resolve the request's pending final-outcome
    /// receiver — the terminal `result` stays authoritative.
    #[tokio::test]
    async fn delta_dispatch_never_resolves_pending() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, mut delta_rx) = broadcast::channel(4);
        let (models_tx, _models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("r1".to_owned(), result_tx);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"delta","request_id":"r1","thread_id":42,"text":"hel"}"#,
        )
        .expect("delta frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(
            state.pending.contains_key("r1"),
            "mid-turn frame must not consume the pending entry"
        );
        assert!(
            result_rx.try_recv().is_err(),
            "final-outcome receiver must stay unresolved"
        );
        let update = delta_rx.try_recv().expect("delta fanned out");
        assert_eq!(
            update,
            DeltaUpdate {
                request_id: "r1".to_owned(),
                thread_id: 42,
                text: "hel".to_owned(),
            }
        );
    }

    /// Global error fan-out (design-doc section 9.4): an `error` frame with
    /// `request_id: null` must be broadcast to the global-error channel
    /// instead of dropped, and must NEVER resolve any request's pending
    /// final-outcome receiver — it carries no request id at all.
    #[tokio::test]
    async fn global_error_dispatch_broadcasts_and_never_resolves_pending() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, _models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, mut global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("r1".to_owned(), result_tx);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"error","request_id":null,"code":"backend_error","message":"overloaded"}"#,
        )
        .expect("global error frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(
            state.pending.contains_key("r1"),
            "global error must not consume the pending entry"
        );
        assert!(
            result_rx.try_recv().is_err(),
            "final-outcome receiver must stay unresolved"
        );
        let update = global_rx.try_recv().expect("global error fanned out");
        assert_eq!(
            update,
            GlobalErrorUpdate {
                code: ErrorCode::BackendError,
                message: "overloaded".to_owned(),
                server_protocol_version: None,
            }
        );
    }

    // -----------------------------------------------------------------------
    // Model selection plumbing
    // -----------------------------------------------------------------------

    /// The optional per-request model override is a builder knob: unset means
    /// "keep the thread's model", set means "answer with this one". The frame
    /// is what the backend sees, so the serialized shape is the contract: the
    /// key is absent when unset (a request without a selection stays exactly
    /// as it was before the field existed) and present when set.
    #[test]
    fn request_frame_carries_the_model_override_only_when_selected() {
        let plain = request_message(
            &RequestArgs::new("r1", 7, "who answers?"),
            "/workspace/root",
        );
        let value = serde_json::to_value(&plain).expect("frame serializes");
        assert_eq!(value["type"], "request");
        assert_eq!(value["workspace_root"], "/workspace/root");
        assert!(
            value.get("model").is_none(),
            "unset model must be omitted, got {value}"
        );

        let selected = request_message(
            &RequestArgs::new("r2", 7, "who answers?").model("gpt-example"),
            "/workspace/root",
        );
        let value = serde_json::to_value(&selected).expect("frame serializes");
        assert_eq!(
            value["model"], "gpt-example",
            "a selected model must reach the wire"
        );

        // The frame round-trips back into the same variant with the override
        // intact (the backend and the fixtures use the same schema).
        let parsed: ClientMessage = serde_json::from_value(value).expect("the frame parses back");
        match parsed {
            ClientMessage::Request { model, .. } => {
                assert_eq!(model.as_deref(), Some("gpt-example"));
            }
            other => panic!("expected Request, got {other:?}"),
        }
    }

    /// Non-terminal lifecycle: a `models_result` frame fans out to the models
    /// channel and never resolves a chat request's pending final-outcome
    /// receiver: the catalog answers the standalone `models` request, whose
    /// correlation entry lives in its own table.
    #[tokio::test]
    async fn models_result_dispatch_never_resolves_pending() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, mut models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("r1".to_owned(), result_tx);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"models_result","request_id":"m1","models":[{"name":"gpt-example","provider":"openai","display_name":"GPT Example","active":true,"image_generation":false}],"default":{"provider":"openai","model":"gpt-example"}}"#,
        )
        .expect("models_result frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(
            state.pending.contains_key("r1"),
            "a catalog answer must not consume a chat request's pending entry"
        );
        assert!(
            result_rx.try_recv().is_err(),
            "final-outcome receiver must stay unresolved"
        );
        let update = models_rx.try_recv().expect("catalog fanned out");
        assert_eq!(update.request_id, "m1");
        assert_eq!(update.models.len(), 1);
        assert_eq!(update.models[0].name, "gpt-example");
        assert!(update.models[0].active);
        assert_eq!(
            update.default,
            Some(DefaultModel {
                provider: "openai".to_owned(),
                model: "gpt-example".to_owned(),
            })
        );
    }

    /// Non-terminal lifecycle: the model catalog answer is a catalog frame,
    /// not a terminal one: a `models_result` whose id was never used as a
    /// request id leaves every pending entry strictly alone (the two id
    /// spaces can never collide, and this pins that the dispatch does not
    /// even try).
    #[tokio::test]
    async fn models_result_dispatch_ignores_a_pending_id_collision() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, mut models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("m1".to_owned(), result_tx);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"models_result","request_id":"m1","models":[],"default":null}"#,
        )
        .expect("models_result frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(
            state.pending.contains_key("m1"),
            "the catalog dispatch must not resolve a chat request"
        );
        assert!(result_rx.try_recv().is_err());
        let update = models_rx.try_recv().expect("catalog fanned out");
        assert!(update.models.is_empty());
        assert_eq!(update.default, None, "a null default parses as absent");
    }

    /// A `models` request whose backend answers with an `error` frame (a
    /// listing outage, say) resolves its own wait with the real error
    /// instead of being dropped until the caller's deadline. The chat-request
    /// `pending` table stays untouched: the error belongs to the models
    /// correlation entry, not to a chat request.
    #[tokio::test]
    async fn models_error_frame_resolves_the_models_wait() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, _models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let (models_tx_out, mut models_rx_out) = oneshot::channel::<ModelsOutcome>();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("r1".to_owned(), result_tx);
        state.models_pending.insert("m1".to_owned(), models_tx_out);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"error","request_id":"m1","code":"request_failed","message":"The model listing is not available right now."}"#,
        )
        .expect("error frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(
            state.models_pending.is_empty(),
            "the models error frame must consume the models correlation entry"
        );
        assert!(
            state.pending.contains_key("r1"),
            "a models error frame is not a chat request's terminal frame"
        );
        assert!(result_rx.try_recv().is_err());
        match models_rx_out.try_recv().expect("the models wait resolved") {
            Err(BackendError::RequestFailed { code, message, .. }) => {
                assert_eq!(code, ErrorCode::RequestFailed);
                assert!(
                    message.contains("model listing is not available"),
                    "the backend's own message travels, got {message}"
                );
            }
            other => panic!("expected the backend's real error, got {other:?}"),
        }
    }

    /// A `models_result` frame resolves the waiting `models` caller with the
    /// catalog through its own correlation entry, and fans the same catalog
    /// out on the broadcast (the UI event path).
    #[tokio::test]
    async fn models_result_frame_resolves_the_models_wait_and_fans_out() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, mut models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (models_tx_out, mut models_rx_out) = oneshot::channel::<ModelsOutcome>();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.models_pending.insert("m1".to_owned(), models_tx_out);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"models_result","request_id":"m1","models":[{"name":"gpt-example","provider":"openai","display_name":"GPT Example","active":true,"image_generation":false}],"default":{"provider":"openai","model":"gpt-example"}}"#,
        )
        .expect("models_result frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(state.models_pending.is_empty());
        match models_rx_out.try_recv().expect("the models wait resolved") {
            Ok(update) => {
                assert_eq!(update.request_id, "m1");
                assert_eq!(update.models.len(), 1);
                assert_eq!(update.models[0].name, "gpt-example");
            }
            Err(err) => panic!("expected the catalog, got {err:?}"),
        }
        let broadcast = models_rx.try_recv().expect("catalog fanned out");
        assert_eq!(broadcast.request_id, "m1");
    }

    // -----------------------------------------------------------------------
    // Opt-in per-request hard deadline (design-doc section 9.1)

    // -----------------------------------------------------------------------
    // Media: attachment frames and the attachments history pair
    // -----------------------------------------------------------------------

    /// A live `attachment` frame fans out to the attachment channel and
    /// leaves the pending entry strictly untouched; both correlation shapes
    /// (request-scoped interactive push and background push with a null
    /// `request_id`) are non-terminal by construction.
    #[tokio::test]
    async fn attachment_frame_fans_out_without_touching_the_lifecycle() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, _models_rx) = broadcast::channel(4);
        let (attachment_tx, mut attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("r1".to_owned(), result_tx);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"attachment","request_id":"r1","thread_id":42,"message_id":null,"kind":"image","mime_type":"image/png","filename":"cover.png","size":1,"source":"file","payload":"/data/media/1/42/u.png","caption":null}"#,
        )
        .expect("attachment frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(
            state.pending.contains_key("r1"),
            "an attachment frame must not consume a chat request's pending entry"
        );
        assert!(result_rx.try_recv().is_err());
        let update = attachment_rx.try_recv().expect("attachment fanned out");
        assert_eq!(update.request_id.as_deref(), Some("r1"));
        assert_eq!(update.thread_id, 42);
        assert_eq!(update.kind, chibi_protocol::AttachmentKind::Image);

        // The background shape (null request_id) rides the same channel.
        let background: ServerMessage = serde_json::from_str(
            r#"{"type":"attachment","request_id":null,"thread_id":7,"message_id":null,"kind":"audio","mime_type":"audio/mpeg","filename":"song.mp3","size":2,"source":"url","payload":"https://example.com/song.mp3","caption":null}"#,
        )
        .expect("background attachment parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            background,
        )
        .await;
        let update = attachment_rx.try_recv().expect("background fanned out");
        assert_eq!(update.request_id, None);
        assert_eq!(update.thread_id, 7);
        assert_eq!(update.kind, chibi_protocol::AttachmentKind::Audio);
    }

    /// An `attachments_result` answer fans out to its own channel correlated
    /// by request id, and never resolves or consumes a chat request's
    /// lifecycle (the two id spaces can never collide by construction).
    #[tokio::test]
    async fn attachments_result_fans_out_without_touching_the_lifecycle() {
        let (status_tx, _status_rx) = broadcast::channel(4);
        let (agent_tx, _agent_rx) = broadcast::channel(4);
        let (tool_tx, _tool_rx) = broadcast::channel(4);
        let (background_tx, _background_rx) = broadcast::channel(4);
        let (cwd_tx, _cwd_rx) = broadcast::channel(4);
        let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
        let (show_file_tx, _show_file_rx) = broadcast::channel(4);
        let (delta_tx, _delta_rx) = broadcast::channel(4);
        let (models_tx, _models_rx) = broadcast::channel(4);
        let (attachment_tx, _attachment_rx) = broadcast::channel(4);
        let (attachments_result_tx, mut attachments_result_rx) = broadcast::channel(4);
        let (global_tx, _global_rx) = broadcast::channel(4);
        let (result_tx, mut result_rx) = oneshot::channel();
        let mut state = ActorState {
            stdin: None,
            reaper: None,
            pending: HashMap::new(),
            models_pending: HashMap::new(),
            broken_reason: None,
        };
        state.pending.insert("ga1".to_owned(), result_tx);

        let frame: ServerMessage = serde_json::from_str(
            r#"{"type":"attachments_result","request_id":"ga1","thread_id":42,"attachments":[{"message_id":101,"role":"assistant","kind":"file","mime_type":"application/pdf","filename":"r.pdf","size":9,"source":"file","payload":"/data/uploads/1/42/u","caption":null}]}"#,
        )
        .expect("attachments_result frame parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            frame,
        )
        .await;

        assert!(
            state.pending.contains_key("ga1"),
            "the history answer must not resolve any pending entry"
        );
        assert!(result_rx.try_recv().is_err());
        let update = attachments_result_rx.try_recv().expect("answer fanned out");
        assert_eq!(update.request_id, "ga1");
        assert_eq!(update.thread_id, 42);
        assert_eq!(update.attachments.len(), 1);
        assert_eq!(update.attachments[0].message_id, Some(101));
        assert_eq!(update.attachments[0].role.as_deref(), Some("assistant"));
    }

    /// `RequestArgs::attachment` registrations ride the request frame's
    /// `attachments` field; an empty list omits the field entirely, keeping
    /// the pre-media wire shape byte-identical.
    #[test]
    fn request_attachments_serialize_only_when_registered() {
        let plain = request_message(&RequestArgs::new("r1", 1, "p"), "/w");
        let line = serde_json::to_string(&plain).expect("serializes");
        let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
        assert!(
            value.get("attachments").is_none(),
            "an attachment-less request must stay byte-identical to the pre-media shape"
        );

        let args = RequestArgs::new("r1", 1, "p").attachment(chibi_protocol::RequestAttachment {
            path: "/data/uploads/1/1/uuid".to_owned(),
            filename: Some("x.pdf".to_owned()),
            mime_type: Some("application/pdf".to_owned()),
            size: Some(123),
            describe_copy: None,
        });
        let with = request_message(&args, "/w");
        let line = serde_json::to_string(&with).expect("serializes");
        let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
        assert_eq!(value["attachments"][0]["path"], "/data/uploads/1/1/uuid");
        assert_eq!(value["attachments"][0]["filename"], "x.pdf");
    }

    // -----------------------------------------------------------------------
    // Opt-in per-request hard deadline (design-doc section 9.1)
    // -----------------------------------------------------------------------

    /// A terminal `result` frame for the deadline tests.
    fn result_frame(request_id: &str, content: &str) -> ServerMessage {
        serde_json::from_str(&format!(
            r#"{{"type":"result","request_id":"{request_id}","content":"{content}"}}"#
        ))
        .expect("result frame parses")
    }

    /// Default behavior: `deadline = None` is a plain await of the real
    /// outcome — no implicit timeout is applied, however late the backend
    /// answers.
    #[tokio::test]
    async fn default_deadline_is_none_so_a_late_outcome_still_arrives() {
        let (tx, rx) = oneshot::channel();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(60)).await;
            let _ = tx.send(Ok(result_frame("r1", "late but real")));
        });

        let started = std::time::Instant::now();
        let outcome = await_terminal_with_deadline(None, "r1", rx, None).await;
        assert!(
            started.elapsed() >= Duration::from_millis(60),
            "no deadline means no cutoff: the await must last as long as the backend takes"
        );
        match outcome {
            Ok(ServerMessage::Result { content, .. }) => assert_eq!(content, "late but real"),
            other => panic!("expected the real result frame, got {other:?}"),
        }
    }

    /// Opt-in behavior: `Some(limit)` bounds the await. A silent backend (the
    /// request stays in flight, its sender alive) must be reported as
    /// [`BackendError::DeadlineExceeded`] carrying the id and the limit, long
    /// before any protocol answer could arrive.
    #[tokio::test]
    async fn opt_in_deadline_reports_deadline_exceeded_for_a_silent_backend() {
        let (_in_flight_tx, rx) = oneshot::channel();
        let started = std::time::Instant::now();
        let outcome =
            await_terminal_with_deadline(None, "slow-1", rx, Some(Duration::from_millis(20))).await;
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "the deadline must win against a request that never answers"
        );
        match outcome {
            Err(BackendError::DeadlineExceeded {
                request_id,
                timeout,
            }) => {
                assert_eq!(request_id, "slow-1");
                assert_eq!(timeout, Duration::from_millis(20));
            }
            other => panic!("expected DeadlineExceeded, got {other:?}"),
        }
    }

    /// An opt-in deadline that has not expired is transparent: the real
    /// terminal outcome passes through unchanged.
    #[tokio::test]
    async fn opt_in_deadline_that_has_not_expired_resolves_the_real_outcome() {
        let (tx, rx) = oneshot::channel();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            let _ = tx.send(Ok(result_frame("r2", "in time")));
        });

        let outcome =
            await_terminal_with_deadline(None, "r2", rx, Some(Duration::from_secs(30))).await;
        match outcome {
            Ok(ServerMessage::Result { content, .. }) => assert_eq!(content, "in time"),
            other => panic!("expected the real result frame, got {other:?}"),
        }
    }

    /// The pre-deadline resolution rule survives both configurations: a sender
    /// dropped without resolving (actor shutdown mid request) is reported as
    /// broken, never as a success and never as a deadline.
    #[tokio::test]
    async fn dropped_sender_resolves_as_broken_with_and_without_a_deadline() {
        for deadline in [None, Some(Duration::from_secs(30))] {
            let (tx, rx) = oneshot::channel::<PipelineResult>();
            drop(tx);
            match await_terminal_with_deadline(None, "r3", rx, deadline).await {
                Err(BackendError::Broken(reason)) => {
                    assert!(reason.contains("actor stopped"), "got {reason}");
                }
                other => panic!("expected Broken for deadline {deadline:?}, got {other:?}"),
            }
        }
    }
}
