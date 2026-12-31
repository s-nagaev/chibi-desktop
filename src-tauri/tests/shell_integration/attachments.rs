//! Media tests: the live attachment push, the background attachment shape,
//! history recovery through `get_attachments` and the media capability gate.

use super::common::{Live, SERIAL, TIMEOUT, spec, wait_for, wait_for_matching};

use chibi_desktop_lib::bridge::{
    BridgeConfig, EVENT_ATTACHMENT, EVENT_BACKEND_ERROR, EVENT_READY, EVENT_RESULT, connection,
};
use serde_json::json;

// ---------------------------------------------------------------------------
// Media: attachment live push, background shape, history command, gate
// ---------------------------------------------------------------------------

/// The live `attachment` frame reaches the webview as a thread-annotated
/// camelCase `backend://attachment` event, correlated to the running request
/// exactly like a tool_event (drained before the terminal result frame).
#[tokio::test]
async fn live_attachment_frame_maps_to_the_attachment_event() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "attachment",
        &["--with-attachments"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let ready = live.bridge.ready_info().expect("ready info cached");
    assert!(
        ready.media,
        "the backend advertises capabilities.media, which the UI gates on"
    );
    let ready_event = live
        .sink
        .payloads(EVENT_READY)
        .pop()
        .expect("ready event recorded");
    assert_eq!(ready_event["media"], json!(true));

    let thread_id = "eeeeeeee-1111-4222-8333-444444444444";
    let request_id = live
        .bridge
        .send_request(spec(thread_id, "Make me media"))
        .await
        .expect("request accepted");

    let (_, attachment) = wait_for(&live.sink, EVENT_ATTACHMENT, TIMEOUT).await;
    assert_eq!(attachment["requestId"], json!(request_id));
    assert_eq!(attachment["threadId"], json!(thread_id));
    assert_eq!(attachment["kind"], json!("image"));
    assert_eq!(attachment["mimeType"], json!("image/png"));
    assert_eq!(attachment["filename"], json!("cover.png"));
    assert_eq!(attachment["source"], json!("file"));
    assert!(
        attachment["payload"]
            .as_str()
            .is_some_and(|p| !p.is_empty())
    );
    assert!(
        attachment.get("caption").is_none() && attachment.get("messageId").is_none(),
        "null optionals stay off the payload: {attachment}"
    );

    live.teardown().await;
}

/// The scheduled/background shape (`request_id: null`) arrives after the
/// result, correlated by thread id alone; the command surface recovers the
/// persisted history through `get_attachments`.
#[tokio::test]
async fn live_background_attachment_and_history_recovery_work() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "attachment-history",
        &["--with-attachments", "--with-background-attachment"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let thread_id = "ffffffff-1111-4222-8333-444444444444";
    live.bridge
        .send_request(spec(thread_id, "Scheduled media"))
        .await
        .expect("request accepted");

    // The terminal result first, then the background attachment frame
    // (request_id null, routed by the wire thread id).
    let (_, result) = wait_for(&live.sink, EVENT_RESULT, TIMEOUT).await;
    assert_eq!(result["threadId"], json!(thread_id));
    let background = wait_for_matching(
        &live.sink,
        EVENT_ATTACHMENT,
        |p| p.get("requestId").is_none(),
        TIMEOUT,
    )
    .await;
    assert_eq!(background["threadId"], json!(thread_id));
    assert_eq!(background["kind"], json!("audio"));
    assert_eq!(background["caption"], json!("Made for you"));

    // History recovery: the `get_attachments` command answers the flat
    // persisted history with camelCase entries, `threadId` annotated.
    let history = live
        .bridge
        .get_attachments(thread_id)
        .await
        .expect("history returned");
    assert_eq!(history.len(), 2, "one entry per persisted attachment");
    assert_eq!(history[0].thread_id.as_deref(), Some(thread_id));
    assert_eq!(history[0].message_id, Some(1));
    assert_eq!(history[0].role.as_deref(), Some("assistant"));
    assert_eq!(history[0].kind, "image");
    assert_eq!(history[1].message_id, Some(2));
    assert_eq!(history[1].role.as_deref(), Some("user"));
    assert_eq!(history[1].kind, "file");
    assert_eq!(history[1].caption.as_deref(), Some("the report"));

    live.teardown().await;
}

/// The capability gate: a session whose ready frame never advertised
/// `capabilities.media` refuses `get_attachments` locally (no frame on the
/// wire, no global error) and reports `media: false` on the ready surface.
#[tokio::test]
async fn live_get_attachments_is_refused_when_the_media_capability_is_missing() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "media-gate",
        &["--without-media-capability"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let ready = live.bridge.ready_info().expect("ready info cached");
    assert!(!ready.media, "the backend advertised no media capability");
    let ready_event = live
        .sink
        .payloads(EVENT_READY)
        .pop()
        .expect("ready event recorded");
    assert_eq!(ready_event["media"], json!(false));

    let err = live
        .bridge
        .get_attachments("aaaaaaaa-1111-4222-8333-444444444444")
        .await
        .expect_err("an unadvertised capability must be refused, not sent");
    assert!(err.contains("media capability"), "got {err}");

    assert!(
        live.sink.payloads(EVENT_ATTACHMENT).is_empty(),
        "no attachment event without a request"
    );
    assert!(
        live.sink.payloads(EVENT_BACKEND_ERROR).is_empty(),
        "no get_attachments frame may reach a backend that does not support it"
    );
    assert_eq!(
        live.bridge.connection_state().state,
        connection::CONNECTED,
        "the refusal is local: the connection stays up"
    );

    live.teardown().await;
}
