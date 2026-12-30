//! Initialize/handshake capability wire tests.

use crate::protocol::*;

/// Handshake: the client's initialize frame carries
/// `capabilities: {"thoughts": true, "subagents": true,
/// "background_messages": true, "cwd_updates": true, "streaming": true,
/// "thread_renames": true, "tool_events": true, "media": true,
/// "file_viewer": true}` on the wire, protocol_version 1.
#[test]
fn initialize_serializes_client_capabilities() {
    let msg = ClientMessage::Initialize {
        protocol_version: ProtocolVersion::CURRENT,
        client: Some(ClientInfo {
            name: "chibi-tui".into(),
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
    };
    let line = serde_json::to_string(&msg).expect("initialize serializes");
    let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
    assert_eq!(value["protocol_version"], 1);
    assert_eq!(value["capabilities"]["thoughts"], true);
    assert_eq!(value["capabilities"]["subagents"], true);
    assert_eq!(value["capabilities"]["background_messages"], true);
    assert_eq!(value["capabilities"]["cwd_updates"], true);
    assert_eq!(value["capabilities"]["streaming"], true);
    assert_eq!(value["capabilities"]["thread_renames"], true);
    assert_eq!(value["capabilities"]["tool_events"], true);
    assert_eq!(value["capabilities"]["file_viewer"], true);

    // Deserializing it back keeps the capabilities (round-trip sanity).
    match serde_json::from_str::<ClientMessage>(&line).expect("round-trips") {
        ClientMessage::Initialize { capabilities, .. } => {
            assert_eq!(
                capabilities,
                Some(ClientCapabilities {
                    thoughts: true,
                    subagents: true,
                    background_messages: true,
                    cwd_updates: true,
                    streaming: true,
                    thread_renames: true,
                    tool_events: true,
                    media: true,
                    file_viewer: true,
                })
            );
        }
        other => panic!("expected Initialize, got {other:?}"),
    }
}

/// An old fixture initialize without capabilities still parses.
#[test]
fn initialize_without_capabilities_parses() {
    let frame = r#"{"type":"initialize","protocol_version":1}"#;
    match serde_json::from_str::<ClientMessage>(frame).expect("legacy initialize parses") {
        ClientMessage::Initialize { capabilities, .. } => assert_eq!(capabilities, None),
        other => panic!("expected Initialize, got {other:?}"),
    }
}

/// An old-style capabilities object without `streaming` still parses:
/// `#[serde(default)]` maps the absent flag to `false` instead of
/// failing the handshake parse (backward compatibility with frames
/// written before the flag existed).
#[test]
fn initialize_capabilities_without_streaming_parse_with_default_false() {
    let frame = r#"{"type":"initialize","protocol_version":1,"capabilities":{"thoughts":true,"subagents":true,"background_messages":true,"cwd_updates":true}}"#;
    match serde_json::from_str::<ClientMessage>(frame).expect("old capabilities parse") {
        ClientMessage::Initialize { capabilities, .. } => {
            let caps = capabilities.expect("capabilities present");
            assert!(!caps.streaming, "absent flag defaults to false");
        }
        other => panic!("expected Initialize, got {other:?}"),
    }
}

/// Canonical handshake frames carry only the flags the client opted
/// into: absent flags parse as `false` AND are omitted again on
/// re-serialization, so a partial capability object round-trips to the
/// exact same bytes (the canonical fixtures' contract).
#[test]
fn partial_capability_object_round_trips_without_inventing_flags() {
    let frame = r#"{"type":"initialize","protocol_version":1,"capabilities":{"streaming":true}}"#;
    let msg: ClientMessage = serde_json::from_str(frame).expect("partial caps parse");
    match &msg {
        ClientMessage::Initialize { capabilities, .. } => {
            let caps = capabilities.expect("capabilities present");
            assert!(caps.streaming, "declared flag parses true");
            assert!(!caps.thoughts && !caps.subagents, "absent flags mean off");
            assert!(
                !caps.background_messages && !caps.cwd_updates,
                "absent flags mean off"
            );
            assert!(
                !caps.thread_renames && !caps.tool_events,
                "absent flags mean off"
            );
            assert!(!caps.media && !caps.file_viewer, "absent flags mean off");
        }
        other => panic!("expected Initialize, got {other:?}"),
    }
    let back = serde_json::to_string(&msg).expect("re-serializes");
    assert_eq!(back, frame, "disabled flags must not appear on the wire");
}

/// `ready.capabilities.models` is a lenient flag: absent means `false`
/// (old backend), `true` parses as advertised.
#[test]
fn capabilities_models_flag_is_lenient() {
    let legacy = r#"{"type":"ready","protocol_version":1,"capabilities":{"commands":["/model"]}}"#;
    match serde_json::from_str::<ServerMessage>(legacy).expect("legacy ready parses") {
        ServerMessage::Ready { capabilities, .. } => {
            assert!(!capabilities.expect("caps present").models);
        }
        other => panic!("expected Ready, got {other:?}"),
    }

    let modern = r#"{"type":"ready","protocol_version":1,"capabilities":{"commands":["/model"],"models":true}}"#;
    match serde_json::from_str::<ServerMessage>(modern).expect("modern ready parses") {
        ServerMessage::Ready { capabilities, .. } => {
            assert!(capabilities.expect("caps present").models);
        }
        other => panic!("expected Ready, got {other:?}"),
    }
}
