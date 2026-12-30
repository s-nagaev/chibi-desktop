//! Attachment frame, history result and upload registration wire tests.

use crate::protocol::*;

/// The live `attachment` frame parses in both correlation shapes: the
/// request-scoped interactive push (with an owning `request_id`) and the
/// scheduled/background push (`request_id: null`, routed by thread).
#[test]
fn attachment_frame_parses_live_and_background_shapes() {
    let live = r#"{
        "type": "attachment",
        "request_id": "r1",
        "thread_id": 42,
        "message_id": null,
        "kind": "image",
        "mime_type": "image/png",
        "filename": "cover.png",
        "size": 123456,
        "source": "file",
        "payload": "/home/u/chibi-bot/data/media/1/42/uuid.png",
        "caption": null
    }"#;
    match serde_json::from_str::<ServerMessage>(live).expect("live attachment parses") {
        ServerMessage::Attachment { attachment } => {
            assert_eq!(attachment.request_id.as_deref(), Some("r1"));
            assert_eq!(attachment.thread_id, 42);
            assert_eq!(attachment.message_id, None);
            assert_eq!(attachment.kind, AttachmentKind::Image);
            assert_eq!(attachment.mime_type, "image/png");
            assert_eq!(attachment.filename, "cover.png");
            assert_eq!(attachment.size, 123456);
            assert_eq!(attachment.source, AttachmentSource::File);
            assert_eq!(attachment.caption, None);
        }
        other => panic!("expected Attachment, got {other:?}"),
    }

    let background = r#"{
        "type": "attachment",
        "request_id": null,
        "thread_id": 7,
        "message_id": null,
        "kind": "audio",
        "mime_type": "audio/mpeg",
        "filename": "song.mp3",
        "size": 1,
        "source": "url",
        "payload": "https://example.com/song.mp3",
        "caption": "Made for you"
    }"#;
    match serde_json::from_str::<ServerMessage>(background).expect("background parses") {
        ServerMessage::Attachment { attachment } => {
            assert_eq!(attachment.request_id, None);
            assert_eq!(attachment.thread_id, 7);
            assert_eq!(attachment.kind, AttachmentKind::Audio);
            assert_eq!(attachment.source, AttachmentSource::Url);
            assert_eq!(attachment.caption.as_deref(), Some("Made for you"));
        }
        other => panic!("expected Attachment, got {other:?}"),
    }
}

/// The `attachments_result` history shape parses: entries carry the
/// owning `message_id`/`role` as the backend emits them (integer
/// `Message.id`), no `request_id`, and unknown extras are tolerated
/// (the backend may grow fields without breaking the client).
#[test]
fn attachments_result_history_entries_parse() {
    let frame = r#"{
        "type": "attachments_result",
        "request_id": "ga1",
        "thread_id": 42,
        "attachments": [
            {
                "message_id": 101,
                "role": "assistant",
                "kind": "image",
                "mime_type": "image/jpeg",
                "filename": "art.jpg",
                "size": 2048,
                "source": "file",
                "payload": "/data/media/1/42/uuid.jpg",
                "caption": null,
                "some_future_field": {"nested": true}
            },
            {
                "message_id": 102,
                "role": "user",
                "kind": "file",
                "mime_type": "application/pdf",
                "filename": "report.pdf",
                "size": 4096,
                "source": "file",
                "payload": "/data/uploads/1/42/uuid",
                "caption": "the report"
            }
        ]
    }"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("attachments_result parses") {
        ServerMessage::AttachmentsResult {
            request_id,
            thread_id,
            attachments,
        } => {
            assert_eq!(request_id, "ga1");
            assert_eq!(thread_id, 42);
            assert_eq!(attachments.len(), 2);
            assert_eq!(attachments[0].message_id, Some(101));
            assert_eq!(attachments[0].role.as_deref(), Some("assistant"));
            assert_eq!(attachments[0].kind, AttachmentKind::Image);
            assert_eq!(attachments[1].message_id, Some(102));
            assert_eq!(attachments[1].kind, AttachmentKind::File);
            assert_eq!(attachments[1].caption.as_deref(), Some("the report"));
        }
        other => panic!("expected AttachmentsResult, got {other:?}"),
    }
}

/// Regression (review iteration 1): the backend emits `message_id` as an
/// integer (`Message.id: int`, asserted numeric in the backend's own
/// `test_get_attachments_returns_thread_history`), so the desktop must
/// parse the exact `attachments_result` payload the real backend writes.
#[test]
fn attachments_result_parses_backend_integer_message_ids() {
    let frame = r#"{
        "type": "attachments_result",
        "request_id": "r1",
        "thread_id": 42,
        "attachments": [
            {
                "message_id": 1,
                "role": "user",
                "kind": "image",
                "mime_type": "image/png",
                "filename": "photo.png",
                "size": 10,
                "source": "file",
                "payload": "/data/uploads/a/b.png",
                "caption": null
            }
        ]
    }"#;
    match serde_json::from_str::<ServerMessage>(frame)
        .expect("backend attachments_result with integer message_id parses")
    {
        ServerMessage::AttachmentsResult {
            request_id,
            thread_id,
            attachments,
        } => {
            assert_eq!(request_id, "r1");
            assert_eq!(thread_id, 42);
            assert_eq!(attachments.len(), 1);
            assert_eq!(attachments[0].message_id, Some(1));
            assert_eq!(attachments[0].role.as_deref(), Some("user"));
            assert_eq!(attachments[0].kind, AttachmentKind::Image);
            assert_eq!(attachments[0].mime_type, "image/png");
            assert_eq!(attachments[0].filename, "photo.png");
            assert_eq!(attachments[0].size, 10);
            assert_eq!(attachments[0].source, AttachmentSource::File);
            assert_eq!(attachments[0].payload, "/data/uploads/a/b.png");
            assert_eq!(attachments[0].caption, None);
        }
        other => panic!("expected AttachmentsResult, got {other:?}"),
    }
}

