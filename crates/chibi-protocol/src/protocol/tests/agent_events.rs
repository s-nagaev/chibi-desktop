//! Mid-turn agent_event wire tests.

use crate::protocol::*;

/// agent_event frame: every field present parses with exact values.
#[test]
fn agent_event_full_parse() {
    let frame = r#"{
        "type": "agent_event",
        "request_id": "r1",
        "event": "started",
        "active": 2,
        "total": 5,
        "name": "researcher"
    }"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("full agent_event parses") {
        ServerMessage::AgentEvent {
            request_id,
            event,
            active,
            total,
            name,
            id,
        } => {
            assert_eq!(request_id, "r1");
            assert_eq!(event, AgentEventKind::Started);
            assert_eq!(active, 2);
            assert_eq!(total, 5);
            assert_eq!(name.as_deref(), Some("researcher"));
            assert_eq!(id, None, "a v1 backend without per-instance ids");
        }
        other => panic!("expected AgentEvent, got {other:?}"),
    }
}

/// agent_event frame: minimal shape without `name` (optional field).
#[test]
fn agent_event_minimal_parse() {
    let frame =
        r#"{"type":"agent_event","request_id":"r1","event":"finished","active":0,"total":3}"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("minimal agent_event parses") {
        ServerMessage::AgentEvent {
            request_id,
            event,
            active,
            total,
            name,
            id,
        } => {
            assert_eq!(request_id, "r1");
            assert_eq!(event, AgentEventKind::Finished);
            assert_eq!(active, 0);
            assert_eq!(total, 3);
            assert_eq!(name, None);
            assert_eq!(id, None);
        }
        other => panic!("expected AgentEvent, got {other:?}"),
    }
}

/// agent_event frame: missing optional/optional-ish fields default
/// tolerantly (`active`/`total` to 0, `name` to None).
#[test]
fn agent_event_defaults_tolerant_parse() {
    let frame = r#"{"type":"agent_event","request_id":"r1","event":"started"}"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("tolerant agent_event parses") {
        ServerMessage::AgentEvent {
            event,
            active,
            total,
            name,
            ..
        } => {
            assert_eq!(event, AgentEventKind::Started);
            assert_eq!(active, 0);
            assert_eq!(total, 0);
            assert_eq!(name, None);
        }
        other => panic!("expected AgentEvent, got {other:?}"),
    }
}

/// agent_event frame: unknown extra fields are ignored (forward
/// compatibility), known fields keep their values.
#[test]
fn agent_event_extra_unknown_fields_ignored() {
    let frame = r#"{
        "type": "agent_event",
        "request_id": "r1",
        "event": "finished",
        "active": 1,
        "total": 2,
        "name": null,
        "future_thing": {"nested": [1, 2, 3]}
    }"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("extra fields ignored") {
        ServerMessage::AgentEvent {
            event,
            active,
            total,
            name,
            ..
        } => {
            assert_eq!(event, AgentEventKind::Finished);
            assert_eq!(active, 1);
            assert_eq!(total, 2);
            assert_eq!(name, None);
        }
        other => panic!("expected AgentEvent, got {other:?}"),
    }
}

/// agent_event frame: a bad `event` value fails the parse — strict enum
/// policy, matching every other wire enum in this module. The reader's
/// diag-warning path (task-1 hardening) catches the dropped line.
#[test]
fn agent_event_bad_event_value_fails_parse() {
    let frame = r#"{"type":"agent_event","request_id":"r1","event":"exploded"}"#;
    assert!(
        serde_json::from_str::<ServerMessage>(frame).is_err(),
        "unknown event kind must not parse"
    );
}

/// agent_event frames survive a serde round-trip with values intact.
#[test]
fn agent_event_round_trips() {
    let frame = r#"{"type":"agent_event","request_id":"r1","event":"started","active":2,"total":5,"name":"scout"}"#;
    let msg: ServerMessage = serde_json::from_str(frame).expect("parses");
    let line = serde_json::to_string(&msg).expect("serializes");
    match serde_json::from_str::<ServerMessage>(&line).expect("round-trips") {
        ServerMessage::AgentEvent {
            request_id,
            event,
            active,
            total,
            name,
            id,
        } => {
            assert_eq!(request_id, "r1");
            assert_eq!(event, AgentEventKind::Started);
            assert_eq!(active, 2);
            assert_eq!(total, 5);
            assert_eq!(name.as_deref(), Some("scout"));
            assert_eq!(id, None);
        }
        other => panic!("expected AgentEvent, got {other:?}"),
    }
}

/// `agent_event` with a per-instance `id` parses and carries the id
/// through a round-trip; without it the field stays off the wire.
#[test]
fn agent_event_id_parses_and_round_trips() {
    let with_id = r#"{"type":"agent_event","request_id":"r1","event":"started","active":1,"total":1,"name":"gpt-example","id":"5f0d6c1e4b8a4c2f8e7d3a1b9c0d2e4f"}"#;
    let msg: ServerMessage = serde_json::from_str(with_id).expect("id-bearing frame parses");
    match &msg {
        ServerMessage::AgentEvent { id, .. } => {
            assert_eq!(id.as_deref(), Some("5f0d6c1e4b8a4c2f8e7d3a1b9c0d2e4f"));
        }
        other => panic!("expected AgentEvent, got {other:?}"),
    }
    assert_eq!(
        serde_json::to_value(&msg).unwrap(),
        serde_json::from_str::<serde_json::Value>(with_id).unwrap()
    );

    let without_id = r#"{"type":"agent_event","request_id":"r1","event":"finished","active":0,"total":1,"name":"gpt-example"}"#;
    let msg: ServerMessage = serde_json::from_str(without_id).expect("legacy frame parses");
    let back = serde_json::to_value(&msg).unwrap();
    assert!(
        back.get("id").is_none(),
        "an absent id must not be invented on the wire: {back}"
    );
}
