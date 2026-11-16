//! Fixture-driven conformance tests over the 15-file fixture union set
//! (`tests/fixtures/ide_protocol/`).
//!
//! The fixtures are canonical copies of the chibi repo's
//! `tests/fixtures/ide_protocol/` — do not edit them here; fix them
//! upstream and re-copy. `tests/fixture_drift.rs` guards the copy.
//!
//! The union set includes `valid_thread_renamed_*`, which the chibi-tui
//! fixture dir lacked. The desktop client does NOT declare the
//! `thread_renames` capability in v1 (design-doc section 8.4 / appendix A),
//! so the backend never sends `thread_renamed` frames to it: the
//! `thread_renamed` output frame is outside the protocol type set and the
//! test only asserts the rest of that session round-trips.

use std::fs;
use std::path::{Path, PathBuf};

use chibi_protocol::{ClientMessage, ModelEntry, ProtocolVersion, ServerMessage, StatusState};

fn fixtures_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/ide_protocol")
}

fn read_lines(name: &str) -> Vec<String> {
    let path = fixtures_dir().join(name);
    let raw = fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
    raw.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Parse a JSONL line as a `serde_json::Value` (for semantic comparison).
fn value(line: &str) -> serde_json::Value {
    serde_json::from_str(line).unwrap_or_else(|e| panic!("fixture line is not JSON: {e}"))
}

/// Generic round-trip over a valid-input fixture: parse each line as a
/// `ClientMessage`, re-serialize, compare semantically (key order is
/// irrelevant in JSON objects).
fn assert_client_fixture_roundtrips(name: &str) {
    for line in read_lines(name) {
        let msg: ClientMessage = serde_json::from_str(&line)
            .unwrap_or_else(|e| panic!("{name}: client frame failed to parse: {e}\n{line}"));
        assert_eq!(
            serde_json::to_value(&msg).unwrap(),
            value(&line),
            "round-trip mismatch for: {line}"
        );
    }
}

/// Generic round-trip over a valid-output fixture: parse each line as a
/// `ServerMessage`, re-serialize, compare semantically. Lines whose `type`
/// is not in the protocol v1 type set (currently only `thread_renamed` for
/// clients that never declare the capability) are skipped: the backend
/// never sends them to a client that did not opt in.
fn assert_server_fixture_roundtrips(name: &str) {
    for line in read_lines(name) {
        let v = value(&line);
        if v["type"] == "thread_renamed" {
            continue;
        }
        let msg: ServerMessage = serde_json::from_str(&line)
            .unwrap_or_else(|e| panic!("{name}: server frame failed to parse: {e}\n{line}"));
        assert_eq!(
            serde_json::to_value(&msg).unwrap(),
            v,
            "round-trip mismatch for: {line}"
        );
    }
}

#[test]
fn valid_session_input_roundtrip() {
    assert_client_fixture_roundtrips("valid_session_input.jsonl");
}

#[test]
fn valid_session_output_roundtrip() {
    assert_server_fixture_roundtrips("valid_session_output.jsonl");
}

#[test]
fn valid_cancel_input_roundtrip() {
    assert_client_fixture_roundtrips("valid_cancel_input.jsonl");
}

#[test]
fn valid_cancel_output_roundtrip() {
    assert_server_fixture_roundtrips("valid_cancel_output.jsonl");
}

#[test]
fn valid_shutdown_input_roundtrip() {
    assert_client_fixture_roundtrips("valid_shutdown_input.jsonl");
}

#[test]
fn valid_shutdown_output_roundtrip() {
    assert_server_fixture_roundtrips("valid_shutdown_output.jsonl");
}

#[test]
fn valid_subagent_events_input_roundtrip() {
    assert_client_fixture_roundtrips("valid_subagent_events_input.jsonl");
}

#[test]
fn valid_subagent_events_output_roundtrip() {
    assert_server_fixture_roundtrips("valid_subagent_events_output.jsonl");
}

#[test]
fn valid_streaming_session_input_roundtrip() {
    assert_client_fixture_roundtrips("valid_streaming_session_input.jsonl");
}

#[test]
fn valid_streaming_session_output_roundtrip() {
    assert_server_fixture_roundtrips("valid_streaming_session_output.jsonl");
}

#[test]
fn valid_models_input_roundtrip() {
    assert_client_fixture_roundtrips("valid_models_input.jsonl");
}

#[test]
fn valid_models_output_roundtrip() {
    assert_server_fixture_roundtrips("valid_models_output.jsonl");
}

/// The union-set extra pair: the handshake declares `thread_renames` (a
/// backend-gated capability the desktop client does NOT declare in v1), so
/// the input frames are plain v1 and round-trip. The `thread_renames` flag
/// itself is unknown to the v1 `ClientCapabilities` type: per the
/// forward-compatibility policy it is ignored on parse and dropped on
/// re-serialization, so the handshake line is asserted to parse (flag
/// dropped) rather than byte-round-tripped.
#[test]
fn valid_thread_renamed_input_roundtrip() {
    let lines = read_lines("valid_thread_renamed_input.jsonl");

    match serde_json::from_str::<ClientMessage>(&lines[0]).unwrap() {
        ClientMessage::Initialize { capabilities, .. } => {
            let caps = capabilities.expect("thread_renames handshake carries capabilities");
            assert!(!caps.thoughts && !caps.subagents && !caps.streaming);
        }
        other => panic!("expected Initialize, got {other:?}"),
    }

    for line in &lines[1..] {
        let msg: ClientMessage = serde_json::from_str(line)
            .unwrap_or_else(|e| panic!("client frame failed to parse: {e}\n{line}"));
        assert_eq!(
            serde_json::to_value(&msg).unwrap(),
            value(line),
            "round-trip mismatch for: {line}"
        );
    }
}

#[test]
fn valid_thread_renamed_output_roundtrip() {
    assert_server_fixture_roundtrips("valid_thread_renamed_output.jsonl");
}

/// The streaming fixture's `delta` frames decode into the exact
/// `ServerMessage::Delta` variant: request id + i64 thread id + incremental
/// chunk text (append semantics, never a full body). The handshake declares
/// `capabilities.streaming`, and the `ready` frame stays canonical — the
/// server never advertises `streaming` in `ready.capabilities`.
#[test]
fn streaming_fixture_decodes_delta_frames_and_capability() {
    let input = read_lines("valid_streaming_session_input.jsonl");
    match serde_json::from_str::<ClientMessage>(&input[0]).unwrap() {
        ClientMessage::Initialize { capabilities, .. } => {
            let caps = capabilities.expect("streaming handshake carries capabilities");
            assert!(caps.streaming, "the client opts in to streaming");
        }
        other => panic!("expected Initialize, got {other:?}"),
    }

    let output = read_lines("valid_streaming_session_output.jsonl");
    match serde_json::from_str::<ServerMessage>(&output[0]).unwrap() {
        ServerMessage::Ready { capabilities, .. } => {
            let caps = capabilities.expect("ready carries the command set");
            assert!(!caps.commands.is_empty());
        }
        other => panic!("expected Ready, got {other:?}"),
    }

    let mut streamed = String::new();
    for line in &output[2..4] {
        match serde_json::from_str::<ServerMessage>(line).unwrap() {
            ServerMessage::Delta {
                request_id,
                thread_id,
                text,
            } => {
                assert_eq!(request_id, "01HXY9K4STREAM01");
                assert_eq!(thread_id, 3);
                streamed.push_str(&text);
            }
            other => panic!("expected Delta, got {other:?}"),
        }
    }
    assert!(streamed.starts_with("Streaming chunk."));
    assert!(streamed.ends_with(" Final tail."));

    // The result frame stays authoritative over the accumulated chunks.
    match serde_json::from_str::<ServerMessage>(&output[4]).unwrap() {
        ServerMessage::Result { content, .. } => {
            assert_ne!(content, streamed, "result text differs from the partial");
        }
        other => panic!("expected Result, got {other:?}"),
    }
}

/// The models discovery pair decodes into the exact variants:
/// `initialize` → `ready.capabilities.models` → `models` request →
/// `models_result` listing with the active flag and the account default.
#[test]
fn models_fixture_decodes_into_expected_variants() {
    let input = read_lines("valid_models_input.jsonl");
    match serde_json::from_str::<ClientMessage>(&input[0]).unwrap() {
        ClientMessage::Initialize { .. } => {}
        other => panic!("expected Initialize, got {other:?}"),
    }
    match serde_json::from_str::<ClientMessage>(&input[1]).unwrap() {
        ClientMessage::Models {
            request_id,
            thread_id,
        } => {
            assert_eq!(request_id, "01HXY9K5MODELS0");
            assert_eq!(thread_id, None, "the fixture omits the optional thread");
        }
        other => panic!("expected Models, got {other:?}"),
    }

    let output = read_lines("valid_models_output.jsonl");
    match serde_json::from_str::<ServerMessage>(&output[0]).unwrap() {
        ServerMessage::Ready { capabilities, .. } => {
            let caps = capabilities.expect("ready carries capabilities");
            assert!(caps.models, "the backend advertises the models flag");
        }
        other => panic!("expected Ready, got {other:?}"),
    }
    match serde_json::from_str::<ServerMessage>(&output[1]).unwrap() {
        ServerMessage::ModelsResult {
            request_id,
            models,
            default,
        } => {
            assert_eq!(request_id, "01HXY9K5MODELS0");
            assert_eq!(
                models,
                vec![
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
                        image_generation: false,
                    },
                ]
            );
            let default = default.expect("the fixture carries an account default");
            assert_eq!(default.provider, "openai");
            assert_eq!(default.model, "gpt-example");
        }
        other => panic!("expected ModelsResult, got {other:?}"),
    }
}

