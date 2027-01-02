use std::collections::HashMap;

use chibi_protocol::{AgentEventKind, ErrorCode, ServerMessage, ToolEventPhase};
use tokio::sync::{broadcast, oneshot};

use super::super::actor::ActorState;
use super::super::dispatch::dispatch_frame;
use super::super::updates::{
    AgentEventUpdate, BackgroundMessageUpdate, CwdUpdateUpdate, DeltaUpdate, GlobalErrorUpdate,
    ShowFileUpdate, ThreadRenamedUpdate, ToolEventUpdate,
};

/// Non-terminal lifecycle: an `agent_event` frame fans out to the
/// agent-event channel but must NEVER resolve the request's pending
/// final-outcome receiver — unlike `result`/`error`, the pending entry
/// survives the dispatch intact.
#[tokio::test]
async fn agent_event_dispatch_never_resolves_pending() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, mut agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, _models_rx) = broadcast::channel(4);
    let (attachment_tx, _attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
    let (global_tx, _global_rx) = broadcast::channel(4);
    let (result_tx, mut result_rx) = oneshot::channel();
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };
    state.pending.insert("r1".to_owned(), result_tx);

    let frame: ServerMessage = serde_json::from_str(
        r#"{"type":"agent_event","request_id":"r1","event":"started","active":2,"total":5}"#,
    )
    .expect("agent_event frame parses");
    dispatch_frame(
        &mut state,
        &status_tx,
        &agent_tx,
        &tool_tx,
        &background_tx,
        &cwd_tx,
        &thread_renamed_tx,
        &show_file_tx,
        &delta_tx,
        &models_tx,
        &attachment_tx,
        &attachments_result_tx,
        &global_tx,
        frame,
    )
    .await;

    assert!(
        state.pending.contains_key("r1"),
        "mid-turn frame must not consume the pending entry"
    );
    assert!(
        result_rx.try_recv().is_err(),
        "final-outcome receiver must stay unresolved"
    );
    let update = agent_rx.try_recv().expect("agent event fanned out");
    assert_eq!(
        update,
        AgentEventUpdate {
            request_id: "r1".to_owned(),
            event: AgentEventKind::Started,
            active: 2,
            total: 5,
            name: None,
            id: None,
        }
    );
}

/// Non-terminal lifecycle: a `tool_event` frame fans out to the
/// tool-event channel (args on start, ok + result_preview on end, each
/// carried verbatim) but must NEVER resolve the request's pending
/// final-outcome receiver: the pending entry survives the dispatch.
#[tokio::test]
async fn tool_event_dispatch_never_resolves_pending() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, mut tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, _models_rx) = broadcast::channel(4);
    let (attachment_tx, _attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
    let (global_tx, _global_rx) = broadcast::channel(4);
    let (result_tx, mut result_rx) = oneshot::channel();
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };
    state.pending.insert("r1".to_owned(), result_tx);

    let start: ServerMessage = serde_json::from_str(
        r#"{"type":"tool_event","request_id":"r1","phase":"start","name":"read_file","args":{"file_path":"/tmp/notes.md"},"tool_call_id":"call-1"}"#,
    )
    .expect("tool_event start parses");
    dispatch_frame(
        &mut state,
        &status_tx,
        &agent_tx,
        &tool_tx,
        &background_tx,
        &cwd_tx,
        &thread_renamed_tx,
        &show_file_tx,
        &delta_tx,
        &models_tx,
        &attachment_tx,
        &attachments_result_tx,
        &global_tx,
        start,
    )
    .await;

    assert!(
        state.pending.contains_key("r1"),
        "a tool_event frame must not consume the pending entry"
    );
    assert!(
        result_rx.try_recv().is_err(),
        "final-outcome receiver must stay unresolved"
    );
    assert_eq!(
        tool_rx.try_recv().expect("tool event fanned out"),
        ToolEventUpdate {
            request_id: "r1".to_owned(),
            phase: ToolEventPhase::Start,
            name: "read_file".to_owned(),
            args: Some(serde_json::json!({ "file_path": "/tmp/notes.md" })),
            ok: None,
            result_preview: None,
            subagent_name: None,
            tool_call_id: Some("call-1".to_owned()),
            subagent_id: None,
        }
    );

    let end: ServerMessage = serde_json::from_str(
        r#"{"type":"tool_event","request_id":"r1","phase":"end","name":"read_file","ok":true,"result_preview":"done","tool_call_id":"call-1","subagent_id":"sa-abc123"}"#,
    )
    .expect("tool_event end parses");
    dispatch_frame(
        &mut state,
        &status_tx,
        &agent_tx,
        &tool_tx,
        &background_tx,
        &cwd_tx,
        &thread_renamed_tx,
        &show_file_tx,
        &delta_tx,
        &models_tx,
        &attachment_tx,
        &attachments_result_tx,
        &global_tx,
        end,
    )
    .await;

    assert!(
        state.pending.contains_key("r1"),
        "the end frame is non-terminal too"
    );
    assert_eq!(
        tool_rx.try_recv().expect("tool event fanned out"),
        ToolEventUpdate {
            request_id: "r1".to_owned(),
            phase: ToolEventPhase::End,
            name: "read_file".to_owned(),
            args: None,
            ok: Some(true),
            result_preview: Some("done".to_owned()),
            subagent_name: None,
            tool_call_id: Some("call-1".to_owned()),
            subagent_id: Some("sa-abc123".to_owned()),
        }
    );
}

