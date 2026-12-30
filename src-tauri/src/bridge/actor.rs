//! The bridge actor: owns the session, the connection state machine and the auto-retry.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use chibi_client::backend::{BackendEvent, MockBackend};
use chibi_client::request_pipeline::{RequestArgs, RequestPipeline};
use serde_json::json;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

use super::answers::{
    ATTACHMENTS_ANSWER_TIMEOUT, MEDIA_UNSUPPORTED, MODELS_ANSWER_TIMEOUT, MODELS_UNSUPPORTED,
    await_attachments_answer, await_models_answer, mock_models_catalog, models_payload,
};
use super::events::{EventSink, wire_thread_id};
use super::pumps::spawn_live_pumps;
use super::state::{BridgeMode, ConnectionState, PublicState, Tables, end_request};
use super::terminal::{TerminalGlue, forward_terminal, link_lost_applies, mock_pump, stall_ticker};
use super::util::{auto_retry_delay, no_nulls, resolved_backend_bin};
use super::wire::{AttachmentWire, ModelsCatalog, ReadyInfo, SendRequestSpec};
use super::{
    BridgeCommand, EVENT_CONNECTION, EVENT_CWD_UPDATE, EVENT_ERROR, EVENT_MODELS, EVENT_READY,
    connection,
};

// ---------------------------------------------------------------------------
// Actor
// ---------------------------------------------------------------------------

/// One live connection: the pipeline handle plus its session pumps.
pub(crate) struct LiveSession {
    pipeline: RequestPipeline,
    pumps: Vec<JoinHandle<()>>,
}

/// One mock session (section 3.5): the `MockBackend`, the shared event
/// channel its spawned replies land on, and the set of client-cancelled
/// ids whose buffered results the pump must swallow.
pub(crate) struct MockSession {
    backend: MockBackend,
    tx: mpsc::Sender<BackendEvent>,
    cancelled: Arc<Mutex<HashSet<String>>>,
    pump: JoinHandle<()>,
}

pub(crate) struct Actor {
    pub(crate) mode: BridgeMode,
    pub(crate) stall_timeout: Duration,
    pub(crate) workspace_root: PathBuf,
    /// Extra backend argv (test seam, see [`BridgeConfig::extra_args`]).
    pub(crate) extra_args: Vec<String>,
    /// Auto-retry budget and backoff base (section 9.3).
    pub(crate) max_auto_retries: u32,
    pub(crate) retry_backoff: Duration,
    /// Auto-retry attempts already spent since the current session was
    /// established; reset by every successful connect.
    pub(crate) auto_retry_attempt: u32,
    /// Session generation, bumped whenever the session is torn down or a
    /// retry armed, so a stale retry timer can never touch a newer session.
    pub(crate) generation: u64,
    /// Identity of the CURRENT live session (bumped by every successful
    /// connect), carried by its pumps so a death notice can be attributed to
    /// the session it came from.
    pub(crate) session_seq: u64,
    /// Pending auto-retry timer; aborted on shutdown and on a manual
    /// reconnect so neither leaves a resurrection scheduled behind it.
    pub(crate) retry_timer: Option<JoinHandle<()>>,
    pub(crate) sink: Arc<dyn EventSink>,
    pub(crate) public: Arc<RwLock<PublicState>>,
    pub(crate) tables: Arc<Tables>,
    pub(crate) live: Option<LiveSession>,
    pub(crate) mock: Option<MockSession>,
    /// Sender of the actor's own command channel: the live disconnect pump
    /// reports link-loss back through it.
    pub(crate) self_tx: mpsc::Sender<BridgeCommand>,
    pub(crate) cmd_rx: mpsc::Receiver<BridgeCommand>,
}

impl Actor {
    pub(crate) fn set_connection(&self, state: &str, detail: Option<String>) {
        {
            let mut guard = self.public.write().unwrap();
            guard.connection = ConnectionState {
                state: state.to_owned(),
                detail: detail.clone(),
                mock: self.mode == BridgeMode::Mock,
            };
        }
        self.sink.emit(
            EVENT_CONNECTION,
            no_nulls(json!({ "state": state, "detail": detail })),
        );
    }

    pub(crate) fn publish_ready(&self, ready: Option<ReadyInfo>) {
        if let Some(info) = &ready {
            self.sink.emit(
                EVENT_READY,
                no_nulls(json!({
                    "serverVersion": info.server_version,
                    "protocolVersion": info.protocol_version,
                    "commands": info.commands,
                    "models": info.models,
                    "subagents": info.subagents,
                    "toolEvents": info.tool_events,
                    "media": info.media,
                })),
            );
        }
        self.public.write().unwrap().ready = ready;
    }

