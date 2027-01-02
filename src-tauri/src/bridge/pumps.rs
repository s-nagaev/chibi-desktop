//! Session-scoped broadcast pumps: pipeline updates become `backend://*` events.

use std::sync::Arc;

use chibi_client::request_pipeline::RequestPipeline;
use serde_json::json;
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;

use super::answers::models_payload;
use super::events::EventSink;
use super::state::{Tables, clear_stalled_advisory};
use super::util::{agent_kind_str, error_code_str, no_nulls};
use super::wire::{AttachmentWire, ModelsCatalog};
use super::{
    BridgeCommand, EVENT_AGENT_EVENT, EVENT_ATTACHMENT, EVENT_BACKEND_ERROR, EVENT_CWD_UPDATE,
    EVENT_DELTA, EVENT_MESSAGE, EVENT_MODELS, EVENT_SHOW_FILE, EVENT_STATUS, EVENT_THREAD_RENAMED,
    EVENT_TOOL_EVENT,
};

// ---------------------------------------------------------------------------
// Live session pumps
// ---------------------------------------------------------------------------

/// Spawn the session-scoped broadcast pumps. They subscribe before any
/// request can be sent (the pipeline handle exists, the bridge actor has
/// not returned from `connect_live` yet), making the TUI's
/// subscribe-before-send glue rule structural. Returns the pump handles so
/// a reconnect/shutdown can abort exactly the dead connection's pumps.
pub(crate) fn spawn_live_pumps(
    pipeline: &RequestPipeline,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
    cmd_tx: mpsc::Sender<BridgeCommand>,
    session: u64,
) -> Vec<JoinHandle<()>> {
    vec![
        status_pump(pipeline.subscribe_status(), sink.clone(), tables.clone()),
        delta_pump(pipeline.subscribe_deltas(), sink.clone(), tables.clone()),
        agent_pump(
            pipeline.subscribe_agent_events(),
            sink.clone(),
            tables.clone(),
        ),
        tool_pump(
            pipeline.subscribe_tool_events(),
            sink.clone(),
            tables.clone(),
        ),
        message_pump(
            pipeline.subscribe_background_messages(),
            sink.clone(),
            tables.clone(),
        ),
        cwd_pump(
            pipeline.subscribe_cwd_updates(),
            sink.clone(),
            tables.clone(),
        ),
        thread_renamed_pump(
            pipeline.subscribe_thread_renamed(),
            sink.clone(),
            tables.clone(),
        ),
        show_file_pump(pipeline.subscribe_show_file(), sink.clone(), tables.clone()),
        models_pump(pipeline.subscribe_models(), sink.clone()),
        attachment_pump(
            pipeline.subscribe_attachments(),
            sink.clone(),
            tables.clone(),
        ),
        global_error_pump(pipeline.subscribe_global_errors(), sink),
        disconnect_pump(pipeline.subscribe_disconnects(), cmd_tx, session),
    ]
}

