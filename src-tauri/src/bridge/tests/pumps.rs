//! Session pump routing tests.

use super::*;

/// The rename pump routes a `thread_renamed` frame through the
/// submit-time reverse wire table and emits the local thread UUID. The
/// null-forwarding of `cwd_pump` is deliberately NOT mirrored: an unknown
/// wire id is dropped with a diagnostics trace and no event at all.
#[tokio::test]
async fn thread_renamed_pump_resolves_known_ids_and_drops_unknown_ones() {
    use chibi_client::request_pipeline::ThreadRenamedUpdate;

    let (tx, _rx) = broadcast::channel::<ThreadRenamedUpdate>(8);
    let sink = RecordingSink::new();
    let tables = Arc::new(Tables::default());
    let known = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
    tables.register("r1", known);

    let handle = thread_renamed_pump(tx.subscribe(), Arc::new(sink.clone()), tables);

    tx.send(ThreadRenamedUpdate {
        thread_id: wire_thread_id(known),
        name: "Cycling notes".to_owned(),
    })
    .expect("known-id rename is delivered");
    tx.send(ThreadRenamedUpdate {
        thread_id: wire_thread_id("thread-the-bridge-never-saw"),
        name: "Ghost rename".to_owned(),
    })
    .expect("unknown-id rename is delivered");
    drop(tx);
    handle
        .await
        .expect("the pump exits when the channel closes");

    let events = sink.payloads(EVENT_THREAD_RENAMED);
    assert_eq!(
        events.len(),
        1,
        "only the resolvable rename is emitted: {events:?}"
    );
    assert_eq!(events[0]["threadId"], json!(known));
    assert_eq!(events[0]["name"], json!("Cycling notes"));
    assert!(
        events[0].get("threadId").is_some(),
        "threadId is always present, never null: {events:?}"
    );
}

/// The show-file pump routes a `show_file` frame through the submit-time
/// reverse wire table and emits the local thread UUID with the path: the
/// `requestId` rides along when the frame named one and is stripped by
/// `no_nulls` otherwise. An unknown wire id is dropped with a diagnostics
/// trace and no event at all: the pump never forwards a path without a
/// thread to open it on.
#[tokio::test]
async fn show_file_pump_resolves_known_ids_and_drops_unknown_ones() {
    use chibi_client::request_pipeline::ShowFileUpdate;

    let (tx, _rx) = broadcast::channel::<ShowFileUpdate>(8);
    let sink = RecordingSink::new();
    let tables = Arc::new(Tables::default());
    let known = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
    tables.register("r1", known);

    let handle = show_file_pump(tx.subscribe(), Arc::new(sink.clone()), tables);

    tx.send(ShowFileUpdate {
        request_id: Some("r1".to_owned()),
        thread_id: wire_thread_id(known),
        path: "/Users/dev/notes.md".to_owned(),
    })
    .expect("known-id show_file is delivered");
    tx.send(ShowFileUpdate {
        request_id: None,
        thread_id: wire_thread_id(known),
        path: "/Users/dev/plot.png".to_owned(),
    })
    .expect("request-less show_file is delivered");
    tx.send(ShowFileUpdate {
        request_id: Some("r1".to_owned()),
        thread_id: wire_thread_id("thread-the-bridge-never-saw"),
        path: "/Users/dev/ghost.md".to_owned(),
    })
    .expect("unknown-id show_file is delivered");
    drop(tx);
    handle
        .await
        .expect("the pump exits when the channel closes");

    let events = sink.payloads(EVENT_SHOW_FILE);
    assert_eq!(
        events.len(),
        2,
        "only the resolvable frames are emitted: {events:?}"
    );
    assert_eq!(events[0]["threadId"], json!(known));
    assert_eq!(events[0]["path"], json!("/Users/dev/notes.md"));
    assert_eq!(events[0]["requestId"], json!("r1"));
    assert_eq!(events[1]["threadId"], json!(known));
    assert_eq!(events[1]["path"], json!("/Users/dev/plot.png"));
    assert!(
        events[1].get("requestId").is_none(),
        "a null requestId stays off the payload: {events:?}"
    );
}