    /// Tear down the current live session (graceful when `graceful`: send
    /// the shutdown frame and reap within the 5 s budget; on link-loss the
    /// child is already dead and a plain drop suffices). Pumps are aborted and
    /// the correlation tables cleared either way; the graceful path's outcome
    /// is reported, so `shutdown_backend` can tell the UI that the child had to
    /// be killed (section 5.3).
    async fn drop_live(&mut self, graceful: bool) -> Result<(), String> {
        let mut outcome = Ok(());
        if let Some(session) = self.live.take() {
            if graceful && let Err(e) = session.pipeline.shutdown().await {
                chibi_client::diag::append_client_event(format!("bridge shutdown: {e}"));
                outcome = Err(e.to_string());
            }
            for pump in session.pumps {
                pump.abort();
            }
        }
        self.tables.clear();
        outcome
    }

    /// Fresh live connect (used by launch and by every reconnect, section
    /// 9.3). The resolved backend binary's parent directory is prepended
    /// to the child's PATH (§5.2) — also on reconnect, the fix the TUI's
    /// reconnect path lacked. Re-establishing the session is the whole point
    /// of this path: a fresh handshake, the freshly advertised command set
    /// (`publish_ready`) and a complete set of pumps subscribed to the NEW
    /// pipeline's broadcasts — including the global-error and disconnect
    /// broadcasts, whose subscriptions die with the old session.
    async fn connect_live(&mut self, connecting_state: &str) -> Result<ReadyInfo, String> {
        self.set_connection(connecting_state, None);
        let bin_dir = resolved_backend_bin().and_then(|p| p.parent().map(Path::to_path_buf));
        let pipeline = RequestPipeline::connect_with_bin_dir(
            &self.workspace_root,
            64,
            &self.extra_args,
            bin_dir.as_deref(),
        )
        .await;
        match pipeline {
            Ok(pipeline) => {
                let ready = ReadyInfo {
                    server_version: pipeline.server_version().map(str::to_owned),
                    protocol_version: 1,
                    commands: pipeline.commands().to_vec(),
                    models: pipeline.models_capability(),
                    subagents: true,
                    tool_events: true,
                    media: pipeline.media_capability(),
                };
                let cmd_tx = self.self_tx.clone();
                self.session_seq += 1;
                let pumps = spawn_live_pumps(
                    &pipeline,
                    Arc::clone(&self.sink),
                    Arc::clone(&self.tables),
                    cmd_tx,
                    self.session_seq,
                );
                self.live = Some(LiveSession { pipeline, pumps });
                // A live session clears the retry budget (section 9.3): the
                // next unexpected death starts counting from attempt 1 again.
                self.auto_retry_attempt = 0;
                self.publish_ready(Some(ready.clone()));
                self.set_connection(connection::CONNECTED, None);
                Ok(ready)
            }
            Err(e) => {
                let message = e.to_string();
                self.set_connection(connection::DISCONNECTED, Some(message.clone()));
                Err(message)
            }
        }
    }

    /// Drop any armed auto-retry: a shutdown or a manual reconnect must not
    /// leave a resurrection scheduled behind it. Bumping the generation makes
    /// a tick that is already queued in the command channel a no-op.
    fn cancel_auto_retry(&mut self) {
        self.generation += 1;
        self.auto_retry_attempt = 0;
        if let Some(timer) = self.retry_timer.take() {
            timer.abort();
        }
    }