/// The `get_attachments` client frame serializes with the exact wire
/// field names, and the media capability round-trips: a client that
/// declares it spells `media: true`, a legacy frame without the flag
/// parses as off, and the backend's `ready` advertisement parses.
#[test]
fn get_attachments_frame_and_media_capability_round_trip() {
    let frame = ClientMessage::GetAttachments {
        request_id: "ga1".to_owned(),
        thread_id: 42,
    };
    let line = serde_json::to_string(&frame).expect("serializes");
    let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
    assert_eq!(value["type"], "get_attachments");
    assert_eq!(value["request_id"], "ga1");
    assert_eq!(value["thread_id"], 42);

    let declaring = r#"{"type":"initialize","protocol_version":1,"capabilities":{"media":true}}"#;
    match serde_json::from_str::<ClientMessage>(declaring).expect("parses") {
        ClientMessage::Initialize {
            capabilities: Some(caps),
            ..
        } => assert!(caps.media),
        other => panic!("expected Initialize, got {other:?}"),
    }
    // The frozen-bytes rule: a flag that stays off stays off the wire.
    let legacy = r#"{"type":"initialize","protocol_version":1,"capabilities":{}}"#;
    match serde_json::from_str::<ClientMessage>(legacy).expect("parses") {
        ClientMessage::Initialize {
            capabilities: Some(caps),
            ..
        } => {
            assert!(!caps.media);
            let line = serde_json::to_string(&ClientMessage::Initialize {
                protocol_version: ProtocolVersion::CURRENT,
                client: None,
                capabilities: Some(caps),
            })
            .expect("serializes");
            let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
            assert!(
                value["capabilities"].get("media").is_none(),
                "an off media flag is omitted, not spelled false"
            );
        }
        other => panic!("expected Initialize, got {other:?}"),
    }
    let advertised = r#"{"type":"ready","protocol_version":1,"capabilities":{"commands":[],"models":true,"media":true}}"#;
    match serde_json::from_str::<ServerMessage>(advertised).expect("parses") {
        ServerMessage::Ready { capabilities, .. } => {
            let caps = capabilities.expect("caps present");
            assert!(caps.media);
            assert!(caps.models);
        }
        other => panic!("expected Ready, got {other:?}"),
    }
}

/// `request.attachments` is omitted when empty and carries the upload
/// registrations when present (field names per the protocol contract).
#[test]
fn request_attachments_field_round_trips() {
    let without =
        r#"{"type":"request","request_id":"r1","thread_id":1,"prompt":"p","workspace_root":"/w"}"#;
    match serde_json::from_str::<ClientMessage>(without).expect("parses") {
        ClientMessage::Request { attachments, .. } => assert_eq!(attachments, None),
        other => panic!("expected Request, got {other:?}"),
    }

    let msg = ClientMessage::Request {
        request_id: "r1".to_owned(),
        thread_id: 1,
        prompt: "p".to_owned(),
        workspace_root: "/w".to_owned(),
        active_file: None,
        selection: None,
        cursor_position: None,
        language_id: None,
        model: None,
        attachments: Some(vec![RequestAttachment {
            path: "/data/uploads/1/1/uuid".to_owned(),
            filename: Some("x.pdf".to_owned()),
            mime_type: Some("application/pdf".to_owned()),
            size: Some(123),
            describe_copy: None,
        }]),
    };
    let line = serde_json::to_string(&msg).expect("serializes");
    let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
    assert_eq!(value["attachments"][0]["path"], "/data/uploads/1/1/uuid");
    assert_eq!(value["attachments"][0]["filename"], "x.pdf");
    assert_eq!(value["attachments"][0]["mime_type"], "application/pdf");
    assert_eq!(value["attachments"][0]["size"], 123);
    assert!(
        value["attachments"][0].get("describe_copy").is_none(),
        "an absent describe_copy flag must stay off the wire"
    );
}

/// A request attachment may carry the `describe_copy` flag (media vision
/// feature): it serializes as a snake_case boolean and parses back, while
/// an ordinary upload without the flag stays byte-identical.
#[test]
fn request_attachment_describe_copy_flag_round_trips() {
    let msg = ClientMessage::Request {
        request_id: "r1".to_owned(),
        thread_id: 1,
        prompt: "p".to_owned(),
        workspace_root: "/w".to_owned(),
        active_file: None,
        selection: None,
        cursor_position: None,
        language_id: None,
        model: None,
        attachments: Some(vec![RequestAttachment {
            path: "/data/uploads/1/1/uuid.jpeg".to_owned(),
            filename: Some("photo.png".to_owned()),
            mime_type: Some("image/jpeg".to_owned()),
            size: Some(4_000_000),
            describe_copy: Some(true),
        }]),
    };
    let line = serde_json::to_string(&msg).expect("serializes");
    let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
    assert_eq!(value["attachments"][0]["describe_copy"], true);
    match serde_json::from_str::<ClientMessage>(&line).expect("parses back") {
        ClientMessage::Request { attachments, .. } => {
            let entry = &attachments.expect("attachments")[0];
            assert_eq!(entry.describe_copy, Some(true));
            assert_eq!(entry.path, "/data/uploads/1/1/uuid.jpeg");
        }
        other => panic!("expected Request, got {other:?}"),
    }
}
