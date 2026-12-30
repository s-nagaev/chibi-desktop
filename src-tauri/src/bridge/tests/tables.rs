//! Stalled advisory clearing tests.

use super::*;

/// The connection store is last-event-wins, so a stalled advisory must be
/// cleared by a fresh `backend://connection` event once the request talks
/// again. The clearing event repeats the real connection snapshot instead
/// of a hardcoded `connected`: here the connection is reconnecting, and
/// that is exactly what the UI must be told.
#[tokio::test]
async fn status_pump_clears_the_stalled_advisory_with_the_real_state() {
    let sink = RecordingSink::new();
    let tables = tables_in(connection::RECONNECTING, Some("auto-retry 1/2"));
    let thread = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
    tables.register("r1", thread);
    mark_stalled(&tables, "r1");

    let (tx, _rx) = broadcast::channel::<chibi_client::request_pipeline::StatusUpdate>(8);
    let handle = status_pump(tx.subscribe(), Arc::new(sink.clone()), tables);
    tx.send(chibi_client::request_pipeline::StatusUpdate {
        request_id: chibi_client::request_pipeline::StatusRequestId("r1".to_owned()),
        state: StatusState::Running,
    })
    .expect("status is delivered");
    drop(tx);
    handle
        .await
        .expect("the pump exits when the channel closes");

    let clearing = sink.payloads(EVENT_CONNECTION);
    assert_eq!(
        clearing.len(),
        1,
        "exactly one clearing event for one advisory: {clearing:?}"
    );
    assert_eq!(clearing[0]["state"], json!(connection::RECONNECTING));
    assert_eq!(clearing[0]["detail"], json!("auto-retry 1/2"));
    assert_eq!(
        sink.payloads(EVENT_STATUS).len(),
        1,
        "the status frame itself still goes out"
    );
}

/// A request that never tripped the stall advisory resumes silently: no
/// clearing event, the status pill was never told `stalled`.
#[tokio::test]
async fn status_pump_stays_silent_when_no_advisory_was_emitted() {
    let sink = RecordingSink::new();
    let tables = tables_in(connection::CONNECTED, None);
    tables.register("r1", "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071");

    let (tx, _rx) = broadcast::channel::<chibi_client::request_pipeline::StatusUpdate>(8);
    let handle = status_pump(tx.subscribe(), Arc::new(sink.clone()), tables);
    tx.send(chibi_client::request_pipeline::StatusUpdate {
        request_id: chibi_client::request_pipeline::StatusRequestId("r1".to_owned()),
        state: StatusState::Running,
    })
    .expect("status is delivered");
    drop(tx);
    handle
        .await
        .expect("the pump exits when the channel closes");

    assert!(
        sink.payloads(EVENT_CONNECTION).is_empty(),
        "no advisory was ever emitted, so there is nothing to clear"
    );
}

/// Retiring a stalled request (its terminal frame arrived) clears the
/// advisory too, carrying the real connection snapshot. A request that
/// was never stalled retires without any connection event.
#[test]
fn end_request_clears_the_advisory_only_when_the_request_was_stalled() {
    let sink = RecordingSink::new();
    let tables = tables_in(connection::CONNECTED, None);
    tables.register("r1", "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071");
    mark_stalled(&tables, "r1");

    end_request(&sink, &tables, "r1");
    let clearing = sink.payloads(EVENT_CONNECTION);
    assert_eq!(clearing.len(), 1, "one clearing event: {clearing:?}");
    assert_eq!(clearing[0]["state"], json!(connection::CONNECTED));
    assert!(
        clearing[0].get("detail").is_none(),
        "a null detail stays off the payload: {:?}",
        clearing[0]
    );

    // The retired request is gone from the tracker; a second end is a no-op.
    end_request(&sink, &tables, "r1");
    // A never-stalled request retires silently.
    tables.register("r2", "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6072");
    end_request(&sink, &tables, "r2");
    assert_eq!(
        sink.payloads(EVENT_CONNECTION).len(),
        1,
        "only the stalled request produced a clearing event"
    );
    assert!(
        !tables.activity.lock().unwrap().contains_key("r2"),
        "the tracker entry is retired regardless"
    );
}