    /// Bounded auto-retry after an unexpected death (section 9.3): arm the
    /// next attempt with exponential backoff and report it as a
    /// `backend://connection` event in state `reconnecting`, whose string
    /// `detail` carries the attempt number and the delay; once the budget is
    /// spent, settle on the terminal `disconnected` naming the last failure.
    /// `reason` is the latest failure (link loss or a failed attempt), so the
    /// event stream always explains why the bridge is trying again.
    pub(crate) fn auto_retry_or_exhaust(&mut self, reason: &str) {
        if self.mode != BridgeMode::Live || self.max_auto_retries == 0 {
            return;
        }
        let attempt = self.auto_retry_attempt + 1;
        if attempt > self.max_auto_retries {
            self.auto_retry_attempt = 0;
            self.set_connection(
                connection::DISCONNECTED,
                Some(format!(
                    "auto-retry exhausted after {} attempt(s): {reason}",
                    self.max_auto_retries
                )),
            );
            return;
        }
        self.generation += 1;
        let generation = self.generation;
        let delay = auto_retry_delay(attempt, self.retry_backoff);
        self.set_connection(
            connection::RECONNECTING,
            Some(format!(
                "auto-retry {attempt}/{} in {} ms: {reason}",
                self.max_auto_retries,
                delay.as_millis()
            )),
        );
        let tx = self.self_tx.clone();
        let timer = tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let _ = tx
                .send(BridgeCommand::AutoRetry {
                    attempt,
                    generation,
                })
                .await;
        });
        if let Some(previous) = self.retry_timer.replace(timer) {
            previous.abort();
        }
    }

    /// One scheduled auto-retry tick (section 9.3): a fresh connect; on
    /// failure either arm the next attempt or report exhaustion. A stale tick
    /// (the generation moved on, the mode changed, or a session is already
    /// up) is ignored.
    async fn handle_auto_retry(&mut self, attempt: u32, generation: u64) {
        if self.mode != BridgeMode::Live || generation != self.generation || self.live.is_some() {
            return;
        }
        self.auto_retry_attempt = attempt;
        if let Err(e) = self.connect_live(connection::RECONNECTING).await {
            self.auto_retry_or_exhaust(&e);
        }
    }

    /// Boot the mock session (section 3.5): canned queued/running/result
    /// events on the same event contract, no process, no filesystem.
    pub(crate) fn start_mock(&mut self) {
        self.set_connection(connection::CONNECTING, None);
        let (tx, rx) = mpsc::channel(64);
        let cancelled = Arc::new(Mutex::new(HashSet::new()));
        let pump = tokio::spawn(mock_pump(
            rx,
            Arc::clone(&self.sink),
            Arc::clone(&self.tables),
            Arc::clone(&cancelled),
        ));
        self.mock = Some(MockSession {
            backend: MockBackend::new(),
            tx,
            cancelled,
            pump,
        });
        self.publish_ready(Some(ReadyInfo {
            server_version: Some("chibi-desktop-mock".to_owned()),
            protocol_version: 1,
            commands: Vec::new(),
            // The mock session answers `list_models` from a canned catalog, so
            // it advertises the capability the live path reads from the ready
            // frame: the selector behaves identically in `--mock` mode.
            models: true,
            // Mirror the live path's opt-in so the subagent panel gate is
            // exercised in `--mock` mode too.
            subagents: true,
            // Mirror the live tool-event opt-in so the tool-call UI gate is
            // exercised in `--mock` mode too.
            tool_events: true,
            // The mock session answers `get_attachments` with an empty
            // history and emits no attachment events, so it advertises the
            // capability the live path reads from the ready frame: the
            // media-affordance gate behaves identically in `--mock` mode.
            media: true,
        }));
        self.set_connection(connection::CONNECTED, None);
    }

    pub(crate) fn drop_mock(&mut self, detail: &str) {
        if let Some(session) = self.mock.take() {
            session.pump.abort();
        }
        self.tables.clear();
        self.publish_ready(None);
        self.set_connection(connection::DISCONNECTED, Some(detail.to_owned()));
    }

    pub(crate) async fn handle_send(
        &mut self,
        spec: SendRequestSpec,
        deadline: Option<Duration>,
        reply: oneshot::Sender<Result<String, String>>,
    ) {
        let SendRequestSpec {
            prompt,
            thread_id,
            workspace_root,
            editor_context,
            model,
            attachments,
        } = spec;
        // Backend contract (8aa13ed): an empty prompt is only an error when no
        // attachments ride along, so an attachment-only turn is valid.
        let has_attachments = attachments
            .as_ref()
            .is_some_and(|entries| !entries.is_empty());
        if prompt.trim().is_empty() && !has_attachments {
            let _ = reply.send(Err("prompt must not be empty".to_owned()));
            return;
        }
        if thread_id.trim().is_empty() {
            let _ = reply.send(Err("threadId must not be empty".to_owned()));
            return;
        }
        if let Some(limit) = deadline
            && limit.is_zero()
        {
            let _ = reply.send(Err("deadline must be greater than zero".to_owned()));
            return;
        }
        // Per-request workspace root (section 3.3): a changed root needs a
        // fresh connection (the root lives in the pipeline's configuration
        // and travels inside every request frame from there).
        if let Some(root) = workspace_root
            .filter(|r| !r.trim().is_empty() && Path::new(r) != self.workspace_root.as_path())
        {
            self.workspace_root = PathBuf::from(root);
            if self.mode == BridgeMode::Live {
                let _ = self.drop_live(true).await;
                if self.connect_live(connection::RECONNECTING).await.is_err() {
                    let _ = reply.send(Err("backend not connected".to_owned()));
                    return;
                }
            }
        }
        let request_id = uuid::Uuid::new_v4().to_string();
        let registered = match self.mode {
            BridgeMode::Mock => match self.mock.as_mut() {
                Some(session) => {
                    self.tables.register(&request_id, &thread_id);
                    session
                        .backend
                        .submit_as(request_id.clone(), prompt, session.tx.clone());
                    true
                }
                None => false,
            },
            BridgeMode::Live => match self.live.as_ref() {
                Some(session) => {
                    let mut args =
                        RequestArgs::new(request_id.clone(), wire_thread_id(&thread_id), prompt);
                    if let Some(selected) = model {
                        args = args.model(selected);
                    }
                    for spec in attachments.into_iter().flatten() {
                        args = args.attachment(chibi_protocol::RequestAttachment::from(spec));
                    }
                    if let Some(ctx) = editor_context {
                        if let Some(file) = ctx.active_file {
                            args = args.active_file(file);
                        }
                        if let Some(language) = ctx.language_id {
                            args = args.language_id(language);
                        }
                        if let Some(cursor) = ctx.cursor_position {
                            args = args.cursor_position(chibi_protocol::CursorPosition {
                                line: cursor.line,
                                character: cursor.character,
                            });
                        }
                        if let Some(sel) = ctx.selection {
                            args = args.selection(chibi_protocol::Selection {
                                start_line: sel.start_line,
                                end_line: sel.end_line,
                                text: sel.text,
                            });
                        }
                    }
                    self.tables.register(&request_id, &thread_id);
                    match session.pipeline.send_request(args).await {
                        Ok(result_rx) => {
                            tokio::spawn(forward_terminal(TerminalGlue {
                                request_id: request_id.clone(),
                                thread_id,
                                result_rx,
                                deadline,
                                // Only an armed deadline ever cancels, so the
                                // clone is only kept when one is requested.
                                pipeline: deadline.map(|_| session.pipeline.clone()),
                                sink: Arc::clone(&self.sink),
                                tables: Arc::clone(&self.tables),
                            }));
                            true
                        }
                        Err(e) => {
                            self.tables.forget_request(&request_id);
                            let _ = reply.send(Err(e.to_string()));
                            return;
                        }
                    }
                }
                None => false,
            },
        };
        if !registered {
            let _ = reply.send(Err("backend not connected".to_owned()));
        } else {
            let _ = reply.send(Ok(request_id));
        }
    }

    async fn handle_cancel(
        &mut self,
        request_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    ) {
        let result = match self.mode {
            BridgeMode::Mock => match self.mock.as_ref() {
                Some(session) => {
                    let thread = self.tables.thread_of(&request_id);
                    if let Some(thread) = thread {
                        session.cancelled.lock().unwrap().insert(request_id.clone());
                        end_request(self.sink.as_ref(), &self.tables, &request_id);
                        self.sink.emit(
                            EVENT_ERROR,
                            json!({
                                "requestId": request_id,
                                "threadId": thread,
                                "code": "cancelled",
                                "message": "Request cancelled.",
                            }),
                        );
                        Ok(())
                    } else {
                        Err(format!("unknown request id: {request_id}"))
                    }
                }
                None => Err("backend not connected".to_owned()),
            },
            BridgeMode::Live => match self.live.as_ref() {
                Some(session) => session
                    .pipeline
                    .cancel(&request_id)
                    .await
                    .map_err(|e| e.to_string()),
                None => Err("backend not connected".to_owned()),
            },
        };
        let _ = reply.send(result);
    }

    async fn handle_get_cwd(
        &mut self,
        thread_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    ) {
        let result = match self.mode {
            BridgeMode::Mock => {
                // No backend to ask: answer with the mock workspace root on
                // the same event contract.
                self.sink.emit(
                    EVENT_CWD_UPDATE,
                    json!({
                        "threadId": thread_id,
                        "cwd": self.workspace_root.display().to_string(),
                    }),
                );
                Ok(())
            }
            BridgeMode::Live => match self.live.as_ref() {
                Some(session) => session
                    .pipeline
                    .get_cwd(wire_thread_id(&thread_id))
                    .await
                    .map_err(|e| e.to_string()),
                None => Err("backend not connected".to_owned()),
            },
        };
        let _ = reply.send(result);
    }

    /// `list_models` (model selector): capability-gated structured model
    /// catalog.
    ///
    /// Live: a session whose ready frame did not advertise
    /// `capabilities.models` is refused locally: the backend rejects message
    /// types it never advertised with an error frame, so sending the request
    /// anyway would only produce noise. Otherwise the `models` frame goes out
    /// and this waits, bounded by [`MODELS_ANSWER_TIMEOUT`], for the outcome
    /// correlated to the request id it minted: the `models_result` catalog or
    /// the backend's own `error` frame for that request. The catalog also
    /// reaches the UI as the `backend://models` event.
    ///
    /// Mock: no process exists, so the canned catalog is emitted on the same
    /// event contract and returned directly.
    async fn handle_list_models(
        &mut self,
        thread_id: Option<String>,
        reply: oneshot::Sender<Result<ModelsCatalog, String>>,
    ) {
        let result = match self.mode {
            BridgeMode::Mock => {
                let catalog = mock_models_catalog();
                self.sink.emit(EVENT_MODELS, models_payload(&catalog));
                Ok(catalog)
            }
            BridgeMode::Live => match self.live.as_ref() {
                Some(session) => {
                    if !session.pipeline.models_capability() {
                        Err(MODELS_UNSUPPORTED.to_owned())
                    } else {
                        // The pipeline registers the request's correlation
                        // entry BEFORE the frame goes out, so the outcome
                        // receiver it hands back is the one answer this call
                        // waits for: a `models_result` catalog OR the
                        // backend's own `error` frame for this request id.
                        let request_id = uuid::Uuid::new_v4().to_string();
                        // The wire thread id is derived from the frontend UUID,
                        // exactly like every other request-scoped frame.
                        let wire_thread_id = thread_id.as_deref().map(wire_thread_id);
                        match session
                            .pipeline
                            .request_models(request_id, wire_thread_id)
                            .await
                        {
                            Ok(outcome) => {
                                await_models_answer(outcome, MODELS_ANSWER_TIMEOUT).await
                            }
                            Err(e) => Err(e.to_string()),
                        }
                    }
                }
                None => Err("backend not connected".to_owned()),
            },
        };
        let _ = reply.send(result);
    }

    /// `get_attachments` (media history recovery): capability-gated.
    ///
    /// Live: a session whose ready frame did not advertise
    /// `capabilities.media` is refused locally (the backend answers unknown
    /// message types with an error frame). Otherwise the `get_attachments`
    /// frame goes out and this waits, bounded by [`ATTACHMENTS_ANSWER_TIMEOUT`],
    /// for the `attachments_result` correlated to the minted request id.
    ///
    /// Mock: no process exists, so the answer is an empty history (the mock
    /// session records no attachments).
    async fn handle_get_attachments(
        &mut self,
        thread_id: String,
        reply: oneshot::Sender<Result<Vec<AttachmentWire>, String>>,
    ) {
        let result = match self.mode {
            BridgeMode::Mock => Ok(Vec::new()),
            BridgeMode::Live => match self.live.as_ref() {
                Some(session) => {
                    if !session.pipeline.media_capability() {
                        Err(MEDIA_UNSUPPORTED.to_owned())
                    } else {
                        // Subscribe BEFORE sending (subscribe-before-send
                        // rule of the session pumps, same as list_models).
                        let mut rx = session.pipeline.subscribe_attachments_results();
                        let request_id = uuid::Uuid::new_v4().to_string();
                        match session
                            .pipeline
                            .request_attachments(request_id.clone(), wire_thread_id(&thread_id))
                            .await
                        {
                            Ok(()) => {
                                await_attachments_answer(
                                    &mut rx,
                                    &request_id,
                                    &thread_id,
                                    ATTACHMENTS_ANSWER_TIMEOUT,
                                )
                                .await
                            }
                            Err(e) => Err(e.to_string()),
                        }
                    }
                }
                None => Err("backend not connected".to_owned()),
            },
        };
        let _ = reply.send(result);
    }

    async fn handle_shutdown(&mut self, reply: oneshot::Sender<Result<(), String>>) {
        // A deliberate shutdown ends the story: no auto-retry may follow.
        self.cancel_auto_retry();
        let result = match self.mode {
            BridgeMode::Mock => {
                self.drop_mock("shutdown");
                Ok(())
            }
            BridgeMode::Live => {
                if self.live.is_none() {
                    Err("backend not connected".to_owned())
                } else {
                    let outcome = self.drop_live(true).await;
                    self.publish_ready(None);
                    self.set_connection(connection::DISCONNECTED, Some("shutdown".to_owned()));
                    outcome
                }
            }
        };
        let _ = reply.send(result);
    }

    async fn handle_reconnect(&mut self, reply: oneshot::Sender<Result<(), String>>) {
        // A manual reconnect supersedes any scheduled auto-retry: the user's
        // intent replaces the automatic one, and a stale timer must not open a
        // second backend behind this fresh session.
        self.cancel_auto_retry();
        let result = match self.mode {
            BridgeMode::Mock => {
                self.drop_mock("reconnect");
                self.start_mock();
                Ok(())
            }
            BridgeMode::Live => {
                // A reconnect tears the old connection down first; a shutdown
                // failure there is diagnostics-only, the fresh connect decides
                // the result.
                if let Err(e) = self.drop_live(true).await {
                    chibi_client::diag::append_client_event(format!(
                        "bridge reconnect: old session shutdown failed: {e}"
                    ));
                }
                match self.connect_live(connection::RECONNECTING).await {
                    Ok(_) => Ok(()),
                    Err(e) => Err(e),
                }
            }
        };
        let _ = reply.send(result);
    }

    /// Link-lost (section 9.4): the live reader died. Pending requests were
    /// already resolved as lost by the pipeline's broken-pipe path (their
    /// glue tasks emit `backend://error`); the bridge drops the dead session,
    /// flips the connection state machine to `disconnected`, and then tries a
    /// bounded auto-retry (section 9.3: a few attempts with exponential
    /// backoff, each one reported as a `reconnecting` connection event).
    ///
    /// The notice is only honored for the session it came from: a pump of a
    /// connection the bridge has already replaced must not tear down its
    /// successor.
    async fn handle_link_lost(&mut self, reason: String, session: u64) {
        if !link_lost_applies(session, self.session_seq, self.live.is_some()) {
            chibi_client::diag::append_client_event(format!(
                "bridge: ignoring link-lost notice from session {session}: {reason}"
            ));
            return;
        }
        // The child is already dead: no graceful reap, just teardown.
        let _ = self.drop_live(false).await;
        self.publish_ready(None);
        self.set_connection(connection::DISCONNECTED, Some(reason.clone()));
        self.auto_retry_or_exhaust(&reason);
    }
}

