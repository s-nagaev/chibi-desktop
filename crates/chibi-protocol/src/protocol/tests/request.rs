//! Request model override wire tests.

use crate::protocol::*;

/// `request.model` is optional: it stays off the wire when absent and
/// tolerates an explicit `null` on parse (both mean "no override").
#[test]
fn request_model_field_is_optional() {
    let without =
        r#"{"type":"request","request_id":"r1","thread_id":1,"prompt":"p","workspace_root":"/w"}"#;
    let with_null = r#"{"type":"request","request_id":"r1","thread_id":1,"prompt":"p","workspace_root":"/w","model":null}"#;
    for frame in [without, with_null] {
        match serde_json::from_str::<ClientMessage>(frame).expect("parses") {
            ClientMessage::Request { model, .. } => assert_eq!(model, None),
            other => panic!("expected Request, got {other:?}"),
        }
    }

    let mut msg: ClientMessage = serde_json::from_str(without).expect("parses");
    if let ClientMessage::Request { model, .. } = &mut msg {
        *model = Some("gpt-example".into());
    }
    let line = serde_json::to_string(&msg).expect("serializes");
    let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
    assert_eq!(value["model"], "gpt-example");
}
