//! Request, message, cwd and models-request wire tests.

use crate::protocol::*;

/// A multi-line prompt travels the JSONL wire with its newlines intact:
/// serialized as escaped `\\n` inside the one physical frame line (a raw
/// newline would break the line framing the backend reads stdin with)
/// and parsed back verbatim. Pins the prompt-corruption class of bugs:
/// a draft shown as two lines must never reach the backend glued into
/// one word-merged line.
#[test]
fn request_prompt_newlines_serialize_escaped_and_round_trip() {
    let msg = ClientMessage::Request {
        request_id: "req-multi-line".into(),
        thread_id: 7,
        prompt: "line one\nline two".into(),
        workspace_root: "/tmp".into(),
        active_file: None,
        selection: None,
        cursor_position: None,
        language_id: None,
        model: None,
        attachments: None,
    };
    let line = serde_json::to_string(&msg).expect("request serializes");
    assert!(
        !line.contains('\n'),
        "the wire frame must stay ONE physical line: {line}"
    );
    assert!(
        line.contains("line one\\nline two"),
        "the newline must travel as an escaped sequence, never dropped: {line}"
    );
    match serde_json::from_str::<ClientMessage>(&line).expect("frame parses") {
        ClientMessage::Request { prompt, .. } => {
            assert_eq!(
                prompt, "line one\nline two",
                "the backend parses back the same multi-line prompt"
            );
        }
        other => panic!("expected Request, got {other:?}"),
    }
}

/// The out-of-band continuation frame parses leniently: only    /// The out-of-band continuation frame parses leniently: only
/// `thread_id` and `content` are required, optional fields default to
/// `None`, and serialization round-trips with `message` as the type tag.
#[test]
fn background_message_frame_parses_and_round_trips() {
    let full = r#"{"type":"message","thread_id":7,"content":"done","model":"m","provider":"p","thoughts":"t"}"#;
    match serde_json::from_str::<ServerMessage>(full).expect("full message frame parses") {
        ServerMessage::Message {
            thread_id,
            content,
            model,
            provider,
            thoughts,
        } => {
            assert_eq!(thread_id, 7);
            assert_eq!(content, "done");
            assert_eq!(model.as_deref(), Some("m"));
            assert_eq!(provider.as_deref(), Some("p"));
            assert_eq!(thoughts.as_deref(), Some("t"));
        }
        other => panic!("expected Message, got {other:?}"),
    }

    let bare = r#"{"type":"message","thread_id":9,"content":"hi"}"#;
    match serde_json::from_str::<ServerMessage>(bare).expect("bare message frame parses") {
        ServerMessage::Message {
            thread_id,
            content,
            model,
            provider,
            thoughts,
        } => {
            assert_eq!(thread_id, 9);
            assert_eq!(content, "hi");
            assert_eq!(model, None);
            assert_eq!(provider, None);
            assert_eq!(thoughts, None);
        }
        other => panic!("expected Message, got {other:?}"),
    }

    let msg = ServerMessage::Message {
        thread_id: 11,
        content: "answer".into(),
        model: None,
        provider: Some("openai".into()),
        thoughts: None,
    };
    let line = serde_json::to_string(&msg).expect("message serializes");
    let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
    assert_eq!(value["type"], "message");
    assert_eq!(value["thread_id"], 11);
    assert_eq!(value["provider"], "openai");
    assert!(
        value.get("model").is_none(),
        "None optionals stay off the wire"
    );
    assert!(
        value.get("thoughts").is_none(),
        "None optionals stay off the wire"
    );
}

/// The `cwd_update` frame parses exactly (thread-scoped, non-terminal)
/// and round-trips with `cwd_update` as the type tag.
#[test]
fn cwd_update_frame_parses_and_round_trips() {
    let frame = r#"{"type":"cwd_update","thread_id":42,"cwd":"/Users/dev/chibi"}"#;
    let msg: ServerMessage = serde_json::from_str(frame).expect("cwd_update parses");
    assert_eq!(
        msg,
        ServerMessage::CwdUpdate {
            thread_id: 42,
            cwd: "/Users/dev/chibi".into(),
        }
    );
    let line = serde_json::to_string(&msg).expect("serializes");
    assert_eq!(
        line,
        r#"{"type":"cwd_update","thread_id":42,"cwd":"/Users/dev/chibi"}"#
    );
}

/// The `get_cwd` catch-up frame serializes the exact wire shape and
/// round-trips; unknown extra fields are tolerated on parse.
#[test]
fn get_cwd_frame_serializes_and_parses() {
    let msg = ClientMessage::GetCwd { thread_id: 42 };
    let line = serde_json::to_string(&msg).expect("get_cwd serializes");
    assert_eq!(line, r#"{"type":"get_cwd","thread_id":42}"#);
    let with_extra = r#"{"type":"get_cwd","thread_id":7,"future_field":1}"#;
    match serde_json::from_str::<ClientMessage>(with_extra).expect("parses") {
        ClientMessage::GetCwd { thread_id } => assert_eq!(thread_id, 7),
        other => panic!("expected GetCwd, got {other:?}"),
    }
}

/// The `models` request frame carries a mandatory `request_id` and an
/// optional `thread_id`: it is omitted from the wire when absent, parses
/// back to `None`, and the mandatory field is enforced by the type.
#[test]
fn models_request_frame_serializes_and_parses() {
    let bare = ClientMessage::Models {
        request_id: "m1".into(),
        thread_id: None,
    };
    let line = serde_json::to_string(&bare).expect("models serializes");
    assert_eq!(line, r#"{"type":"models","request_id":"m1"}"#);
    assert_eq!(
        serde_json::from_str::<ClientMessage>(&line).expect("parses"),
        bare
    );

    let threaded = ClientMessage::Models {
        request_id: "m2".into(),
        thread_id: Some(7),
    };
    let line = serde_json::to_string(&threaded).expect("models serializes");
    assert_eq!(line, r#"{"type":"models","request_id":"m2","thread_id":7}"#);
    assert_eq!(
        serde_json::from_str::<ClientMessage>(&line).expect("parses"),
        threaded
    );

    // `request_id` is required: a frame without it fails at the type
    // level (the backend answers `malformed_request`).
    assert!(serde_json::from_str::<ClientMessage>(r#"{"type":"models"}"#).is_err());
}