pub(crate) async fn run_actor(mut actor: Actor) {
    // First connect (mock boot or live spawn+handshake) before serving
    // commands, so a racing send_request never races the handshake.
    match actor.mode {
        BridgeMode::Live => {
            if let Err(e) = actor.connect_live(connection::CONNECTING).await {
                chibi_client::diag::append_client_event(format!("bridge connect failed: {e}"));
            }
        }
        BridgeMode::Mock => actor.start_mock(),
    }

    // Stall ticker (section 9.1): one watcher for all in-flight requests.
    let ticker = tokio::spawn(stall_ticker(
        Arc::clone(&actor.tables),
        Arc::clone(&actor.sink),
        actor.stall_timeout,
    ));

    while let Some(cmd) = actor.cmd_rx.recv().await {
        match cmd {
            BridgeCommand::Send {
                spec,
                deadline,
                reply,
            } => {
                actor.handle_send(*spec, deadline, reply).await;
            }
            BridgeCommand::Cancel { request_id, reply } => {
                actor.handle_cancel(request_id, reply).await;
            }
            BridgeCommand::GetCwd { thread_id, reply } => {
                actor.handle_get_cwd(thread_id, reply).await;
            }
            BridgeCommand::ListModels { thread_id, reply } => {
                actor.handle_list_models(thread_id, reply).await;
            }
            BridgeCommand::GetAttachments { thread_id, reply } => {
                actor.handle_get_attachments(thread_id, reply).await;
            }
            BridgeCommand::Shutdown { reply } => {
                actor.handle_shutdown(reply).await;
            }
            BridgeCommand::Reconnect { reply } => {
                actor.handle_reconnect(reply).await;
            }
            BridgeCommand::LinkLost { reason, session } => {
                actor.handle_link_lost(reason, session).await;
            }
            BridgeCommand::AutoRetry {
                attempt,
                generation,
            } => {
                actor.handle_auto_retry(attempt, generation).await;
            }
        }
    }
    actor.cancel_auto_retry();
    ticker.abort();
}
