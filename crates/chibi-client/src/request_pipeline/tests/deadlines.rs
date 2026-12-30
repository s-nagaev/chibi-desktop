use std::time::Duration;

use chibi_protocol::ServerMessage;
use tokio::sync::oneshot;

use crate::backend_client::BackendError;

use super::super::args::PipelineResult;
use super::super::await_terminal_with_deadline;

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

    let outcome = await_terminal_with_deadline(None, "r2", rx, Some(Duration::from_secs(30))).await;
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
