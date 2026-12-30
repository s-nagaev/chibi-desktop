//! Streaming delta wire tests.

use crate::protocol::*;

/// The `delta` frame parses exactly (request-scoped, non-terminal) and
/// round-trips with `delta` as the type tag.
#[test]
fn delta_frame_parses_and_round_trips() {
    let frame = r#"{"type":"delta","request_id":"r1","thread_id":42,"text":"hel"}"#;
    let msg: ServerMessage = serde_json::from_str(frame).expect("delta parses");
    assert_eq!(
        msg,
        ServerMessage::Delta {
            request_id: "r1".into(),
            thread_id: 42,
            text: "hel".into(),
        }
    );
    let line = serde_json::to_string(&msg).expect("serializes");
    assert_eq!(
        line,
        r#"{"type":"delta","request_id":"r1","thread_id":42,"text":"hel"}"#
    );
}

/// delta frame: unknown extra fields are ignored (forward compatibility),
/// known fields keep their values.
#[test]
fn delta_extra_unknown_fields_ignored() {
    let frame = r#"{
        "type": "delta",
        "request_id": "r1",
        "thread_id": 42,
        "text": "chunk",
        "future_thing": {"nested": [1, 2, 3]}
    }"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("extra fields ignored") {
        ServerMessage::Delta {
            request_id,
            thread_id,
            text,
        } => {
            assert_eq!(request_id, "r1");
            assert_eq!(thread_id, 42);
            assert_eq!(text, "chunk");
        }
        other => panic!("expected Delta, got {other:?}"),
    }
}

/// delta frame: `request_id`/`thread_id`/`text` are all required — a
/// frame missing any of them fails the parse (the reader drops it and
/// traces it), never silently mapping to an empty/default value.
#[test]
fn delta_missing_required_fields_fail_parse() {
    for frame in [
        r#"{"type":"delta","thread_id":42,"text":"x"}"#,
        r#"{"type":"delta","request_id":"r1","text":"x"}"#,
        r#"{"type":"delta","request_id":"r1","thread_id":42}"#,
        r#"{"type":"delta"}"#,
    ] {
        assert!(
            serde_json::from_str::<ServerMessage>(frame).is_err(),
            "missing-field delta must not parse: {frame}"
        );
    }
}
