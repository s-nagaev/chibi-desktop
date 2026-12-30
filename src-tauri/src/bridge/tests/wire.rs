//! Wire contract tests: thread id hashing, the invoke shapes and the payload helpers.

use super::*;

/// The masked-hash construction is byte-identical to chibi-tui's
/// `live::wire_thread_id` (deterministic `DefaultHasher`, sign bit
/// masked): pinned by a known answer so an accidental drift shows up.
#[test]
fn wire_thread_id_matches_tui_construction() {
    let uuid = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    use std::hash::{Hash, Hasher};
    uuid.hash(&mut hasher);
    let expected = (hasher.finish() & 0x7FFF_FFFF_FFFF_FFFF) as i64;
    assert_eq!(wire_thread_id(uuid), expected);
    // Same UUID → same wire id (stability is the whole point).
    assert_eq!(wire_thread_id(uuid), wire_thread_id(uuid));
    // Non-negative per the backend's `thread_id >= 0` validation.
    assert!(wire_thread_id(uuid) >= 0);
}

/// The command layer passes the flat `invoke("send_request", …)` object
/// straight into this type, so its wire shape is the frontend contract:
/// camelCase keys, thread id included, editor context optional.
#[test]
fn send_request_spec_accepts_the_flat_invoke_shape() {
    let spec: SendRequestSpec = serde_json::from_value(json!({
        "prompt": "Explain this.",
        "threadId": "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071",
        "workspaceRoot": "/tmp/project",
        "editorContext": {
            "activeFile": "src/main.rs",
            "languageId": "rust",
            "cursorPosition": { "line": 3, "character": 7 },
            "selection": { "startLine": 3, "endLine": 4, "text": "let x" }
        }
    }))
    .expect("flat invoke shape deserializes");
    assert_eq!(spec.thread_id, "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071");
    assert_eq!(spec.workspace_root.as_deref(), Some("/tmp/project"));
    let context = spec.editor_context.expect("editor context");
    assert_eq!(context.active_file.as_deref(), Some("src/main.rs"));
    assert_eq!(context.cursor_position.map(|c| c.line), Some(3));

    // The minimal shape is prompt + threadId: everything else is optional.
    let minimal: SendRequestSpec =
        serde_json::from_value(json!({ "prompt": "hi", "threadId": "t" }))
            .expect("minimal invoke shape deserializes");
    assert!(minimal.workspace_root.is_none());
    assert!(minimal.editor_context.is_none());
    assert!(
        minimal.model.is_none(),
        "no model selection means the thread's own model"
    );
    assert!(
        minimal.attachments.is_none(),
        "no attachments keeps the pre-media invoke shape"
    );
}

/// The composer's staged uploads ride the same flat invoke shape as an
/// optional `attachments` list: camelCase per-entry keys, the
/// `describeCopy` flag included, and the minimal shape omits the field.
#[test]
fn send_request_spec_accepts_attachments_with_the_describe_copy_flag() {
    let spec: SendRequestSpec = serde_json::from_value(json!({
        "prompt": "see the screenshot",
        "threadId": "t",
        "attachments": [
            {
                "path": "/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/photo-abc.png",
                "filename": "photo.png",
                "mimeType": "image/png",
                "size": 15_728_640
            },
            {
                "path": "/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/photo-def.jpeg",
                "filename": "photo.png",
                "mimeType": "image/jpeg",
                "size": 4_000_000,
                "describeCopy": true
            }
        ]
    }))
    .expect("invoke shape with attachments deserializes");
    let entries = spec.attachments.expect("attachments");
    assert_eq!(entries.len(), 2);
    assert_eq!(
        entries[0].path,
        "/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/photo-abc.png"
    );
    assert_eq!(entries[0].mime_type.as_deref(), Some("image/png"));
    assert_eq!(entries[0].size, Some(15_728_640));
    assert_eq!(entries[0].describe_copy, None);
    assert_eq!(entries[1].describe_copy, Some(true));

    // The registration maps onto the protocol's snake_case wire entry.
    let wire = chibi_protocol::RequestAttachment::from(entries[1].clone());
    let line = serde_json::to_string(&wire).expect("serializes");
    let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
    assert_eq!(value["describe_copy"], true);
    assert_eq!(value["mime_type"], "image/jpeg");
}

