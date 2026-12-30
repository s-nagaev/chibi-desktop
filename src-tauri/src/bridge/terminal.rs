//! Per-request terminal glue, the mock session pump and the stall ticker.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chibi_client::backend::BackendEvent;
use chibi_client::backend_client::BackendError;
use chibi_client::request_pipeline::RequestPipeline;
use chibi_protocol::{ServerMessage, StatusState};
use serde_json::json;
use tokio::sync::{mpsc, oneshot};

use super::events::EventSink;
use super::state::{Tables, clear_stalled_advisory, end_request};
use super::util::{error_code_str, no_nulls, usage_json};
use super::{EVENT_CONNECTION, EVENT_ERROR, EVENT_RESULT, EVENT_STATUS, connection};

/// Whether a link-lost notice must be acted on: only for the session it came
/// from, and only while that session is the one the bridge holds. A pump of a
/// connection that a fresh connect (manual or auto-retry) already replaced is
/// stale by construction and must not tear its successor down.
pub(crate) fn link_lost_applies(
    notice_session: u64,
    current_session: u64,
    has_live_session: bool,
) -> bool {
    has_live_session && notice_session == current_session
}

// ---------------------------------------------------------------------------
// Per-request terminal glue
// ---------------------------------------------------------------------------

/// Everything one terminal-glue task needs: the request's final-outcome
/// receiver, its opt-in deadline (section 9.1) and the correlation state used
/// to annotate the single terminal event it emits.
pub(crate) struct TerminalGlue {
    pub(crate) request_id: String,
    pub(crate) thread_id: String,
    pub(crate) result_rx: oneshot::Receiver<Result<ServerMessage, BackendError>>,
    /// Per-request hard deadline; `None` (the default) waits indefinitely.
    pub(crate) deadline: Option<Duration>,
    /// The pipeline handle used to best-effort cancel a request whose deadline
    /// expired. Present only when a deadline is armed; dropped with this task.
    pub(crate) pipeline: Option<RequestPipeline>,
    pub(crate) sink: Arc<dyn EventSink>,
    pub(crate) tables: Arc<Tables>,
}

/// Await one request's final outcome and forward EXACTLY one terminal
/// event (`backend://result` or `backend://error`), then retire. Broken
/// transports resolve here as lost requests (section 9.2: the notice is
/// explicit, re-submit stays a user action). With an armed deadline
/// (section 9.1) the await is bounded: expiry becomes a
/// `deadline_exceeded` error and best-effort cancels the abandoned request.
pub(crate) async fn forward_terminal(glue: TerminalGlue) {
    let TerminalGlue {
        request_id,
        thread_id,
        result_rx,
        deadline,
        pipeline,
        sink,
        tables,
    } = glue;
    let outcome = chibi_client::await_terminal_with_deadline(
        pipeline.as_ref(),
        &request_id,
        result_rx,
        deadline,
    )
    .await;
    end_request(sink.as_ref(), &tables, &request_id);
    let payload = match outcome {
        Ok(ServerMessage::Result {
            content,
            model,
            provider,
            usage,
            thoughts,
            ..
        }) => (
            EVENT_RESULT,
            no_nulls(json!({
                "requestId": request_id,
                "threadId": thread_id,
                "content": content,
                "model": model,
                "provider": provider,
                "usage": usage.map(usage_json),
                "thoughts": thoughts,
            })),
        ),
        // Cannot happen (the pipeline resolves requests only with Result
        // or Error); kept loud rather than silent for protocol growth.
        Ok(other) => (
            EVENT_ERROR,
            json!({
                "requestId": request_id,
                "threadId": thread_id,
                "code": "client_error",
                "message": format!("unexpected terminal frame: {other:?}"),
            }),
        ),
        Err(BackendError::RequestFailed { code, message, .. }) => (
            EVENT_ERROR,
            json!({
                "requestId": request_id,
                "threadId": thread_id,
                "code": error_code_str(&code),
                "message": message,
            }),
        ),
        Err(BackendError::Broken(reason)) => (
            EVENT_ERROR,
            json!({
                "requestId": request_id,
                "threadId": thread_id,
                "code": "connection_lost",
                "message": reason,
            }),
        ),
        // Opt-in hard deadline expired (section 9.1): its own code, because
        // "stop waiting" is not a transport failure — the connection stays up
        // and the request was cancelled.
        Err(BackendError::DeadlineExceeded { timeout, .. }) => (
            EVENT_ERROR,
            json!({
                "requestId": request_id,
                "threadId": thread_id,
                "code": "deadline_exceeded",
                "message": format!(
                    "Request exceeded its hard deadline of {} ms.",
                    timeout.as_millis()
                ),
            }),
        ),
        Err(e) => (
            EVENT_ERROR,
            json!({
                "requestId": request_id,
                "threadId": thread_id,
                "code": "client_error",
                "message": e.to_string(),
            }),
        ),
    };
    sink.emit(payload.0, payload.1);
}

