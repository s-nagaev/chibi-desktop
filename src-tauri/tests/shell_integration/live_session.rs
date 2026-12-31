//! Live bridge session tests: spawn handshake, the request lifecycle with
//! status, deltas and result, attachment-only turns, cancel, and shutdown plus
//! reconnect.

use super::common::{
    Live, SERIAL, TIMEOUT, spec, state_around, wait_for, wait_for_connection_state,
};

use chibi_desktop_lib::bridge::{
    self, BridgeConfig, EVENT_DELTA, EVENT_ERROR, EVENT_READY, EVENT_RESULT, EVENT_STATUS,
    connection,
};
use chibi_desktop_lib::commands::{CmdError, codes};
use serde_json::json;
use std::time::Duration;

// ---------------------------------------------------------------------------
// Live bridge: spawn, lifecycle, cancel, shutdown, reconnect, link loss
// ---------------------------------------------------------------------------

#[tokio::test]
async fn live_spawn_handshake_emits_ready_with_advertised_commands() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch("ready", &[], BridgeConfig::DEFAULT_STALL_TIMEOUT).await;
    live.ready().await;

    let ready = live.bridge.ready_info().expect("ready info cached");
    assert_eq!(ready.protocol_version, 1);
    assert_eq!(ready.server_version.as_deref(), Some("1.0.0"));
    assert!(
        ready.commands.iter().any(|c| c == "/help"),
        "detection-based gating needs the advertised list, got {:?}",
        ready.commands
    );
    assert!(!live.bridge.is_mock(), "live mode");
    // The spawn's diagnostics went through the client-side diag sink
    // (`[client]` prefix, `CHIBI_DESKTOP_LOG` mirror), so the transport log the
    // settings screen shows has the process it belongs to.
    assert!(
        chibi_client::diag::snapshot()
            .iter()
            .any(|entry| entry.text.contains("spawn `")),
        "the bridge's spawn is recorded in the diagnostics ring"
    );
    live.teardown().await;
}

#[tokio::test]
async fn live_request_streams_status_deltas_and_result_with_thread_annotation() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "lifecycle",
        &["--with-deltas", "--with-usage"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let thread_id = "6f1b0c2e-6a1e-4a9d-9d0a-2f0b1c2d3e4f";
    let request_id = live
        .bridge
        .send_request(spec(thread_id, "Summarize the repository."))
        .await
        .expect("request accepted");
    assert!(
        uuid::Uuid::parse_str(&request_id).is_ok(),
        "the bridge mints a wire UUID, got {request_id}"
    );

    // Status: queued then running, both annotated with the frontend thread id.
    let (_, queued) = wait_for(&live.sink, EVENT_STATUS, TIMEOUT).await;
    assert_eq!(queued["requestId"], json!(request_id));
    assert_eq!(queued["threadId"], json!(thread_id));
    assert_eq!(queued["state"], json!("queued"));
    let deadline = std::time::Instant::now() + TIMEOUT;
    loop {
        if live
            .sink
            .payloads(EVENT_STATUS)
            .iter()
            .any(|p| p["state"] == json!("running"))
        {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "no running status");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Deltas: non-terminal chunks, normalized to the thread UUID.
    let (_, delta) = wait_for(&live.sink, EVENT_DELTA, TIMEOUT).await;
    assert_eq!(delta["threadId"], json!(thread_id));
    assert_eq!(delta["requestId"], json!(request_id));
    assert!(
        delta["text"].as_str().is_some_and(|t| !t.is_empty()),
        "delta carries the incremental chunk"
    );

    // Result: terminal, authoritative content plus usage.
    let (_, result) = wait_for(&live.sink, EVENT_RESULT, TIMEOUT).await;
    assert_eq!(result["requestId"], json!(request_id));
    assert_eq!(result["threadId"], json!(thread_id));
    assert!(result["content"].as_str().is_some_and(|c| !c.is_empty()));
    assert!(
        result["usage"]["inputTokens"].is_number(),
        "usage is camelCased, got {result}"
    );
    assert!(
        result.get("thoughts").is_none(),
        "absent optional fields are omitted, never null"
    );

    live.teardown().await;
}

#[tokio::test]
async fn live_attachment_only_prompt_reaches_the_backend_and_answers() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch("attach-only", &[], BridgeConfig::DEFAULT_STALL_TIMEOUT).await;
    live.ready().await;

    let thread_id = "7b2a1c3e-9d4f-4a8b-b1c2-3d4e5f607182";
    // The backend contract (8aa13ed): an attachment-only turn (empty prompt,
    // non-empty attachments list) is a valid request. The fake backend
    // ignores the attachment paths (no validation there), so a green result
    // proves the bridge let the turn through instead of failing it
    // client-side with `prompt must not be empty`.
    let attach_spec: bridge::SendRequestSpec = serde_json::from_value(json!({
        "prompt": "",
        "threadId": thread_id,
        "attachments": [
            {
                "path": "/tmp/fake-backend-does-not-care/photo-abc.png",
                "filename": "photo.png",
                "mimeType": "image/png",
                "size": 1024
            }
        ]
    }))
    .expect("attachment-only spec deserializes");
    let request_id = live
        .bridge
        .send_request(attach_spec)
        .await
        .expect("the attachment-only turn is accepted");
    assert!(uuid::Uuid::parse_str(&request_id).is_ok());

    let (_, result) = wait_for(&live.sink, EVENT_RESULT, TIMEOUT).await;
    assert_eq!(result["requestId"], json!(request_id));
    assert!(
        result["content"].as_str().is_some_and(|c| !c.is_empty()),
        "the backend answered the attachment-only turn"
    );

    // A bare empty prompt (no attachments) is still rejected client-side.
    let error = live
        .bridge
        .send_request(spec(thread_id, "   "))
        .await
        .unwrap_err();
    assert!(
        error.contains("prompt must not be empty"),
        "the guard error surfaces, got {error}"
    );

    live.teardown().await;
}

