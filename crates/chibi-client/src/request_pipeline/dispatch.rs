use std::sync::Arc;

use chibi_protocol::ServerMessage;
use tokio::sync::{broadcast, mpsc};

use crate::backend_client::{BackendError, spawn_argv};
use crate::diag_sink::{DiagSink, SharedDiagSink};

use super::actor::{ActorConfig, ActorEvent, ActorState};
use super::backend_path::real_backend_argv;
use super::updates::{
    AgentEventUpdate, AttachmentUpdate, AttachmentsResultUpdate, BackgroundMessageUpdate,
    CwdUpdateUpdate, DeltaUpdate, GlobalErrorUpdate, ModelsResultUpdate, ShowFileUpdate,
    StatusRequestId, StatusUpdate, ThreadRenamedUpdate, ToolEventUpdate,
};

/// `Command::Reconnect`: tear down whatever is left, respawn + re-handshake a
/// fresh backend, replace pipes, start a new reader.
pub(super) async fn handle_reconnect(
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
pub(super) async fn dispatch_frame(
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
            tool_call_id,
            subagent_id,
        } => {
            let _ = tool_tx.send(ToolEventUpdate {
                request_id,
                phase,
                name,
                args,
                ok,
                result_preview,
                subagent_name,
                tool_call_id,
                subagent_id,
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
pub(super) fn parse_frame(line: &str, diag: &dyn DiagSink) -> Option<ServerMessage> {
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
pub(super) fn spawn_reader(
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