/// The tool pump routes `tool_event` updates through the submit-time
/// request table, emitting camelCase payloads (args on start, ok +
/// resultPreview on end) and dropping a frame whose request is unroutable.
/// The call id and subagent attribution travel verbatim; null optionals are
/// stripped by `no_nulls`.
#[tokio::test]
async fn tool_pump_routes_known_ids_and_drops_unknown_ones() {
    use chibi_client::request_pipeline::ToolEventUpdate;
    use chibi_protocol::ToolEventPhase;

    let (tx, _rx) = broadcast::channel::<ToolEventUpdate>(8);
    let sink = RecordingSink::new();
    let tables = Arc::new(Tables::default());
    let known = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
    tables.register("r1", known);

    let handle = tool_pump(tx.subscribe(), Arc::new(sink.clone()), tables);

    tx.send(ToolEventUpdate {
        request_id: "r1".to_owned(),
        phase: ToolEventPhase::Start,
        name: "read_file".to_owned(),
        args: Some(json!({ "file_path": "/tmp/notes.md" })),
        ok: None,
        result_preview: None,
        subagent_name: Some("explore-transport".to_owned()),
        tool_call_id: Some("call-1".to_owned()),
        subagent_id: Some("sa-abc123".to_owned()),
    })
    .expect("routable start is delivered");
    tx.send(ToolEventUpdate {
        request_id: "r1".to_owned(),
        phase: ToolEventPhase::End,
        name: "read_file".to_owned(),
        args: None,
        ok: Some(true),
        result_preview: Some("# Notes".to_owned()),
        subagent_name: None,
        tool_call_id: Some("call-1".to_owned()),
        subagent_id: None,
    })
    .expect("routable end is delivered");
    tx.send(ToolEventUpdate {
        request_id: "bridge-never-saw-it".to_owned(),
        phase: ToolEventPhase::Start,
        name: "bash".to_owned(),
        args: None,
        ok: None,
        result_preview: None,
        subagent_name: None,
        tool_call_id: Some("call-2".to_owned()),
        subagent_id: None,
    })
    .expect("unroutable frame is consumed and dropped");
    drop(tx);
    handle
        .await
        .expect("the pump exits when the channel closes");

    let events = sink.payloads(EVENT_TOOL_EVENT);
    assert_eq!(
        events.len(),
        2,
        "the unroutable frame is dropped, never forwarded: {events:?}"
    );
    assert_eq!(events[0]["requestId"], json!("r1"));
    assert_eq!(events[0]["threadId"], json!(known));
    assert_eq!(events[0]["phase"], json!("start"));
    assert_eq!(events[0]["name"], json!("read_file"));
    assert_eq!(events[0]["args"]["file_path"], json!("/tmp/notes.md"));
    assert_eq!(
        events[0]["subagentName"],
        json!("explore-transport"),
        "the delegation label travels to the webview: {:?}",
        events[0]
    );
    assert_eq!(events[0]["toolCallId"], json!("call-1"));
    assert_eq!(
        events[0]["subagentId"],
        json!("sa-abc123"),
        "the subagent attribution travels to the webview: {:?}",
        events[0]
    );
    assert!(
        events[0].get("ok").is_none()
            && events[0].get("resultPreview").is_none()
            && events[1].get("subagentName").is_none()
            && events[1].get("subagentId").is_none(),
        "null optionals stay off the payload: {events:?}"
    );
    assert_eq!(events[1]["phase"], json!("end"));
    assert_eq!(events[1]["ok"], json!(true));
    assert_eq!(events[1]["resultPreview"], json!("# Notes"));
    assert_eq!(
        events[1]["toolCallId"], events[0]["toolCallId"],
        "the end frame carries the start frame's call id"
    );
    assert!(
        events[1].get("args").is_none(),
        "args are absent on the end frame: {events:?}"
    );
}

/// A legacy `ToolEventUpdate` without the call id or the subagent
/// attribution emits neither key: the pump never invents a null id.
#[tokio::test]
async fn tool_pump_omits_absent_call_id_and_subagent_id() {
    use chibi_client::request_pipeline::ToolEventUpdate;
    use chibi_protocol::ToolEventPhase;

    let (tx, _rx) = broadcast::channel::<ToolEventUpdate>(8);
    let sink = RecordingSink::new();
    let tables = Arc::new(Tables::default());
    let known = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
    tables.register("r1", known);

    let handle = tool_pump(tx.subscribe(), Arc::new(sink.clone()), tables);

    tx.send(ToolEventUpdate {
        request_id: "r1".to_owned(),
        phase: ToolEventPhase::Start,
        name: "bash".to_owned(),
        args: None,
        ok: None,
        result_preview: None,
        subagent_name: None,
        tool_call_id: None,
        subagent_id: None,
    })
    .expect("routable start is delivered");
    drop(tx);
    handle
        .await
        .expect("the pump exits when the channel closes");

    let events = sink.payloads(EVENT_TOOL_EVENT);
    assert_eq!(events.len(), 1, "one frame delivered: {events:?}");
    assert!(
        events[0].get("toolCallId").is_none() && events[0].get("subagentId").is_none(),
        "absent ids stay off the payload, never null: {events:?}"
    );
}

