//! Serde round-trip coverage for every frame type, plus wire-format
//! exactness: compact JSON (`,`/`:` separators, no spaces), matching the
//! backend's `separators=(",", ":")` JSONL framing.

use chibi_protocol::{
    AgentEventKind, Capabilities, ClientCapabilities, ClientInfo, ClientMessage, CursorPosition,
    ErrorCode, ProtocolVersion, Selection, ServerInfo, ServerMessage, StatusState, Usage,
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
