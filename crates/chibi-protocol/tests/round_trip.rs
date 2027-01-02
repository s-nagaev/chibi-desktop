//! Serde round-trip coverage for every frame type, plus wire-format
//! exactness: compact JSON (`,`/`:` separators, no spaces), matching the
//! backend's `separators=(",", ":")` JSONL framing.

use chibi_protocol::{
    AgentEventKind, Capabilities, ClientCapabilities, ClientInfo, ClientMessage, CursorPosition,
    DefaultModel, ErrorCode, ModelEntry, ProtocolVersion, Selection, ServerInfo, ServerMessage,
    StatusState, ToolEventPhase, Usage,
};

/// Every client → server frame type defined in protocol.rs, as a canonical
/// (fully-populated) value.
fn client_frames() -> Vec<ClientMessage> {
    vec![
        ClientMessage::Initialize {
            protocol_version: ProtocolVersion::CURRENT,
            client: Some(ClientInfo {
                name: "chibi-desktop".into(),
                version: "0.1.0".into(),
            }),
            capabilities: Some(ClientCapabilities {
                thoughts: true,
                subagents: true,
                background_messages: true,
                cwd_updates: true,
                streaming: true,
                thread_renames: true,
                tool_events: true,
                media: true,
                file_viewer: true,
            }),
        },
        ClientMessage::Request {
            request_id: "01HXY9K1ABCDEFGH".into(),
            thread_id: 3,
            prompt: "line one\nline two".into(),
            workspace_root: "/tmp".into(),
            active_file: Some("src/main.rs".into()),
            selection: Some(Selection {
                start_line: 10,
                end_line: 14,
                text: "fn main() {}".into(),
            }),
            cursor_position: Some(CursorPosition {
                line: 10,
                character: 8,
            }),
            language_id: Some("rust".into()),
            model: Some("gpt-example".into()),
            attachments: None,
        },
        // Same request without a model selection: the optional field stays
        // off the wire and round-trips through `None`.
        ClientMessage::Request {
            request_id: "01HXY9K1NOMODEL0".into(),
            thread_id: 4,
            prompt: "plain".into(),
            workspace_root: "/tmp".into(),
            active_file: None,
            selection: None,
            cursor_position: None,
            language_id: None,
            model: None,
            attachments: None,
        },
        ClientMessage::Models {
            request_id: "01HXY9K5MODELS0".into(),
            thread_id: Some(3),
        },
        // The thread selector is optional and omitted when absent.
        ClientMessage::Models {
            request_id: "01HXY9K5MODELS1".into(),
            thread_id: None,
        },
        ClientMessage::GetCwd { thread_id: 42 },
        ClientMessage::Cancel {
            request_id: "01HXY9K2CANCEL00".into(),
        },
        ClientMessage::Shutdown {},
    ]
}