/// The model selector's value is part of the same flat invoke shape, and
/// `null` (what the frontend sends when nothing is selected) reads as
/// absent, so the request frame carries no `model` key at all.
#[test]
fn send_request_spec_carries_the_selected_model_or_none() {
    let selected: SendRequestSpec = serde_json::from_value(json!({
        "prompt": "hi",
        "threadId": "t",
        "model": "claude-example",
    }))
    .expect("a selected model deserializes");
    assert_eq!(selected.model.as_deref(), Some("claude-example"));

    let cleared: SendRequestSpec =
        serde_json::from_value(json!({ "prompt": "hi", "threadId": "t", "model": null }))
            .expect("an explicit null deserializes");
    assert_eq!(cleared.model, None);
}

/// The ready payload carries the models capability, so a late window can
/// gate the selector on `get_ready_info` without waiting for an event.
/// The bridge-local `subagents`/`toolEvents` opt-ins ride along as the
/// subagent panel's and tool-call UI's gates.
#[tokio::test]
async fn ready_payload_carries_the_models_capability() {
    let sink = RecordingSink::new();
    let (actor, _public) = test_actor(BridgeMode::Live, 0, Duration::from_millis(10), sink.clone());
    actor.publish_ready(Some(ReadyInfo {
        server_version: Some("1.0.0".to_owned()),
        protocol_version: 1,
        commands: vec!["/help".to_owned()],
        models: true,
        subagents: true,
        tool_events: true,
        media: true,
    }));
    let payload = sink.payloads(EVENT_READY).pop().expect("ready emitted");
    assert_eq!(payload["models"], json!(true));
    assert_eq!(payload["subagents"], json!(true));
    assert_eq!(payload["toolEvents"], json!(true));
    assert_eq!(payload["media"], json!(true));
    assert_eq!(payload["protocolVersion"], json!(1));

    actor.publish_ready(Some(ReadyInfo {
        server_version: None,
        protocol_version: 1,
        commands: Vec::new(),
        models: false,
        subagents: false,
        tool_events: false,
        media: false,
    }));
    let payload = sink.payloads(EVENT_READY).pop().expect("ready emitted");
    assert_eq!(
        payload["models"],
        json!(false),
        "an unadvertised capability is reported, not dropped"
    );
    assert_eq!(payload["subagents"], json!(false));
    assert_eq!(payload["toolEvents"], json!(false));
}

/// Optional payload fields are omitted, never emitted as `null` — the
/// rule applies to object keys, at any depth. Array elements stay verbatim
/// (an intentional `null` inside a list is data, not an absent field).
#[test]
fn no_nulls_strips_optional_object_fields() {
    let payload = no_nulls(json!({
        "a": 1,
        "b": null,
        "c": { "d": null, "e": "x" },
        "f": [ { "g": null, "h": 2 }, null, 3 ],
    }));
    assert_eq!(
        payload,
        json!({ "a": 1, "c": { "e": "x" }, "f": [ { "h": 2 }, null, 3 ] })
    );
}

/// Error codes keep their snake_case wire form (the frontend parses
/// them opaquely; `cancelled` renders as a clean "Cancelled").
#[test]
fn error_code_str_is_snake_case() {
    assert_eq!(error_code_str(&ErrorCode::Cancelled), "cancelled");
    assert_eq!(error_code_str(&ErrorCode::BackendError), "backend_error");
    assert_eq!(
        error_code_str(&ErrorCode::UnsupportedProtocolVersion),
        "unsupported_protocol_version"
    );
}