/// A `ready` frame from a backend that predates the discovery pair has no
/// `models` flag: it parses with the flag defaulted to `false` instead of
/// failing the handshake.
#[test]
fn ready_without_models_flag_defaults_false() {
    let frame = r#"{"type":"ready","protocol_version":1,"capabilities":{"commands":["/model"]}}"#;
    match serde_json::from_str::<ServerMessage>(frame).expect("legacy ready parses") {
        ServerMessage::Ready { capabilities, .. } => {
            let caps = capabilities.expect("capabilities present");
            assert!(!caps.models, "an absent flag means the feature is off");
        }
        other => panic!("expected Ready, got {other:?}"),
    }
}

/// `models_result.default` tolerates both an explicit `null` and an omitted
/// key (→ `None`); the listing itself is required and always present.
#[test]
fn models_result_default_tolerates_null_and_absence() {
    let base = concat!(
        r#"{"type":"models_result","request_id":"m1","models":["#,
        r#"{"name":"n","provider":"p","display_name":"D","active":false,"image_generation":true}"#,
        r#"]"#
    );
    for suffix in [r#","default":null}"#, r#"}"#] {
        let frame = format!("{base}{suffix}");
        match serde_json::from_str::<ServerMessage>(&frame).expect("models_result parses") {
            ServerMessage::ModelsResult {
                request_id,
                models,
                default,
            } => {
                assert_eq!(request_id, "m1");
                assert_eq!(models.len(), 1);
                assert!(models[0].image_generation);
                assert_eq!(default, None);
            }
            other => panic!("expected ModelsResult, got {other:?}"),
        }
    }
}