/// Status frames carry only `request_id`; the bridge annotates the thread
/// UUID from its table (section 3.1). Unknown ids cannot be routed and are
/// skipped with a diagnostics trace.
pub(crate) fn status_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::StatusUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    let request_id = update.request_id.0.clone();
                    if tables.note_activity(&request_id) {
                        clear_stalled_advisory(sink.as_ref(), &tables);
                    }
                    let Some(thread_id) = tables.thread_of(&request_id) else {
                        chibi_client::diag::append_client_event(format!(
                            "status for unroutable request {request_id} dropped"
                        ));
                        continue;
                    };
                    sink.emit(
                        EVENT_STATUS,
                        json!({
                            "requestId": request_id,
                            "threadId": thread_id,
                            "state": update.state.as_str(),
                        }),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Delta frames carry the wire `thread_id`; the bridge normalizes it to the
/// thread UUID (section 3.2).
fn delta_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::DeltaUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    if tables.note_activity(&update.request_id) {
                        clear_stalled_advisory(sink.as_ref(), &tables);
                    }
                    let Some(thread_id) = tables
                        .thread_by_wire(update.thread_id)
                        .or_else(|| tables.thread_of(&update.request_id))
                    else {
                        chibi_client::diag::append_client_event(format!(
                            "delta for unroutable request {} dropped",
                            update.request_id
                        ));
                        continue;
                    };
                    sink.emit(
                        EVENT_DELTA,
                        json!({
                            "requestId": update.request_id,
                            "threadId": thread_id,
                            "text": update.text,
                        }),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Agent-event frames carry only `request_id` (section 8.1 feeds the
/// subagent panel). The backend's per-instance `id` (absent from older
/// backends) is forwarded as-is so the panel can tell two same-named
/// concurrent subagents apart.
pub(crate) fn agent_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::AgentEventUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    if tables.note_activity(&update.request_id) {
                        clear_stalled_advisory(sink.as_ref(), &tables);
                    }
                    let Some(thread_id) = tables.thread_of(&update.request_id) else {
                        chibi_client::diag::append_client_event(format!(
                            "agent_event for unroutable request {} dropped",
                            update.request_id
                        ));
                        continue;
                    };
                    sink.emit(
                        EVENT_AGENT_EVENT,
                        no_nulls(json!({
                            "requestId": update.request_id,
                            "threadId": thread_id,
                            "event": agent_kind_str(update.event),
                            "active": update.active,
                            "total": update.total,
                            "name": update.name,
                            "id": update.id,
                        })),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Tool-event frames carry only `request_id`; the bridge annotates the thread
/// UUID from its table (like `status_pump`). Unknown ids cannot be routed and
/// are skipped with a diagnostics trace. `args`/`ok`/`result_preview` travel
/// verbatim (the backend already capped `args`/`result_preview` at 2000
/// chars); `toolCallId` is the stable per-call id pairing the start and end
/// frames and `subagentId` attributes a call issued inside a subagent
/// instance to it. `null` optionals are stripped by `no_nulls`, so a
/// delegation frame's `subagentName`, a parent-level frame's `subagentId` and
/// a legacy backend's absent `toolCallId` are absent on the wire rather than
/// null.
pub(crate) fn tool_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::ToolEventUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    if tables.note_activity(&update.request_id) {
                        clear_stalled_advisory(sink.as_ref(), &tables);
                    }
                    let Some(thread_id) = tables.thread_of(&update.request_id) else {
                        chibi_client::diag::append_client_event(format!(
                            "tool_event for unroutable request {} dropped",
                            update.request_id
                        ));
                        continue;
                    };
                    sink.emit(
                        EVENT_TOOL_EVENT,
                        no_nulls(json!({
                            "requestId": update.request_id,
                            "threadId": thread_id,
                            "phase": update.phase.as_str(),
                            "name": update.name,
                            "args": update.args,
                            "ok": update.ok,
                            "resultPreview": update.result_preview,
                            "subagentName": update.subagent_name,
                            "toolCallId": update.tool_call_id,
                            "subagentId": update.subagent_id,
                        })),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Background continuation answers are thread-scoped (no request id); a
/// wire id this session never minted (e.g. a scheduler delivery for an
/// earlier app run) is forwarded without a threadId so the UI can park it.
fn message_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::BackgroundMessageUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    let thread_id = tables.thread_by_wire(update.thread_id);
                    sink.emit(
                        EVENT_MESSAGE,
                        no_nulls(json!({
                            "threadId": thread_id,
                            "content": update.content,
                            "model": update.model,
                            "provider": update.provider,
                            "thoughts": update.thoughts,
                        })),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Effective-cwd updates are thread-scoped like background messages.
pub(crate) fn cwd_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::CwdUpdateUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    let thread_id = tables.thread_by_wire(update.thread_id);
                    sink.emit(
                        EVENT_CWD_UPDATE,
                        no_nulls(json!({
                            "threadId": thread_id,
                            "cwd": update.cwd,
                        })),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Agent-initiated renames arrive as `thread_renamed` frames keyed by the
/// backend's wire thread id, with no request to correlate. The submit-time
/// reverse table resolves the local thread UUID; an unresolvable wire id gets
/// a diagnostics trace and the frame is dropped — a `threadId: null` rename
/// would poison the frontend title override (design decision 1, a deliberate
/// deviation from `cwd_pump`'s null-forwarding).
pub(crate) fn thread_renamed_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::ThreadRenamedUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    let Some(thread_id) = tables.thread_by_wire(update.thread_id) else {
                        chibi_client::diag::append_client_event(format!(
                            "thread_renamed for unknown wire id {} dropped",
                            update.thread_id
                        ));
                        continue;
                    };
                    sink.emit(
                        EVENT_THREAD_RENAMED,
                        json!({
                            "threadId": thread_id,
                            "name": update.name,
                        }),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// The `show_file` tool arrives as a `show_file` frame keyed by the backend's
/// wire thread id, like a rename: there is no request to correlate, and the
/// payload only tells the client which file to display. The submit-time
/// reverse table resolves the local thread UUID; an unresolvable wire id gets
/// a diagnostics trace and the frame is dropped, exactly like a rename: the
/// event never reaches the webview without a thread to display it on. The
/// pump only routes: approving the path for the `viewfile://` protocol is the
/// frontend's job and is not touched here.
pub(crate) fn show_file_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::ShowFileUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    let Some(thread_id) = tables.thread_by_wire(update.thread_id) else {
                        chibi_client::diag::append_client_event(format!(
                            "show_file for unknown wire id {} dropped",
                            update.thread_id
                        ));
                        continue;
                    };
                    sink.emit(
                        EVENT_SHOW_FILE,
                        no_nulls(json!({
                            "threadId": thread_id,
                            "path": update.path,
                            "requestId": update.request_id,
                        })),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Structured model catalog answers (`models_result` frames) fan out to the
/// model selector's `backend://models` event. The payload is thread-agnostic
/// (the `active` flag describes the thread the request named), so no
/// correlation table is consulted.
fn models_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::ModelsResultUpdate>,
    sink: Arc<dyn EventSink>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    let catalog = ModelsCatalog::from(update);
                    sink.emit(EVENT_MODELS, models_payload(&catalog));
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Live-push media attachments (`attachment` frames): the desktop's
/// correlation rule mirrors the tool-event one for interactive turns and the
/// background-message one for scheduled/background turns.
///
/// * `request_id` present: the frame belongs to a running request; the
///   submit-time table annotates the thread UUID (unknown ids are dropped
///   with a diagnostics trace, exactly like `tool_event`).
/// * `request_id` null: the media came from a background or scheduled turn;
///   the frame correlates by the wire thread id alone. An unresolvable wire
///   id (stale thread, session that never minted it) is dropped with a
///   diagnostics trace: the media is recoverable through `get_attachments`,
///   so a `threadId: null` attachment that the webview cannot park is never
///   forwarded (the thread_renamed-pump policy, not message_pump's).
pub(crate) fn attachment_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::AttachmentUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(attachment) => {
                    let thread_id = match &attachment.request_id {
                        Some(request_id) => {
                            if tables.note_activity(request_id) {
                                clear_stalled_advisory(sink.as_ref(), &tables);
                            }
                            tables.thread_of(request_id)
                        }
                        None => tables.thread_by_wire(attachment.thread_id),
                    };
                    let Some(thread_id) = thread_id else {
                        chibi_client::diag::append_client_event(format!(
                            "attachment for unroutable {} on wire thread {} dropped",
                            attachment
                                .request_id
                                .as_deref()
                                .unwrap_or("background turn"),
                            attachment.thread_id
                        ));
                        continue;
                    };
                    let mut wire = AttachmentWire::from(attachment);
                    wire.thread_id = Some(thread_id);
                    sink.emit(
                        EVENT_ATTACHMENT,
                        no_nulls(serde_json::to_value(wire).expect("AttachmentWire serializes")),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Global backend errors (`request_id: null`, section 9.4) fan out to the
/// UI banner surface.
fn global_error_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::GlobalErrorUpdate>,
    sink: Arc<dyn EventSink>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    sink.emit(
                        EVENT_BACKEND_ERROR,
                        json!({
                            "code": error_code_str(&update.code),
                            "message": update.message,
                        }),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Link-lost watcher (section 9.4): forwards the pipeline's death signal
/// into the bridge actor, which flips the connection state machine to
/// `disconnected` (the state chibi-tui defined but never emitted). The
/// session identity travels with it, so the actor can tell a death notice
/// apart from one that a torn-down connection left in flight.
fn disconnect_pump(
    mut rx: broadcast::Receiver<String>,
    cmd_tx: mpsc::Sender<BridgeCommand>,
    session: u64,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        while let Ok(reason) = rx.recv().await {
            let _ = cmd_tx
                .send(BridgeCommand::LinkLost { reason, session })
                .await;
        }
    })
}