/// `tool_event` carries the call id and the subagent attribution through the
/// fan-out unchanged, so start/end pair by id and a subagent-internal call
/// stays attributable downstream; a frame without them surfaces `None`.
#[tokio::test]
async fn tool_event_dispatch_passes_call_id_and_subagent_id() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, mut tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, _models_rx) = broadcast::channel(4);
    let (attachment_tx, _attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
    let (global_tx, _global_rx) = broadcast::channel(4);
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };

    for frame in [
        r#"{"type":"tool_event","request_id":"r1","phase":"start","name":"read_file","args":{},"tool_call_id":"call-9","subagent_id":"sa-abc123"}"#,
        r#"{"type":"tool_event","request_id":"r1","phase":"end","name":"read_file","ok":true,"tool_call_id":"call-9","subagent_id":"sa-abc123"}"#,
        r#"{"type":"tool_event","request_id":"r1","phase":"start","name":"bash","args":{}}"#,
    ] {
        let parsed: ServerMessage = serde_json::from_str(frame).expect("tool_event parses");
        dispatch_frame(
            &mut state,
            &status_tx,
            &agent_tx,
            &tool_tx,
            &background_tx,
            &cwd_tx,
            &thread_renamed_tx,
            &show_file_tx,
            &delta_tx,
            &models_tx,
            &attachment_tx,
            &attachments_result_tx,
            &global_tx,
            parsed,
        )
        .await;
    }

    let marked_start = tool_rx.try_recv().expect("start fanned out");
    let marked_end = tool_rx.try_recv().expect("end fanned out");
    let legacy = tool_rx.try_recv().expect("legacy start fanned out");
    assert_eq!(marked_start.tool_call_id.as_deref(), Some("call-9"));
    assert_eq!(marked_start.subagent_id.as_deref(), Some("sa-abc123"));
    assert_eq!(marked_end.tool_call_id.as_deref(), Some("call-9"));
    assert_eq!(marked_end.subagent_id.as_deref(), Some("sa-abc123"));
    assert_eq!(legacy.tool_call_id, None);
    assert_eq!(legacy.subagent_id, None);
}

