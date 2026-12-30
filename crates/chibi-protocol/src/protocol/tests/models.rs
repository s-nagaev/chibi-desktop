//! models_result catalog wire tests.

use crate::protocol::*;

/// The `models_result` frame parses exactly and round-trips with
/// `models_result` as the type tag: listing entries keep every field and
/// the account default keeps its provider/model pair.
#[test]
fn models_result_frame_parses_and_round_trips() {
    let frame = r#"{"type":"models_result","request_id":"m1","models":[{"name":"gpt-example","provider":"openai","display_name":"GPT-Example","active":true,"image_generation":false}],"default":{"provider":"openai","model":"gpt-example"}}"#;
    let msg: ServerMessage = serde_json::from_str(frame).expect("models_result parses");
    assert_eq!(
        msg,
        ServerMessage::ModelsResult {
            request_id: "m1".into(),
            models: vec![ModelEntry {
                name: "gpt-example".into(),
                provider: "openai".into(),
                display_name: "GPT-Example".into(),
                active: true,
                image_generation: false,
            }],
            default: Some(DefaultModel {
                provider: "openai".into(),
                model: "gpt-example".into(),
            }),
        }
    );
    let line = serde_json::to_string(&msg).expect("serializes");
    assert_eq!(line, frame);
}

/// `models_result.default` is `null` when no chat provider is configured;
/// the explicit `null` and an omitted key both parse to `None`.
#[test]
fn models_result_default_null_and_absent_parse() {
    for frame in [
        r#"{"type":"models_result","request_id":"m1","models":[],"default":null}"#,
        r#"{"type":"models_result","request_id":"m1","models":[]}"#,
    ] {
        match serde_json::from_str::<ServerMessage>(frame).expect("parses") {
            ServerMessage::ModelsResult {
                models, default, ..
            } => {
                assert!(models.is_empty());
                assert_eq!(default, None);
            }
            other => panic!("expected ModelsResult, got {other:?}"),
        }
    }
}
