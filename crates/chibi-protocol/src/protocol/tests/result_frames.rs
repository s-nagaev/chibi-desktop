//! Error-code and result-frame wire tests.

use crate::protocol::*;

/// the frontend-facing codes the real backend emits
/// for slash-command failures must parse, or the reader drops the frame
/// and the request never terminates.
#[test]
fn frontend_facing_error_codes_parse() {
    let frame =
        r#"{"type":"error","request_id":"r1","code":"invalid_request","message":"bad args"}"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("invalid_request parses") {
        ServerMessage::Error { code, message, .. } => {
            assert_eq!(code, ErrorCode::InvalidRequest);
            assert_eq!(message, "bad args");
        }
        other => panic!("expected Error, got {other:?}"),
    }

    for (wire, expected) in [
        ("backend_error", ErrorCode::BackendError),
        ("rate_limited", ErrorCode::RateLimited),
    ] {
        let frame =
            format!(r#"{{"type":"error","request_id":"r1","code":"{wire}","message":"m"}}"#);
        match serde_json::from_str::<ServerMessage>(&frame).expect("code parses") {
            ServerMessage::Error { code, .. } => assert_eq!(code, expected),
            other => panic!("expected Error, got {other:?}"),
        }
    }
}

/// The frozen v1 codes keep parsing exactly as before.
#[test]
fn protocol_v1_error_codes_still_parse() {
    let frame = r#"{"type":"error","request_id":"r1","code":"request_failed","message":"boom"}"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("request_failed parses") {
        ServerMessage::Error { code, .. } => assert_eq!(code, ErrorCode::RequestFailed),
        other => panic!("expected Error, got {other:?}"),
    }
}

/// Result frame: every field present parses with exact values.
#[test]
fn result_usage_thoughts_full_parse() {
    let frame = r#"{
        "type": "result",
        "request_id": "r1",
        "content": "answer",
        "usage": {"input_tokens": 120, "output_tokens": 45, "context_window": 200000},
        "thoughts": "step by step..."
    }"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("full result parses") {
        ServerMessage::Result {
            usage, thoughts, ..
        } => {
            assert_eq!(
                usage,
                Some(Usage {
                    input_tokens: 120,
                    output_tokens: 45,
                    context_window: Some(200000),
                })
            );
            assert_eq!(thoughts.as_deref(), Some("step by step..."));
        }
        other => panic!("expected Result, got {other:?}"),
    }
}

/// Result frame: partial shapes. `context_window` may be null and
/// `thoughts` may be present without `usage` (and vice versa).
#[test]
fn result_usage_thoughts_partial_parse() {
    let null_window = r#"{
        "type": "result",
        "request_id": "r1",
        "content": "a",
        "usage": {"input_tokens": 1, "output_tokens": 2, "context_window": null}
    }"#;
    match serde_json::from_str::<ServerMessage>(null_window).expect("null window parses") {
        ServerMessage::Result {
            usage, thoughts, ..
        } => {
            assert_eq!(
                usage,
                Some(Usage {
                    input_tokens: 1,
                    output_tokens: 2,
                    context_window: None,
                })
            );
            assert_eq!(thoughts, None);
        }
        other => panic!("expected Result, got {other:?}"),
    }

    let thoughts_only = r#"{
        "type": "result",
        "request_id": "r1",
        "content": "a",
        "thoughts": "hm"
    }"#;
    match serde_json::from_str::<ServerMessage>(thoughts_only).expect("thoughts-only parses") {
        ServerMessage::Result {
            usage, thoughts, ..
        } => {
            assert_eq!(usage, None);
            assert_eq!(thoughts.as_deref(), Some("hm"));
        }
        other => panic!("expected Result, got {other:?}"),
    }
}

/// Result frame: absent usage/thoughts keep parsing (old backend).
#[test]
fn result_usage_thoughts_absent_parse() {
    let frame = r#"{"type":"result","request_id":"r1","content":"a","model":"m","provider":"p"}"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("absent fields parse") {
        ServerMessage::Result {
            usage, thoughts, ..
        } => {
            assert_eq!(usage, None);
            assert_eq!(thoughts, None);
        }
        other => panic!("expected Result, got {other:?}"),
    }
}

/// Result frame: unknown extra fields are ignored.
#[test]
fn result_extra_unknown_fields_ignored() {
    let frame = r#"{
        "type": "result",
        "request_id": "r1",
        "content": "a",
        "usage": {"input_tokens": 3, "output_tokens": 4, "context_window": 8},
        "thoughts": "t",
        "future_thing": {"nested": [1, 2, 3]}
    }"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("extra fields ignored") {
        ServerMessage::Result {
            usage, thoughts, ..
        } => {
            assert_eq!(
                usage,
                Some(Usage {
                    input_tokens: 3,
                    output_tokens: 4,
                    context_window: Some(8),
                })
            );
            assert_eq!(thoughts.as_deref(), Some("t"));
        }
        other => panic!("expected Result, got {other:?}"),
    }
}