#[test]
fn session_fixture_decodes_into_expected_variants() {
    // Stronger than round-trip: assert the exact variants and key payloads.
    let input = read_lines("valid_session_input.jsonl");
    let output = read_lines("valid_session_output.jsonl");

    match serde_json::from_str::<ClientMessage>(&input[0]).unwrap() {
        ClientMessage::Initialize {
            protocol_version,
            client,
            ..
        } => {
            assert_eq!(protocol_version, ProtocolVersion);
            assert_eq!(client.unwrap().name, "chibi-vscode");
        }
        other => panic!("expected Initialize, got {other:?}"),
    }
    match serde_json::from_str::<ClientMessage>(&input[1]).unwrap() {
        ClientMessage::Request {
            request_id,
            thread_id,
            selection,
            cursor_position,
            language_id,
            ..
        } => {
            assert_eq!(request_id, "01HXY9K1ABCDEFGH");
            assert_eq!(thread_id, 3);
            assert_eq!(selection.unwrap().start_line, 10);
            assert_eq!(cursor_position.unwrap().character, 8);
            assert_eq!(language_id.as_deref(), Some("python"));
        }
        other => panic!("expected Request, got {other:?}"),
    }

    match serde_json::from_str::<ServerMessage>(&output[0]).unwrap() {
        ServerMessage::Ready {
            capabilities,
            server,
            ..
        } => {
            assert_eq!(server.unwrap().name, "chibi");
            assert!(!capabilities.unwrap().commands.is_empty());
        }
        other => panic!("expected Ready, got {other:?}"),
    }
    assert!(matches!(
        serde_json::from_str::<ServerMessage>(&output[1]).unwrap(),
        ServerMessage::Status {
            state: StatusState::Running,
            ..
        }
    ));
    match serde_json::from_str::<ServerMessage>(&output[2]).unwrap() {
        ServerMessage::Result { content, model, .. } => {
            assert!(!content.is_empty());
            assert_eq!(model.as_deref(), Some("gpt-example"));
        }
        other => panic!("expected Result, got {other:?}"),
    }
}

