use std::collections::HashMap;
use std::sync::Arc;

use chibi_protocol::{ClientMessage, ServerMessage};
use tokio::io::AsyncWriteExt;
use tokio::sync::{broadcast, mpsc, oneshot};

use crate::backend_client::{BackendError, ReapHandle};
use crate::diag_sink::SharedDiagSink;

use super::EVENT_CHANNEL_CAPACITY;
use super::args::{PipelineResult, RequestArgs};
use super::dispatch::{dispatch_frame, handle_reconnect, spawn_reader};
use super::handlers::{
    handle_cancel, handle_get_attachments, handle_get_cwd, handle_models, handle_send,
    handle_shutdown,
};
use super::updates::{
    AgentEventUpdate, AttachmentUpdate, AttachmentsResultUpdate, BackgroundMessageUpdate,
    CwdUpdateUpdate, DeltaUpdate, GlobalErrorUpdate, ModelsOutcome, ModelsResultUpdate,
    ShowFileUpdate, StatusUpdate, ThreadRenamedUpdate, ToolEventUpdate,
};

// ---------------------------------------------------------------------------
// Actor command/event protocol
// ---------------------------------------------------------------------------

pub(crate) enum Command {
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
pub(super) enum ActorEvent {
    Frame(ServerMessage),
    /// Stdout EOF or I/O error; carries a human-readable reason.
    Died(String),
}

/// Static configuration for one pipeline lifetime (survives reconnects).
pub(super) struct ActorConfig {
    pub(super) workspace_root: String,
    pub(super) script_path: String,
    /// Bin dirs prepended to the backend child's PATH (R1-A), surviving
    /// reconnects: a freshly installed `chibi` is usually NOT on the
    /// client's own PATH.
    pub(super) extra_path_dirs: Vec<std::path::PathBuf>,
    /// Injected diagnostics seam (design-doc section 2.2): lifecycle events
    /// (pipe closed, reconnect ok/failed, unknown frame types) go through
    /// the sink instead of a hard `diag` dependency.
    pub(super) diag: SharedDiagSink,
}

/// Everything mutable the actor owns. Single owner ⇒ no locks.
pub(super) struct ActorState {
    pub(crate) stdin: Option<tokio::process::ChildStdin>,
    pub(crate) reaper: Option<ReapHandle>,
    /// Correlation table: request_id → sender half of the final-outcome pair.
    pub(crate) pending: HashMap<String, oneshot::Sender<PipelineResult>>,
    /// Correlation table for `models` requests: request_id → sender half of
    /// the catalog outcome. Kept apart from `pending` so a catalog frame can
    /// never resolve or consume a chat request's final-outcome receiver, yet
    /// an `error` frame carrying the models `request_id` still reaches the
    /// caller that asked instead of being dropped on the floor.
    pub(crate) models_pending: HashMap<String, oneshot::Sender<ModelsOutcome>>,
    pub(crate) broken_reason: Option<String>,
}

pub(super) type PartsTuple = (
    Option<tokio::process::ChildStdin>,
    Option<tokio::io::BufReader<tokio::process::ChildStdout>>,
    ReapHandle,
);

impl ActorState {
    /// Serialize `message` and write it as one JSONL frame (line + `\n` +
    /// flush) to the backend's stdin. On write failure the pipe is treated as
    /// broken (all pending failed) and the I/O error surfaces to the caller.
    pub(super) async fn send_frame(&mut self, message: &ClientMessage) -> Result<(), BackendError> {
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
    pub(super) fn broken_pipe(&mut self, reason: String) {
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
// Actor
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
pub(super) async fn actor_loop(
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
