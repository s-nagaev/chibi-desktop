//! Foreground tool_event wire tests.

use crate::protocol::*;

/// `tool_event` frame: the `start` shape carries `name` and `args`; the
/// `end` shape carries `name`, `ok` and an optional `result_preview`.
/// Both round-trip byte-compatibly (absent optionals stay off the wire).
#[test]
fn tool_event_start_and_end_parse_and_round_trip() {
    let start = r#"{"type":"tool_event","request_id":"r1","phase":"start","name":"read_file","args":{"file_path":"/tmp/notes.md"}}"#;
    let msg: ServerMessage = serde_json::from_str(start).expect("start parses");
    match &msg {
        ServerMessage::ToolEvent {
            request_id,
            phase,
            name,
            args,
            ok,
            result_preview,
            subagent_name,
        } => {
            assert_eq!(request_id, "r1");
            assert_eq!(*phase, ToolEventPhase::Start);
            assert_eq!(name, "read_file");
            assert_eq!(args.as_ref().unwrap()["file_path"], "/tmp/notes.md");
            assert_eq!(*ok, None);
            assert_eq!(*result_preview, None);
            assert_eq!(*subagent_name, None, "a non-delegation call is unlabeled");
        }
        other => panic!("expected ToolEvent, got {other:?}"),
    }
    assert_eq!(
        serde_json::to_value(&msg).unwrap(),
        serde_json::from_str::<serde_json::Value>(start).unwrap(),
        "the start frame re-serializes without inventing ok/result_preview"
    );

    let end = r##"{"type":"tool_event","request_id":"r1","phase":"end","name":"read_file","ok":true,"result_preview":"# Notes"}"##;
    let msg: ServerMessage = serde_json::from_str(end).expect("end parses");
    match &msg {
        ServerMessage::ToolEvent {
            phase,
            name,
            args,
            ok,
            result_preview,
            ..
        } => {
            assert_eq!(*phase, ToolEventPhase::End);
            assert_eq!(name, "read_file");
            assert_eq!(*ok, Some(true));
            assert_eq!(result_preview.as_deref(), Some("# Notes"));
            assert_eq!(*args, None);
        }
        other => panic!("expected ToolEvent, got {other:?}"),
    }
    assert_eq!(
        serde_json::to_value(&msg).unwrap(),
        serde_json::from_str::<serde_json::Value>(end).unwrap(),
        "the end frame re-serializes without inventing args"
    );
}

/// `tool_event` frame: an `end` without `result_preview` (the backend
/// omits it when there is nothing to preview) and a `start` with an empty
/// args mapping both parse tolerantly.
#[test]
fn tool_event_tolerates_absent_preview_and_empty_args() {
    let end = r#"{"type":"tool_event","request_id":"r2","phase":"end","name":"bash","ok":false}"#;
    match serde_json::from_str::<ServerMessage>(end).expect("preview-less end parses") {
        ServerMessage::ToolEvent {
            phase,
            ok,
            result_preview,
            args,
            ..
        } => {
            assert_eq!(phase, ToolEventPhase::End);
            assert_eq!(ok, Some(false));
            assert_eq!(result_preview, None);
            assert_eq!(args, None);
        }
        other => panic!("expected ToolEvent, got {other:?}"),
    }

    let start =
        r#"{"type":"tool_event","request_id":"r2","phase":"start","name":"bash","args":{}}"#;
    match serde_json::from_str::<ServerMessage>(start).expect("empty-args start parses") {
        ServerMessage::ToolEvent { args, ok, .. } => {
            assert_eq!(args, Some(serde_json::json!({})));
            assert_eq!(ok, None);
        }
        other => panic!("expected ToolEvent, got {other:?}"),
    }
}