#[test]
fn invalid_cases_are_rejected_with_meaningful_errors() {
    for case_line in read_lines("invalid_cases.jsonl") {
        let case: serde_json::Value =
            serde_json::from_str(&case_line).expect("invalid_cases entry must be JSON");
        let name = case["name"].as_str().expect("case has a name").to_owned();

        // The test input may be a structured frame or a raw malformed string.
        let input_repr = if case["input"].is_null() {
            continue;
        } else {
            case["input"].to_string()
        };

        let client_attempt: Result<ClientMessage, _> = serde_json::from_str(&input_repr);
        let server_attempt: Result<ServerMessage, _> = serde_json::from_str(&input_repr);

        // Sanity: every case still yields a well-formed `error` frame on the
        // wire per the manifest's `expected_output`.
        let expected = case["expected_output"]
            .as_array()
            .expect("expected_output list");
        let terminal = expected.last().expect("at least one output frame");
        assert_eq!(terminal["type"], "error", "case `{name}`");

        match name.as_str() {
            // Well-formed at the type level: their rejections are session
            // state (`not_initialized` = handshake-first, `unknown_request` =
            // cancel targets an unknown id), owned by the client's session
            // layer (chibi-client), not by serde types. Here we only assert
            // the manifest stays coherent.
            "request_before_ready" | "cancel_unknown_request" => {
                assert!(client_attempt.is_ok());
            }
            _ => {
                assert!(
                    client_attempt.is_err() && server_attempt.is_err(),
                    "case `{name}` was expected to be rejected but deserialized"
                );
                // Rejection must carry a meaningful message.
                let err_text = client_attempt
                    .as_ref()
                    .err()
                    .map(|e| e.to_string())
                    .or_else(|| server_attempt.as_ref().err().map(|e| e.to_string()))
                    .unwrap_or_default();
                assert!(!err_text.trim().is_empty(), "case `{name}`: empty error");
            }
        }

        match name.as_str() {
            "unsupported_protocol_version" => {
                let err = format!("{client_attempt:?}");
                assert!(
                    err.contains("unsupported protocol version"),
                    "error should mention the unsupported version: {err}"
                );
                assert_eq!(terminal["code"], "unsupported_protocol_version");
                assert_eq!(terminal["server_protocol_version"], 1);
            }
            "unknown_message_type" => {
                assert_eq!(terminal["code"], "unknown_message");
            }
            "missing_required_fields" | "request_missing_request_id" => {
                assert_eq!(terminal["code"], "malformed_request");
            }
            "models_without_request_id" => {
                // `models` is a correlated request: `request_id` is required,
                // so a frame without it is rejected and never reaches the
                // type level.
                assert_eq!(terminal["code"], "malformed_request");
            }
            "request_before_ready" => {
                assert_eq!(terminal["code"], "not_initialized");
            }
            "cancel_unknown_request" => {
                assert_eq!(terminal["code"], "unknown_request");
            }
            "malformed_json" => {
                // Raw non-JSON string: nothing can deserialize it at all.
            }
            other => panic!("unhandled invalid case: {other}"),
        }
    }
}

