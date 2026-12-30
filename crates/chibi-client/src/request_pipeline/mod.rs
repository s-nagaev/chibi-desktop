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

mod actor;
mod args;
mod backend_path;
mod dispatch;
mod handlers;
#[cfg(test)]
mod tests;
mod updates;

pub(crate) use args::PipelineResult;
pub use args::RequestArgs;
pub use handlers::await_terminal_with_deadline;
pub use updates::{
    AgentEventUpdate, AttachmentUpdate, AttachmentsResultUpdate, BackgroundMessageUpdate,
    CwdUpdateUpdate, DeltaUpdate, GlobalErrorUpdate, ModelsOutcome, ModelsResultUpdate,
    ShowFileUpdate, StatusRequestId, StatusUpdate, ThreadRenamedUpdate, ToolEventUpdate,
};

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chibi_protocol::Capabilities;
use tokio::sync::{broadcast, mpsc, oneshot};

use crate::backend_client::{BackendError, spawn_argv};
use crate::diag_sink::{DiagLogSink, SharedDiagSink};

use actor::{ActorConfig, Command, actor_loop};
use backend_path::real_backend_spawn;
use handlers::actor_gone;

/// How long [`Command::Shutdown`] waits for the backend to exit gracefully
/// before escalating to kill. Same budget as the raw client.
const SHUTDOWN_BUDGET: Duration = Duration::from_secs(5);

/// Capacity of the internal actor-event queue (frames from the reader +
/// death notices). Deep enough that a chatty backend never blocks the reader.
const EVENT_CHANNEL_CAPACITY: usize = 256;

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
