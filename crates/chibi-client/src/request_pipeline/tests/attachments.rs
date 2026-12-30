use std::collections::HashMap;

use chibi_protocol::ServerMessage;
use tokio::sync::{broadcast, oneshot};

use super::super::actor::ActorState;
use super::super::args::RequestArgs;
use super::super::dispatch::dispatch_frame;
use super::super::handlers::request_message;

// -----------------------------------------------------------------------
// Opt-in per-request hard deadline (design-doc section 9.1)

// -----------------------------------------------------------------------
// Media: attachment frames and the attachments history pair
// -----------------------------------------------------------------------

/// A live `attachment` frame fans out to the attachment channel and
/// leaves the pending entry strictly untouched; both correlation shapes
/// (request-scoped interactive push and background push with a null
/// `request_id`) are non-terminal by construction.
#[tokio::test]
async fn attachment_frame_fans_out_without_touching_the_lifecycle() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, _models_rx) = broadcast::channel(4);
    let (attachment_tx, mut attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
    let (global_tx, _global_rx) = broadcast::channel(4);
    let (result_tx, mut result_rx) = oneshot::channel();
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };
    state.pending.insert("r1".to_owned(), result_tx);

    let frame: ServerMessage = serde_json::from_str(
        r#"{"type":"attachment","request_id":"r1","thread_id":42,"message_id":null,"kind":"image","mime_type":"image/png","filename":"cover.png","size":1,"source":"file","payload":"/data/media/1/42/u.png","caption":null}"#,
    )
    .expect("attachment frame parses");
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
        frame,
    )
    .await;

    assert!(
        state.pending.contains_key("r1"),
        "an attachment frame must not consume a chat request's pending entry"
    );
    assert!(result_rx.try_recv().is_err());
    let update = attachment_rx.try_recv().expect("attachment fanned out");
    assert_eq!(update.request_id.as_deref(), Some("r1"));
    assert_eq!(update.thread_id, 42);
    assert_eq!(update.kind, chibi_protocol::AttachmentKind::Image);

    // The background shape (null request_id) rides the same channel.
    let background: ServerMessage = serde_json::from_str(
        r#"{"type":"attachment","request_id":null,"thread_id":7,"message_id":null,"kind":"audio","mime_type":"audio/mpeg","filename":"song.mp3","size":2,"source":"url","payload":"https://example.com/song.mp3","caption":null}"#,
    )
    .expect("background attachment parses");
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
        background,
    )
    .await;
    let update = attachment_rx.try_recv().expect("background fanned out");
    assert_eq!(update.request_id, None);
    assert_eq!(update.thread_id, 7);
    assert_eq!(update.kind, chibi_protocol::AttachmentKind::Audio);
}

/// An `attachments_result` answer fans out to its own channel correlated
/// by request id, and never resolves or consumes a chat request's
/// lifecycle (the two id spaces can never collide by construction).
#[tokio::test]
async fn attachments_result_fans_out_without_touching_the_lifecycle() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, _models_rx) = broadcast::channel(4);
    let (attachment_tx, _attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, mut attachments_result_rx) = broadcast::channel(4);
    let (global_tx, _global_rx) = broadcast::channel(4);
    let (result_tx, mut result_rx) = oneshot::channel();
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };
    state.pending.insert("ga1".to_owned(), result_tx);

    let frame: ServerMessage = serde_json::from_str(
        r#"{"type":"attachments_result","request_id":"ga1","thread_id":42,"attachments":[{"message_id":101,"role":"assistant","kind":"file","mime_type":"application/pdf","filename":"r.pdf","size":9,"source":"file","payload":"/data/uploads/1/42/u","caption":null}]}"#,
    )
    .expect("attachments_result frame parses");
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
        frame,
    )
    .await;

    assert!(
        state.pending.contains_key("ga1"),
        "the history answer must not resolve any pending entry"
    );
    assert!(result_rx.try_recv().is_err());
    let update = attachments_result_rx.try_recv().expect("answer fanned out");
    assert_eq!(update.request_id, "ga1");
    assert_eq!(update.thread_id, 42);
    assert_eq!(update.attachments.len(), 1);
    assert_eq!(update.attachments[0].message_id, Some(101));
    assert_eq!(update.attachments[0].role.as_deref(), Some("assistant"));
}

/// `RequestArgs::attachment` registrations ride the request frame's
/// `attachments` field; an empty list omits the field entirely, keeping
/// the pre-media wire shape byte-identical.
#[test]
fn request_attachments_serialize_only_when_registered() {
    let plain = request_message(&RequestArgs::new("r1", 1, "p"), "/w");
    let line = serde_json::to_string(&plain).expect("serializes");
    let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
    assert!(
        value.get("attachments").is_none(),
        "an attachment-less request must stay byte-identical to the pre-media shape"
    );

    let args = RequestArgs::new("r1", 1, "p").attachment(chibi_protocol::RequestAttachment {
        path: "/data/uploads/1/1/uuid".to_owned(),
        filename: Some("x.pdf".to_owned()),
        mime_type: Some("application/pdf".to_owned()),
        size: Some(123),
        describe_copy: None,
    });
    let with = request_message(&args, "/w");
    let line = serde_json::to_string(&with).expect("serializes");
    let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
    assert_eq!(value["attachments"][0]["path"], "/data/uploads/1/1/uuid");
    assert_eq!(value["attachments"][0]["filename"], "x.pdf");
}