/// `agent_event` carries the backend's per-instance `id` through the
/// fan-out unchanged (two same-named subagents stay distinguishable
/// downstream); an older backend without one surfaces `None`.
#[tokio::test]
async fn agent_event_dispatch_passes_per_instance_id() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, mut agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, _models_rx) = broadcast::channel(4);
    let (attachment_tx, _attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
    let (global_tx, _global_rx) = broadcast::channel(4);
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };

    let frame: ServerMessage = serde_json::from_str(
        r#"{"type":"agent_event","request_id":"r1","event":"started","active":1,"total":2,"name":"gpt-example","id":"abc-123"}"#,
    )
    .expect("id-bearing agent_event parses");
    dispatch_frame(
        &mut state,
        &status_tx,
        &agent_tx,
        &tool_tx,
        &background_tx,
        &cwd_tx,
        &thread_renamed_tx,
        &show_file_tx,
        &delta_tx,
        &models_tx,
        &attachment_tx,
        &attachments_result_tx,
        &global_tx,
        frame,
    )
    .await;

    let update = agent_rx.try_recv().expect("agent event fanned out");
    assert_eq!(update.id.as_deref(), Some("abc-123"));
    assert_eq!(update.name.as_deref(), Some("gpt-example"));
}

/// Non-terminal lifecycle: a `message` frame (background continuation
/// answer) fans out to the background-message channel and must NEVER
/// resolve any request's pending final-outcome receiver — it carries no
/// request id at all.
#[tokio::test]
async fn background_message_dispatch_never_resolves_pending() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, mut background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, _models_rx) = broadcast::channel(4);
    let (attachment_tx, _attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
    let (global_tx, _global_rx) = broadcast::channel(4);
    let (result_tx, mut result_rx) = oneshot::channel();
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };
    state.pending.insert("r1".to_owned(), result_tx);

    let frame: ServerMessage = serde_json::from_str(
        r#"{"type":"message","thread_id":42,"content":"done","model":"gpt-example","provider":"openai","thoughts":"why"}"#,
    )
    .expect("message frame parses");
    dispatch_frame(
        &mut state,
        &status_tx,
        &agent_tx,
        &tool_tx,
        &background_tx,
        &cwd_tx,
        &thread_renamed_tx,
        &show_file_tx,
        &delta_tx,
        &models_tx,
        &attachment_tx,
        &attachments_result_tx,
        &global_tx,
        frame,
    )
    .await;

    assert!(
        state.pending.contains_key("r1"),
        "request-less frame must not consume the pending entry"
    );
    assert!(
        result_rx.try_recv().is_err(),
        "final-outcome receiver must stay unresolved"
    );
    let update = background_rx
        .try_recv()
        .expect("background message fanned out");
    assert_eq!(
        update,
        BackgroundMessageUpdate {
            thread_id: 42,
            content: "done".to_owned(),
            model: Some("gpt-example".to_owned()),
            provider: Some("openai".to_owned()),
            thoughts: Some("why".to_owned()),
        }
    );
}

/// Non-terminal lifecycle: a `cwd_update` frame fans out to the
/// cwd channel and must NEVER resolve any request's pending
/// final-outcome receiver — it carries no request id at all.
#[tokio::test]
async fn cwd_update_dispatch_never_resolves_pending() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, mut cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, _models_rx) = broadcast::channel(4);
    let (attachment_tx, _attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
    let (global_tx, _global_rx) = broadcast::channel(4);
    let (result_tx, mut result_rx) = oneshot::channel();
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };
    state.pending.insert("r1".to_owned(), result_tx);

    let frame: ServerMessage =
        serde_json::from_str(r#"{"type":"cwd_update","thread_id":42,"cwd":"/Users/dev/chibi"}"#)
            .expect("cwd_update frame parses");
    dispatch_frame(
        &mut state,
        &status_tx,
        &agent_tx,
        &tool_tx,
        &background_tx,
        &cwd_tx,
        &thread_renamed_tx,
        &show_file_tx,
        &delta_tx,
        &models_tx,
        &attachment_tx,
        &attachments_result_tx,
        &global_tx,
        frame,
    )
    .await;

    assert!(
        state.pending.contains_key("r1"),
        "request-less frame must not consume the pending entry"
    );
    assert!(
        result_rx.try_recv().is_err(),
        "final-outcome receiver must stay unresolved"
    );
    let update = cwd_rx.try_recv().expect("cwd update fanned out");
    assert_eq!(
        update,
        CwdUpdateUpdate {
            thread_id: 42,
            cwd: "/Users/dev/chibi".to_owned(),
        }
    );
}

