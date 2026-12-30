//! show_file frame wire tests.

use crate::protocol::*;

/// The `show_file` frame parses with both shapes of `request_id` (an
/// owning request id and the explicit `null` the backend writes when no
/// request context exists) and round-trips byte-for-byte, keeping the
/// `request_id: null` key on the wire. The `file_viewer` capability is a
/// handshake opt-in like the other flags: absent parses as `false` and
/// stays off the wire, declared `true` survives.
#[test]
fn show_file_frame_parses_and_round_trips() {
    let with_request = r#"{"type":"show_file","request_id":"01HXY9KSHOWFILE","thread_id":7,"path":"/Users/dev/notes.md"}"#;
    let msg: ServerMessage = serde_json::from_str(with_request).expect("show_file frame parses");
    assert_eq!(
        msg,
        ServerMessage::ShowFile {
            request_id: Some("01HXY9KSHOWFILE".into()),
            thread_id: 7,
            path: "/Users/dev/notes.md".into(),
        }
    );
    assert_eq!(
        serde_json::to_string(&msg).expect("serializes"),
        with_request
    );

    let background =
        r#"{"type":"show_file","request_id":null,"thread_id":7,"path":"/Users/dev/notes.md"}"#;
    let msg: ServerMessage = serde_json::from_str(background).expect("request_id null parses");
    assert_eq!(
        msg,
        ServerMessage::ShowFile {
            request_id: None,
            thread_id: 7,
            path: "/Users/dev/notes.md".into(),
        }
    );
    assert_eq!(
        serde_json::to_string(&msg).expect("serializes"),
        background,
        "the null request_id key stays on the wire"
    );

    let frame = r#"{"type":"initialize","protocol_version":1,"capabilities":{"file_viewer":true}}"#;
    let init: ClientMessage = serde_json::from_str(frame).expect("file_viewer parses");
    match &init {
        ClientMessage::Initialize { capabilities, .. } => {
            let caps = capabilities.expect("capabilities present");
            assert!(caps.file_viewer, "the file_viewer flag parses");
            assert!(
                !caps.media && !caps.tool_events && !caps.thread_renames,
                "absent flags mean off"
            );
        }
        other => panic!("expected Initialize, got {other:?}"),
    }
    assert_eq!(
        serde_json::to_string(&init).expect("re-serializes"),
        frame,
        "only the declared flag rides the wire"
    );

    let absent = r#"{"type":"initialize","protocol_version":1,"capabilities":{"thoughts":true}}"#;
    match serde_json::from_str::<ClientMessage>(absent).expect("parses") {
        ClientMessage::Initialize { capabilities, .. } => {
            let caps = capabilities.expect("capabilities present");
            assert!(!caps.file_viewer, "absent file_viewer means off");
        }
        other => panic!("expected Initialize, got {other:?}"),
    }
}