#[tokio::test]
async fn live_cancel_resolves_the_request_with_a_cancelled_error() {
    let _serial = SERIAL.lock().await;
    // A long result delay keeps the turn in flight while we cancel it.
    let live = Live::launch(
        "cancel",
        &["--result-delay", "30"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let thread_id = "aaaaaaaa-1111-4222-8333-444444444444";
    let request_id = live
        .bridge
        .send_request(spec(thread_id, "Long running prompt"))
        .await
        .expect("request accepted");

    live.bridge
        .cancel_request(&request_id)
        .await
        .expect("cancel of an in-flight request is acknowledged");

    let (_, error) = wait_for(&live.sink, EVENT_ERROR, TIMEOUT).await;
    assert_eq!(error["requestId"], json!(request_id));
    assert_eq!(error["threadId"], json!(thread_id));
    assert_eq!(error["code"], json!("cancelled"), "clean Cancelled state");

    // Unknown ids fail fast client-side.
    let unknown = live.bridge.cancel_request(&request_id).await.unwrap_err();
    assert!(unknown.contains("unknown request id"), "got {unknown}");
    live.teardown().await;
}

#[tokio::test]
async fn live_shutdown_disconnects_and_reconnect_restores_the_session() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "shutdown-reconnect",
        &[],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    live.bridge
        .shutdown_backend()
        .await
        .expect("graceful shutdown");
    assert_eq!(
        live.bridge.connection_state().state,
        connection::DISCONNECTED
    );
    wait_for_connection_state(&live.sink, connection::DISCONNECTED, TIMEOUT).await;
    assert!(
        live.bridge.ready_info().is_none(),
        "a dead connection has no handshake info"
    );

    // No connection: sending is refused instead of silently queued.
    let refused = live
        .bridge
        .send_request(spec("bbbbbbbb-1111-4222-8333-444444444444", "hi"))
        .await
        .unwrap_err();
    assert!(refused.contains("backend not connected"), "got {refused}");
    // The command layer classifies that failure, so the UI can offer reconnect
    // instead of printing a transport message.
    let state = state_around(&live.bridge, &live.root);
    assert_eq!(
        CmdError::from_bridge(&state, refused).code,
        codes::NOT_CONNECTED
    );

    // App-level fresh connect (section 9.3): a new handshake, a new ready event.
    let before = live.sink.payloads(EVENT_READY).len();
    live.bridge.reconnect().await.expect("reconnect succeeds");
    assert_eq!(live.bridge.connection_state().state, connection::CONNECTED);
    assert!(
        live.sink.payloads(EVENT_READY).len() > before,
        "the fresh connection re-announces its commands"
    );
    let ready = live
        .bridge
        .ready_info()
        .expect("handshake info after reconnect");
    assert!(!ready.commands.is_empty());

    // And the restored session serves requests again.
    live.bridge
        .send_request(spec("bbbbbbbb-1111-4222-8333-444444444444", "hello again"))
        .await
        .expect("request accepted after reconnect");
    wait_for(&live.sink, EVENT_RESULT, TIMEOUT).await;
    live.teardown().await;
}