/// Non-terminal lifecycle: a `thread_renamed` frame fans out to the
/// thread-renamed channel and must NEVER resolve any request's pending
/// final-outcome receiver — it carries no request id at all.
#[tokio::test]
async fn thread_renamed_dispatch_never_resolves_pending() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, mut thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, _models_rx) = broadcast::channel(4);
    let (attachment_tx, _attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
    let (global_tx, _global_rx) = broadcast::channel(4);
    let (result_tx, mut result_rx) = oneshot::channel();
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };
    state.pending.insert("r1".to_owned(), result_tx);

    let frame: ServerMessage = serde_json::from_str(
        r#"{"type":"thread_renamed","thread_id":42,"name":"Refactor session"}"#,
    )
    .expect("thread_renamed frame parses");
    dispatch_frame(
        &mut state,
        &status_tx,
        &agent_tx,
        &tool_tx,
        &background_tx,
        &cwd_tx,
        &thread_renamed_tx,
        &show_file_tx,
        &delta_tx,
        &models_tx,
        &attachment_tx,
        &attachments_result_tx,
        &global_tx,
        frame,
    )
    .await;

    assert!(
        state.pending.contains_key("r1"),
        "request-less frame must not consume the pending entry"
    );
    assert!(
        result_rx.try_recv().is_err(),
        "final-outcome receiver must stay unresolved"
    );
    let update = thread_renamed_rx.try_recv().expect("rename fanned out");
    assert_eq!(
        update,
        ThreadRenamedUpdate {
            thread_id: 42,
            name: "Refactor session".to_owned(),
        }
    );
}

/// Non-terminal lifecycle: a `show_file` frame fans out to the
/// show-file channel and must NEVER resolve any request's pending
/// final-outcome receiver, whether or not it names an owning request id.
#[tokio::test]
async fn show_file_dispatch_never_resolves_pending() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    // Subscribed the way `subscribe_show_file` does: the receiver has to
    // be attached before the frame is dispatched.
    let (show_file_tx, _) = broadcast::channel(4);
    let mut show_file_rx = show_file_tx.subscribe();
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, _models_rx) = broadcast::channel(4);
    let (attachment_tx, _attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
    let (global_tx, _global_rx) = broadcast::channel(4);
    let (result_tx, mut result_rx) = oneshot::channel();
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };
    state.pending.insert("r1".to_owned(), result_tx);

    let frame: ServerMessage = serde_json::from_str(
        r#"{"type":"show_file","request_id":"r1","thread_id":42,"path":"/Users/dev/notes.md"}"#,
    )
    .expect("show_file frame parses");
    dispatch_frame(
        &mut state,
        &status_tx,
        &agent_tx,
        &tool_tx,
        &background_tx,
        &cwd_tx,
        &thread_renamed_tx,
        &show_file_tx,
        &delta_tx,
        &models_tx,
        &attachment_tx,
        &attachments_result_tx,
        &global_tx,
        frame,
    )
    .await;

    assert!(
        state.pending.contains_key("r1"),
        "show_file frame must not consume the pending entry"
    );
    assert!(
        result_rx.try_recv().is_err(),
        "final-outcome receiver must stay unresolved"
    );
    let update = show_file_rx.try_recv().expect("show_file fanned out");
    assert_eq!(
        update,
        ShowFileUpdate {
            request_id: Some("r1".to_owned()),
            thread_id: 42,
            path: "/Users/dev/notes.md".to_owned(),
        }
    );

    // A frame outside a request context still fans out, with no owner.
    let frame: ServerMessage = serde_json::from_str(
        r#"{"type":"show_file","request_id":null,"thread_id":42,"path":"/Users/dev/plot.png"}"#,
    )
    .expect("request-less show_file frame parses");
    dispatch_frame(
        &mut state,
        &status_tx,
        &agent_tx,
        &tool_tx,
        &background_tx,
        &cwd_tx,
        &thread_renamed_tx,
        &show_file_tx,
        &delta_tx,
        &models_tx,
        &attachment_tx,
        &attachments_result_tx,
        &global_tx,
        frame,
    )
    .await;
    let update = show_file_rx.try_recv().expect("show_file fanned out");
    assert_eq!(
        update,
        ShowFileUpdate {
            request_id: None,
            thread_id: 42,
            path: "/Users/dev/plot.png".to_owned(),
        }
    );
    assert!(
        state.pending.contains_key("r1"),
        "a request-less frame must not consume the pending entry"
    );
}