/// Every server → client frame type defined in protocol.rs, as a canonical
/// (fully-populated) value.
fn server_frames() -> Vec<ServerMessage> {
    vec![
        ServerMessage::Ready {
            protocol_version: ProtocolVersion::CURRENT,
            server: Some(ServerInfo {
                name: "chibi".into(),
                version: "1.0.0".into(),
            }),
            capabilities: Some(Capabilities {
                commands: vec!["/reset".into(), "/model".into()],
                models: true,
                media: true,
            }),
        },
        ServerMessage::Status {
            request_id: "01HXY9K1ABCDEFGH".into(),
            state: StatusState::Running,
        },
        ServerMessage::AgentEvent {
            request_id: "01HXY9K1ABCDEFGH".into(),
            event: AgentEventKind::Started,
            active: 2,
            total: 5,
            name: Some("researcher".into()),
            id: Some("5f0d6c1e4b8a4c2f8e7d3a1b9c0d2e4f".into()),
        },
        // Tool-call lifecycle: the `start` shape carries `name` + `args`, the
        // `end` shape `name` + `ok` + an optional `result_preview`; both share
        // the minted `tool_call_id` and the subagent attribution (null here,
        // parent-level).
        ServerMessage::ToolEvent {
            request_id: "01HXY9K1ABCDEFGH".into(),
            phase: ToolEventPhase::Start,
            name: "read_file".into(),
            args: Some(serde_json::json!({ "file_path": "/tmp/notes.md" })),
            ok: None,
            result_preview: None,
            subagent_name: None,
            tool_call_id: Some("call-1".into()),
            subagent_id: None,
        },
        ServerMessage::ToolEvent {
            request_id: "01HXY9K1ABCDEFGH".into(),
            phase: ToolEventPhase::End,
            name: "read_file".into(),
            args: None,
            ok: Some(true),
            result_preview: Some("# Notes".into()),
            subagent_name: None,
            tool_call_id: Some("call-1".into()),
            subagent_id: None,
        },
        // A subagent-internal call: the attribution marker rides along and
        // round-trips intact.
        ServerMessage::ToolEvent {
            request_id: "01HXY9K1ABCDEFGH".into(),
            phase: ToolEventPhase::Start,
            name: "read_file".into(),
            args: Some(serde_json::json!({ "file_path": "/tmp/notes.md" })),
            ok: None,
            result_preview: None,
            subagent_name: None,
            tool_call_id: Some("call-2".into()),
            subagent_id: Some("sa-abc123".into()),
        },
        ServerMessage::Delta {
            request_id: "01HXY9K1ABCDEFGH".into(),
            thread_id: 3,
            text: "hel".into(),
        },
        ServerMessage::Result {
            request_id: "01HXY9K1ABCDEFGH".into(),
            content: "the answer".into(),
            model: Some("gpt-example".into()),
            provider: Some("openai".into()),
            usage: Some(Usage {
                input_tokens: 120,
                output_tokens: 45,
                context_window: Some(200_000),
            }),
            thoughts: Some("step by step".into()),
        },
        ServerMessage::Message {
            thread_id: 11,
            content: "continuation answer".into(),
            model: Some("gpt-example".into()),
            provider: Some("openai".into()),
            thoughts: None,
        },
        ServerMessage::CwdUpdate {
            thread_id: 42,
            cwd: "/Users/dev/chibi".into(),
        },
        ServerMessage::ThreadRenamed {
            thread_id: 42,
            name: "Refactor auth module".into(),
        },
        // The `show_file` frame: a canonical signature of the tool's request,
        // carrying the owning request id when the tool ran inside one.
        ServerMessage::ShowFile {
            request_id: Some("01HXY9KSHOWFILE".into()),
            thread_id: 42,
            path: "/Users/dev/notes.md".into(),
        },
        // The same frame outside a request context: the backend spells the
        // `request_id` out as null instead of omitting the key.
        ServerMessage::ShowFile {
            request_id: None,
            thread_id: 42,
            path: "/Users/dev/notes.md".into(),
        },
        ServerMessage::ModelsResult {
            request_id: "01HXY9K5MODELS0".into(),
            models: vec![
                ModelEntry {
                    name: "gpt-example".into(),
                    provider: "openai".into(),
                    display_name: "GPT-Example".into(),
                    active: true,
                    image_generation: false,
                },
                ModelEntry {
                    name: "qwen-fake".into(),
                    provider: "alibaba".into(),
                    display_name: "Qwen-Fake".into(),
                    active: false,
                    image_generation: true,
                },
            ],
            default: Some(DefaultModel {
                provider: "openai".into(),
                model: "gpt-example".into(),
            }),
        },
        // No configured chat provider: `default` is null on the wire and
        // parses back to `None`.
        ServerMessage::ModelsResult {
            request_id: "01HXY9K5MODELS1".into(),
            models: vec![],
            default: None,
        },
        ServerMessage::Error {
            request_id: Some("01HXY9K1ABCDEFGH".into()),
            code: ErrorCode::RequestFailed,
            server_protocol_version: None,
            message: "boom".into(),
        },
        ServerMessage::Error {
            request_id: None,
            code: ErrorCode::UnsupportedProtocolVersion,
            server_protocol_version: Some(99),
            message: "unsupported protocol version".into(),
        },
    ]
}

/// Client → server: every frame type round-trips through the JSONL wire
/// with all fields intact.
#[test]
fn every_client_frame_round_trips() {
    for msg in client_frames() {
        let line = serde_json::to_string(&msg).expect("serializes");
        let back: ClientMessage =
            serde_json::from_str(&line).expect("deserializes from its own wire bytes");
        assert_eq!(back, msg, "round-trip changed the frame: {line}");
    }
}

/// Server → client: every frame type round-trips through the JSONL wire
/// with all fields intact (both `Error` spellings included: request-scoped
/// and global `request_id: null`).
#[test]
fn every_server_frame_round_trips() {
    for msg in server_frames() {
        let line = serde_json::to_string(&msg).expect("serializes");
        let back: ServerMessage =
            serde_json::from_str(&line).expect("deserializes from its own wire bytes");
        assert_eq!(back, msg, "round-trip changed the frame: {line}");
    }
}

/// Wire-format exactness: compact JSON only — no whitespace after `,` or
/// `:`, one physical line per frame. The backend frames with
/// `separators=(",", ":")`; the client must speak byte-identically.
#[test]
fn wire_format_is_compact_json_no_spaces() {
    for msg in client_frames() {
        let line = serde_json::to_string(&msg).expect("serializes");
        assert!(
            !line.contains(", ") && !line.contains(": "),
            "frame must be compact JSON (no separator spaces): {line}"
        );
        assert!(
            !line.contains('\n'),
            "frame must stay one physical line: {line}"
        );
    }
    for msg in server_frames() {
        let line = serde_json::to_string(&msg).expect("serializes");
        assert!(
            !line.contains(", ") && !line.contains(": "),
            "frame must be compact JSON (no separator spaces): {line}"
        );
        assert!(
            !line.contains('\n'),
            "frame must stay one physical line: {line}"
        );
    }
}

