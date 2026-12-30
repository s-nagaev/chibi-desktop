use std::time::Duration;

use chibi_protocol::ClientMessage;
use tokio::sync::oneshot;

use crate::backend_client::BackendError;

use super::RequestPipeline;
use super::SHUTDOWN_BUDGET;
use super::actor::{ActorConfig, ActorState};
use super::args::{PipelineResult, RequestArgs};
use super::updates::ModelsOutcome;

/// Error returned when the actor task itself is gone (e.g. handle used after
/// shutdown).
pub(super) fn actor_gone() -> BackendError {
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

/// `Command::Send`: register the correlation entry and put the request frame
/// on the wire. Broken pipelines resolve the returned receiver immediately;
/// duplicate ids are rejected before any state changes.
pub(super) async fn handle_send(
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
pub(super) fn request_message(args: &RequestArgs, workspace_root: &str) -> ClientMessage {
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
pub(super) async fn handle_cancel(
    state: &mut ActorState,
    request_id: String,
) -> Result<(), BackendError> {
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
pub(super) async fn handle_get_cwd(
    state: &mut ActorState,
    thread_id: i64,
) -> Result<(), BackendError> {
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
pub(super) async fn handle_models(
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
pub(super) async fn handle_get_attachments(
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
pub(super) async fn handle_shutdown(state: &mut ActorState) -> Result<(), BackendError> {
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