/// The attachment pump routes both correlation shapes: a request-scoped
/// frame annotates the thread UUID from the request table (camelCase
/// payload, `requestId` present), a background frame (`requestId` null)
/// correlates by the wire thread id, and unroutable frames of either
/// shape are dropped with a diagnostics trace (the media stays
/// recoverable through `get_attachments`).
#[tokio::test]
async fn attachment_pump_routes_request_and_background_shapes() {
    use chibi_protocol::{Attachment, AttachmentKind, AttachmentSource};

    let (tx, _rx) = broadcast::channel::<chibi_client::request_pipeline::AttachmentUpdate>(8);
    let sink = RecordingSink::new();
    let tables = Arc::new(Tables::default());
    let known = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
    tables.register("r1", known);
    // The reverse table: a wire id the session minted at submit time.
    const WIRE_KNOWN: i64 = 424242;
    tables
        .wire
        .lock()
        .unwrap()
        .insert(WIRE_KNOWN, known.to_owned());

    let handle = attachment_pump(tx.subscribe(), Arc::new(sink.clone()), tables);

    let live = Attachment {
        request_id: Some("r1".to_owned()),
        thread_id: 1,
        message_id: None,
        role: None,
        kind: AttachmentKind::Image,
        mime_type: "image/png".to_owned(),
        filename: "cover.png".to_owned(),
        size: 123456,
        source: AttachmentSource::File,
        payload: "/data/media/1/1/u.png".to_owned(),
        caption: None,
    };
    let background = Attachment {
        request_id: None,
        thread_id: WIRE_KNOWN,
        message_id: None,
        role: None,
        kind: AttachmentKind::Audio,
        mime_type: "audio/mpeg".to_owned(),
        filename: "song.mp3".to_owned(),
        size: 654321,
        source: AttachmentSource::Url,
        payload: "https://example.com/song.mp3".to_owned(),
        caption: Some("Made for you".to_owned()),
    };
    let unroutable_live = Attachment {
        request_id: Some("bridge-never-saw-it".to_owned()),
        ..live.clone()
    };
    let unroutable_background = Attachment {
        thread_id: 999_999,
        ..background.clone()
    };

    tx.send(live).expect("routable live frame is delivered");
    tx.send(background)
        .expect("routable background frame is delivered");
    tx.send(unroutable_live)
        .expect("unroutable live frame is consumed");
    tx.send(unroutable_background)
        .expect("unroutable background frame is consumed");
    drop(tx);
    handle
        .await
        .expect("the pump exits when the channel closes");

    let events = sink.payloads(EVENT_ATTACHMENT);
    assert_eq!(
        events.len(),
        2,
        "unroutable frames are dropped, never forwarded: {events:?}"
    );
    assert_eq!(events[0]["requestId"], json!("r1"));
    assert_eq!(events[0]["threadId"], json!(known));
    assert_eq!(events[0]["kind"], json!("image"));
    assert_eq!(events[0]["mimeType"], json!("image/png"));
    assert_eq!(events[0]["payload"], json!("/data/media/1/1/u.png"));
    assert!(
        events[0].get("caption").is_none() && events[0].get("messageId").is_none(),
        "null optionals stay off the payload: {:?}",
        events[0]
    );
    // Background shape: correlated by the wire id, requestId omitted.
    assert_eq!(events[1].get("requestId"), None);
    assert_eq!(events[1]["threadId"], json!(known));
    assert_eq!(events[1]["kind"], json!("audio"));
    assert_eq!(events[1]["caption"], json!("Made for you"));
}

/// The agent pump forwards the backend's per-instance `id` and omits it
/// when the backend predates it, so a legacy frame stays id-less.
#[tokio::test]
async fn agent_pump_forwards_per_instance_id() {
    use chibi_client::request_pipeline::AgentEventUpdate;
    use chibi_protocol::AgentEventKind;

    let (tx, _rx) = broadcast::channel::<AgentEventUpdate>(8);
    let sink = RecordingSink::new();
    let tables = Arc::new(Tables::default());
    let known = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
    tables.register("r1", known);

    let handle = agent_pump(tx.subscribe(), Arc::new(sink.clone()), tables);

    tx.send(AgentEventUpdate {
        request_id: "r1".to_owned(),
        event: AgentEventKind::Started,
        active: 1,
        total: 2,
        name: Some("gpt-example".to_owned()),
        id: Some("abc-123".to_owned()),
    })
    .expect("id-bearing event is delivered");
    tx.send(AgentEventUpdate {
        request_id: "r1".to_owned(),
        event: AgentEventKind::Finished,
        active: 0,
        total: 2,
        name: Some("gpt-example".to_owned()),
        id: None,
    })
    .expect("legacy id-less event is delivered");
    drop(tx);
    handle
        .await
        .expect("the pump exits when the channel closes");

    let events = sink.payloads(EVENT_AGENT_EVENT);
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["id"], json!("abc-123"));
    assert!(
        events[1].get("id").is_none(),
        "an absent id must not be forwarded as null: {events:?}"
    );
}