/// Wire-format exactness against a canonical backend frame: serializing the
/// parsed frame reproduces the backend's compact bytes exactly (not just
/// semantically-equal JSON).
#[test]
fn serialization_matches_backend_compact_bytes() {
    let backend_line = r#"{"type":"status","request_id":"r1","state":"running"}"#;
    let msg: ServerMessage = serde_json::from_str(backend_line).expect("parses");
    assert_eq!(serde_json::to_string(&msg).unwrap(), backend_line);

    let backend_line = r#"{"type":"initialize","protocol_version":1,"client":{"name":"chibi-vscode","version":"0.1.0"},"capabilities":{"streaming":true}}"#;
    let msg: ClientMessage = serde_json::from_str(backend_line).expect("parses");
    assert_eq!(serde_json::to_string(&msg).unwrap(), backend_line);
}

/// Protocol version enforcement: the type accepts only the literal `1`.
#[test]
fn protocol_version_rejects_everything_but_one() {
    for bad in [0u64, 2, 99] {
        let line = format!(r#"{{"type":"initialize","protocol_version":{bad}}}"#);
        assert!(
            serde_json::from_str::<ClientMessage>(&line).is_err(),
            "protocol version {bad} must not parse"
        );
    }
}

/// The `models` request frame serializes the exact wire shape: `request_id`
/// always present, `thread_id` only when a thread is named. A frame without a
/// selection round-trips byte-for-byte against the canonical fixture shape.
#[test]
fn models_request_frame_wire_shape() {
    let with_thread = ClientMessage::Models {
        request_id: "01HXY9K5MODELS0".into(),
        thread_id: Some(3),
    };
    assert_eq!(
        serde_json::to_string(&with_thread).unwrap(),
        r#"{"type":"models","request_id":"01HXY9K5MODELS0","thread_id":3}"#
    );

    let without_thread = ClientMessage::Models {
        request_id: "01HXY9K5MODELS0".into(),
        thread_id: None,
    };
    let line = serde_json::to_string(&without_thread).unwrap();
    assert_eq!(line, r#"{"type":"models","request_id":"01HXY9K5MODELS0"}"#);
    assert_eq!(
        serde_json::from_str::<ClientMessage>(&line).unwrap(),
        without_thread
    );
}

/// The optional `request.model` field: present when a selection is made,
/// absent (not `null`) when there is none, and both spellings parse.
#[test]
fn request_model_field_serializes_only_when_selected() {
    let with_model = ClientMessage::Request {
        request_id: "R".into(),
        thread_id: 1,
        prompt: "hi".into(),
        workspace_root: "/w".into(),
        active_file: None,
        selection: None,
        cursor_position: None,
        language_id: None,
        model: Some("gpt-example".into()),
        attachments: None,
    };
    let without_model = ClientMessage::Request {
        request_id: "R".into(),
        thread_id: 1,
        prompt: "hi".into(),
        workspace_root: "/w".into(),
        active_file: None,
        selection: None,
        cursor_position: None,
        language_id: None,
        model: None,
        attachments: None,
    };

    let value = serde_json::to_value(&with_model).unwrap();
    assert_eq!(value["model"], "gpt-example");
    let value = serde_json::to_value(&without_model).unwrap();
    assert!(
        value.get("model").is_none(),
        "an absent selection must stay off the wire: {value}"
    );

    // A frame carrying the key, one carrying an explicit `null`, and one
    // omitting it all parse: the first yields the selection, the other two
    // yield `None`.
    let with_key = r#"{"type":"request","request_id":"R","thread_id":1,"prompt":"hi","workspace_root":"/w","model":"gpt-example"}"#;
    match serde_json::from_str::<ClientMessage>(with_key).unwrap() {
        ClientMessage::Request { model, .. } => assert_eq!(model.as_deref(), Some("gpt-example")),
        other => panic!("expected Request, got {other:?}"),
    }
    let with_null = r#"{"type":"request","request_id":"R","thread_id":1,"prompt":"hi","workspace_root":"/w","model":null}"#;
    match serde_json::from_str::<ClientMessage>(with_null).unwrap() {
        ClientMessage::Request { model, .. } => assert_eq!(model, None),
        other => panic!("expected Request, got {other:?}"),
    }
    let omitted =
        r#"{"type":"request","request_id":"R","thread_id":1,"prompt":"hi","workspace_root":"/w"}"#;
    match serde_json::from_str::<ClientMessage>(omitted).unwrap() {
        ClientMessage::Request { model, .. } => assert_eq!(model, None),
        other => panic!("expected Request, got {other:?}"),
    }
}