#[test]
fn unknown_fields_are_ignored_forward_safety() {
    // Spec §3: unknown fields inside known message types MUST be ignored.
    let msg: ClientMessage = serde_json::from_str(
        r#"{"type": "shutdown", "future_field": {"a": 1}, "another": [true, null]}"#,
    )
    .unwrap();
    assert_eq!(msg, ClientMessage::Shutdown {});

    let msg: ServerMessage = serde_json::from_str(
        r#"{"type": "status", "request_id": "R1", "state": "queued", "progress": 0.42}"#,
    )
    .unwrap();
    assert_eq!(
        msg,
        ServerMessage::Status {
            request_id: "R1".into(),
            state: StatusState::Queued
        }
    );
}

#[test]
fn optional_context_fields_can_be_omitted_or_null() {
    // Both spellings mean "no context".
    let with_nulls: ClientMessage = serde_json::from_str(
        r#"{"type": "request", "request_id": "A", "thread_id": 1, "prompt": "p",
            "workspace_root": "/w", "active_file": null, "selection": null,
            "cursor_position": null, "language_id": null}"#,
    )
    .unwrap();
    let omitted: ClientMessage = serde_json::from_str(
        r#"{"type": "request", "request_id": "A", "thread_id": 1, "prompt": "p",
            "workspace_root": "/w"}"#,
    )
    .unwrap();
    assert_eq!(with_nulls, omitted);

    // Serialization keeps the editor-context contract: fields present as
    // explicit `null` when empty (spec §4.2 "sent as null").
    let ser = serde_json::to_value(&omitted).unwrap();
    assert_eq!(ser.get("active_file"), Some(&serde_json::Value::Null));
    assert_eq!(ser.get("selection"), Some(&serde_json::Value::Null));
    assert_eq!(ser.get("cursor_position"), Some(&serde_json::Value::Null));
    assert_eq!(ser.get("language_id"), Some(&serde_json::Value::Null));
}

#[test]
fn status_state_serializes_to_lowercase_tags() {
    assert_eq!(serde_json::to_value(StatusState::Queued).unwrap(), "queued");
    assert_eq!(
        serde_json::to_value(StatusState::Running).unwrap(),
        "running"
    );
    assert_eq!(StatusState::Queued.to_string(), "queued");
}

// optional model/provider on result frames -----

/// Backward compatibility at the type level: a `result` frame WITHOUT the
/// optional `model`/`provider` keys (old backend, fieldless variant) parses
/// leniently into `None`, and re-serializes without inventing the keys —
/// so the wire shape stays forward/backward compatible.
#[test]
fn result_frame_without_model_fields_roundtrips_without_them() {
    let fieldless = r#"{"type": "result", "request_id": "01NOMODEL", "content": "answer"}"#;
    let msg: ServerMessage = serde_json::from_str(fieldless).expect("fieldless result parses");
    match &msg {
        ServerMessage::Result {
            model, provider, ..
        } => {
            assert_eq!(model, &None);
            assert_eq!(provider, &None);
        }
        other => panic!("expected Result, got {other:?}"),
    }
    let back = serde_json::to_value(&msg).unwrap();
    assert!(back.get("model").is_none(), "no model key invented: {back}");
    assert!(
        back.get("provider").is_none(),
        "no provider key invented: {back}"
    );
}