// ---------------------------------------------------------------------------
// Mock session pump
// ---------------------------------------------------------------------------

/// Translate the `MockBackend`'s event stream onto the same wire contract
/// the live pumps produce. Results for client-cancelled ids are swallowed
/// (the cancel already emitted the terminal error; mock latency means the
/// canned reply may still be in flight).
pub(crate) async fn mock_pump(
    mut rx: mpsc::Receiver<BackendEvent>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
    cancelled: Arc<Mutex<HashSet<String>>>,
) {
    while let Some(event) = rx.recv().await {
        match event {
            BackendEvent::Queued { request_id, .. } => {
                if tables.note_activity(&request_id) {
                    clear_stalled_advisory(sink.as_ref(), &tables);
                }
                let Some(thread_id) = tables.thread_of(&request_id) else {
                    continue;
                };
                sink.emit(
                    EVENT_STATUS,
                    json!({
                        "requestId": request_id,
                        "threadId": thread_id,
                        "state": StatusState::Queued.as_str(),
                    }),
                );
            }
            BackendEvent::Running { request_id, .. } => {
                if tables.note_activity(&request_id) {
                    clear_stalled_advisory(sink.as_ref(), &tables);
                }
                let Some(thread_id) = tables.thread_of(&request_id) else {
                    continue;
                };
                sink.emit(
                    EVENT_STATUS,
                    json!({
                        "requestId": request_id,
                        "threadId": thread_id,
                        "state": StatusState::Running.as_str(),
                    }),
                );
            }
            BackendEvent::Result {
                request_id,
                markdown,
                model,
                thoughts,
                ..
            } => {
                end_request(sink.as_ref(), &tables, &request_id);
                if cancelled.lock().unwrap().contains(&request_id) {
                    continue;
                }
                let Some(thread_id) = tables.thread_of(&request_id) else {
                    continue;
                };
                sink.emit(
                    EVENT_RESULT,
                    no_nulls(json!({
                        "requestId": request_id,
                        "threadId": thread_id,
                        "content": markdown,
                        "model": model,
                        "thoughts": thoughts,
                    })),
                );
            }
            // The mock never emits the remaining variants; tolerate any
            // future addition without crashing the dev session.
            other => {
                chibi_client::diag::append_client_event(format!(
                    "mock event not mapped: {other:?}"
                ));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Stall ticker (section 9.1)
// ---------------------------------------------------------------------------

/// Watch every in-flight request's activity clock. Once no
/// status/delta/agent_event frame arrived for `timeout` (default 30 s), emit
/// one `backend://connection` stalled advisory naming the request; the
/// advisory clears on the next activity. Warning only: silence is legal
/// during long tool calls, so no request is ever auto-cancelled here.
///
/// The advisory goes out while the activity lock is still held. Releasing it
/// first would let a resume slip in between the mark and the emit: the
/// resume would clear the flag and emit its clearing event, then this emit
/// would land last and leave the pill on `stalled` for good (the connection
/// store is last-event-wins).
pub(crate) async fn stall_ticker(tables: Arc<Tables>, sink: Arc<dyn EventSink>, timeout: Duration) {
    let tick = timeout
        .div_f64(4.0)
        .clamp(Duration::from_millis(100), Duration::from_secs(1));
    let mut interval = tokio::time::interval(tick);
    loop {
        interval.tick().await;
        let now = Instant::now();
        let mut guard = tables.activity.lock().unwrap();
        for (request_id, entry) in guard.iter_mut() {
            let idle = now.saturating_duration_since(entry.last_activity);
            if idle >= timeout && !entry.stalled {
                entry.stalled = true;
                let thread_id = tables.thread_of(request_id).unwrap_or_default();
                // `detail` stays a string for every connection state (a
                // frontend type may render it verbatim); the machine-readable
                // bits ride alongside as explicit fields.
                sink.emit(
                    EVENT_CONNECTION,
                    json!({
                        "state": connection::STALLED,
                        "detail": format!(
                            "no output for {:.1}s while the request was running",
                            idle.as_secs_f64()
                        ),
                        "requestId": request_id,
                        "threadId": thread_id,
                        "idleSeconds": idle.as_secs_f64(),
                    }),
                );
            }
        }
    }
}