/// Non-terminal lifecycle: a `delta` frame fans out to the delta
/// channel and must NEVER resolve the request's pending final-outcome
/// receiver — the terminal `result` stays authoritative.
#[tokio::test]
async fn delta_dispatch_never_resolves_pending() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, mut delta_rx) = broadcast::channel(4);
    let (models_tx, _models_rx) = broadcast::channel(4);
    let (attachment_tx, _attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
    let (global_tx, _global_rx) = broadcast::channel(4);
    let (result_tx, mut result_rx) = oneshot::channel();
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };
    state.pending.insert("r1".to_owned(), result_tx);

    let frame: ServerMessage =
        serde_json::from_str(r#"{"type":"delta","request_id":"r1","thread_id":42,"text":"hel"}"#)
            .expect("delta frame parses");
    dispatch_frame(
        &mut state,
        &status_tx,
        &agent_tx,
        &tool_tx,
        &background_tx,
        &cwd_tx,
        &thread_renamed_tx,
        &show_file_tx,
        &delta_tx,
        &models_tx,
        &attachment_tx,
        &attachments_result_tx,
        &global_tx,
        frame,
    )
    .await;

    assert!(
        state.pending.contains_key("r1"),
        "mid-turn frame must not consume the pending entry"
    );
    assert!(
        result_rx.try_recv().is_err(),
        "final-outcome receiver must stay unresolved"
    );
    let update = delta_rx.try_recv().expect("delta fanned out");
    assert_eq!(
        update,
        DeltaUpdate {
            request_id: "r1".to_owned(),
            thread_id: 42,
            text: "hel".to_owned(),
        }
    );
}

/// Global error fan-out (design-doc section 9.4): an `error` frame with
/// `request_id: null` must be broadcast to the global-error channel
/// instead of dropped, and must NEVER resolve any request's pending
/// final-outcome receiver — it carries no request id at all.
#[tokio::test]
async fn global_error_dispatch_broadcasts_and_never_resolves_pending() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, _models_rx) = broadcast::channel(4);
    let (attachment_tx, _attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
    let (global_tx, mut global_rx) = broadcast::channel(4);
    let (result_tx, mut result_rx) = oneshot::channel();
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };
    state.pending.insert("r1".to_owned(), result_tx);

    let frame: ServerMessage = serde_json::from_str(
        r#"{"type":"error","request_id":null,"code":"backend_error","message":"overloaded"}"#,
    )
    .expect("global error frame parses");
    dispatch_frame(
        &mut state,
        &status_tx,
        &agent_tx,
        &tool_tx,
        &background_tx,
        &cwd_tx,
        &thread_renamed_tx,
        &show_file_tx,
        &delta_tx,
        &models_tx,
        &attachment_tx,
        &attachments_result_tx,
        &global_tx,
        frame,
    )
    .await;

    assert!(
        state.pending.contains_key("r1"),
        "global error must not consume the pending entry"
    );
    assert!(
        result_rx.try_recv().is_err(),
        "final-outcome receiver must stay unresolved"
    );
    let update = global_rx.try_recv().expect("global error fanned out");
    assert_eq!(
        update,
        GlobalErrorUpdate {
            code: ErrorCode::BackendError,
            message: "overloaded".to_owned(),
            server_protocol_version: None,
        }
    );
}