/// The tolerance contract: a `tool_event` carrying fields this client does
/// not know (a forward protocol addition) still parses and keeps every
/// known value.
#[test]
fn tool_event_extra_unknown_fields_ignored() {
    let frame = r#"{
        "type": "tool_event",
        "request_id": "r1",
        "phase": "end",
        "name": "read_file",
        "ok": true,
        "result_preview": "preview",
        "future_thing": {"nested": [1, 2, 3]},
        "duration_ms": 42
    }"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("extra fields ignored") {
        ServerMessage::ToolEvent {
            request_id,
            phase,
            name,
            ok,
            result_preview,
            ..
        } => {
            assert_eq!(request_id, "r1");
            assert_eq!(phase, ToolEventPhase::End);
            assert_eq!(name, "read_file");
            assert_eq!(ok, Some(true));
            assert_eq!(result_preview.as_deref(), Some("preview"));
        }
        other => panic!("expected ToolEvent, got {other:?}"),
    }
}

/// The backend's 2000-char caps travel verbatim: an oversize `args`
/// mapping arrives as the explicit `{"_truncated": true}` marker and a
/// 2000-char `result_preview` is carried unmodified (the client performs
/// no re-validation or re-capping).
#[test]
fn tool_event_backend_caps_are_carried_verbatim() {
    let start = r#"{"type":"tool_event","request_id":"r1","phase":"start","name":"bash","args":{"_truncated":true}}"#;
    match serde_json::from_str::<ServerMessage>(start).expect("truncated args parse") {
        ServerMessage::ToolEvent { args, .. } => {
            assert_eq!(args, Some(serde_json::json!({ "_truncated": true })));
        }
        other => panic!("expected ToolEvent, got {other:?}"),
    }

    let preview = "x".repeat(2000);
    let line = serde_json::json!({
        "type": "tool_event",
        "request_id": "r1",
        "phase": "end",
        "name": "bash",
        "ok": true,
        "result_preview": preview,
    })
    .to_string();
    match serde_json::from_str::<ServerMessage>(&line).expect("full-size preview parses") {
        ServerMessage::ToolEvent { result_preview, .. } => {
            assert_eq!(result_preview.as_deref(), Some(preview.as_str()));
            assert_eq!(result_preview.unwrap().chars().count(), 2000);
        }
        other => panic!("expected ToolEvent, got {other:?}"),
    }
}

/// `tool_event.subagent_name` (a delegation call's human-readable row
/// label) parses when present and stays off the wire when absent, so an
/// old backend frame and a new client (and the reverse) stay compatible.
#[test]
fn tool_event_subagent_name_is_optional_and_round_trips() {
    let with = r#"{"type":"tool_event","request_id":"r1","phase":"start","name":"delegate_task","args":{},"subagent_name":"explore-transport"}"#;
    let msg: ServerMessage = serde_json::from_str(with).expect("subagent_name parses");
    match &msg {
        ServerMessage::ToolEvent { subagent_name, .. } => {
            assert_eq!(subagent_name.as_deref(), Some("explore-transport"));
        }
        other => panic!("expected ToolEvent, got {other:?}"),
    }
    assert_eq!(
        serde_json::to_value(&msg).unwrap(),
        serde_json::from_str::<serde_json::Value>(with).unwrap()
    );

    let without =
        r#"{"type":"tool_event","request_id":"r1","phase":"end","name":"delegate_task","ok":true}"#;
    let msg: ServerMessage = serde_json::from_str(without).expect("legacy frame parses");
    let back = serde_json::to_value(&msg).unwrap();
    assert!(
        back.get("subagent_name").is_none(),
        "an absent subagent_name must not be invented on the wire: {back}"
    );
}

/// `request_id`, `phase` and `name` are required on `tool_event`: a frame
/// missing any of them fails at the type level, and an unknown `phase`
/// value is rejected (strict enum policy, like every other wire enum).
#[test]
fn tool_event_missing_required_fields_and_bad_phase_fail_parse() {
    for frame in [
        r#"{"type":"tool_event","phase":"start","name":"bash"}"#,
        r#"{"type":"tool_event","request_id":"r1","name":"bash"}"#,
        r#"{"type":"tool_event","request_id":"r1","phase":"start"}"#,
        r#"{"type":"tool_event","request_id":"r1","phase":"exploded","name":"bash"}"#,
    ] {
        assert!(
            serde_json::from_str::<ServerMessage>(frame).is_err(),
            "must not parse: {frame}"
        );
    }
}
