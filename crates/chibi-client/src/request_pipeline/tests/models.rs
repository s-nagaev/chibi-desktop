use std::collections::HashMap;

use chibi_protocol::{ClientMessage, DefaultModel, ErrorCode, ServerMessage};
use tokio::sync::{broadcast, oneshot};

use crate::backend_client::BackendError;

use super::super::actor::ActorState;
use super::super::args::RequestArgs;
use super::super::dispatch::dispatch_frame;
use super::super::handlers::request_message;
use super::super::updates::ModelsOutcome;

// -----------------------------------------------------------------------
// Model selection plumbing
// -----------------------------------------------------------------------

/// The optional per-request model override is a builder knob: unset means
/// "keep the thread's model", set means "answer with this one". The frame
/// is what the backend sees, so the serialized shape is the contract: the
/// key is absent when unset (a request without a selection stays exactly
/// as it was before the field existed) and present when set.
#[test]
fn request_frame_carries_the_model_override_only_when_selected() {
    let plain = request_message(
        &RequestArgs::new("r1", 7, "who answers?"),
        "/workspace/root",
    );
    let value = serde_json::to_value(&plain).expect("frame serializes");
    assert_eq!(value["type"], "request");
    assert_eq!(value["workspace_root"], "/workspace/root");
    assert!(
        value.get("model").is_none(),
        "unset model must be omitted, got {value}"
    );

    let selected = request_message(
        &RequestArgs::new("r2", 7, "who answers?").model("gpt-example"),
        "/workspace/root",
    );
    let value = serde_json::to_value(&selected).expect("frame serializes");
    assert_eq!(
        value["model"], "gpt-example",
        "a selected model must reach the wire"
    );

    // The frame round-trips back into the same variant with the override
    // intact (the backend and the fixtures use the same schema).
    let parsed: ClientMessage = serde_json::from_value(value).expect("the frame parses back");
    match parsed {
        ClientMessage::Request { model, .. } => {
            assert_eq!(model.as_deref(), Some("gpt-example"));
        }
        other => panic!("expected Request, got {other:?}"),
    }
}

/// Non-terminal lifecycle: a `models_result` frame fans out to the models
/// channel and never resolves a chat request's pending final-outcome
/// receiver: the catalog answers the standalone `models` request, whose
/// correlation entry lives in its own table.
#[tokio::test]
async fn models_result_dispatch_never_resolves_pending() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, mut models_rx) = broadcast::channel(4);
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
        r#"{"type":"models_result","request_id":"m1","models":[{"name":"gpt-example","provider":"openai","display_name":"GPT Example","active":true,"image_generation":false}],"default":{"provider":"openai","model":"gpt-example"}}"#,
    )
    .expect("models_result frame parses");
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
        "a catalog answer must not consume a chat request's pending entry"
    );
    assert!(
        result_rx.try_recv().is_err(),
        "final-outcome receiver must stay unresolved"
    );
    let update = models_rx.try_recv().expect("catalog fanned out");
    assert_eq!(update.request_id, "m1");
    assert_eq!(update.models.len(), 1);
    assert_eq!(update.models[0].name, "gpt-example");
    assert!(update.models[0].active);
    assert_eq!(
        update.default,
        Some(DefaultModel {
            provider: "openai".to_owned(),
            model: "gpt-example".to_owned(),
        })
    );
}

/// Non-terminal lifecycle: the model catalog answer is a catalog frame,
/// not a terminal one: a `models_result` whose id was never used as a
/// request id leaves every pending entry strictly alone (the two id
/// spaces can never collide, and this pins that the dispatch does not
/// even try).
#[tokio::test]
async fn models_result_dispatch_ignores_a_pending_id_collision() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, mut models_rx) = broadcast::channel(4);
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
    state.pending.insert("m1".to_owned(), result_tx);

    let frame: ServerMessage = serde_json::from_str(
        r#"{"type":"models_result","request_id":"m1","models":[],"default":null}"#,
    )
    .expect("models_result frame parses");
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
        state.pending.contains_key("m1"),
        "the catalog dispatch must not resolve a chat request"
    );
    assert!(result_rx.try_recv().is_err());
    let update = models_rx.try_recv().expect("catalog fanned out");
    assert!(update.models.is_empty());
    assert_eq!(update.default, None, "a null default parses as absent");
}

/// A `models` request whose backend answers with an `error` frame (a
/// listing outage, say) resolves its own wait with the real error
/// instead of being dropped until the caller's deadline. The chat-request
/// `pending` table stays untouched: the error belongs to the models
/// correlation entry, not to a chat request.
#[tokio::test]
async fn models_error_frame_resolves_the_models_wait() {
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
    let (global_tx, _global_rx) = broadcast::channel(4);
    let (result_tx, mut result_rx) = oneshot::channel();
    let (models_tx_out, mut models_rx_out) = oneshot::channel::<ModelsOutcome>();
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };
    state.pending.insert("r1".to_owned(), result_tx);
    state.models_pending.insert("m1".to_owned(), models_tx_out);

    let frame: ServerMessage = serde_json::from_str(
        r#"{"type":"error","request_id":"m1","code":"request_failed","message":"The model listing is not available right now."}"#,
    )
    .expect("error frame parses");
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
        state.models_pending.is_empty(),
        "the models error frame must consume the models correlation entry"
    );
    assert!(
        state.pending.contains_key("r1"),
        "a models error frame is not a chat request's terminal frame"
    );
    assert!(result_rx.try_recv().is_err());
    match models_rx_out.try_recv().expect("the models wait resolved") {
        Err(BackendError::RequestFailed { code, message, .. }) => {
            assert_eq!(code, ErrorCode::RequestFailed);
            assert!(
                message.contains("model listing is not available"),
                "the backend's own message travels, got {message}"
            );
        }
        other => panic!("expected the backend's real error, got {other:?}"),
    }
}

/// A `models_result` frame resolves the waiting `models` caller with the
/// catalog through its own correlation entry, and fans the same catalog
/// out on the broadcast (the UI event path).
#[tokio::test]
async fn models_result_frame_resolves_the_models_wait_and_fans_out() {
    let (status_tx, _status_rx) = broadcast::channel(4);
    let (agent_tx, _agent_rx) = broadcast::channel(4);
    let (tool_tx, _tool_rx) = broadcast::channel(4);
    let (background_tx, _background_rx) = broadcast::channel(4);
    let (cwd_tx, _cwd_rx) = broadcast::channel(4);
    let (thread_renamed_tx, _thread_renamed_rx) = broadcast::channel(4);
    let (show_file_tx, _show_file_rx) = broadcast::channel(4);
    let (delta_tx, _delta_rx) = broadcast::channel(4);
    let (models_tx, mut models_rx) = broadcast::channel(4);
    let (attachment_tx, _attachment_rx) = broadcast::channel(4);
    let (attachments_result_tx, _attachments_result_rx) = broadcast::channel(4);
    let (global_tx, _global_rx) = broadcast::channel(4);
    let (models_tx_out, mut models_rx_out) = oneshot::channel::<ModelsOutcome>();
    let mut state = ActorState {
        stdin: None,
        reaper: None,
        pending: HashMap::new(),
        models_pending: HashMap::new(),
        broken_reason: None,
    };
    state.models_pending.insert("m1".to_owned(), models_tx_out);

    let frame: ServerMessage = serde_json::from_str(
        r#"{"type":"models_result","request_id":"m1","models":[{"name":"gpt-example","provider":"openai","display_name":"GPT Example","active":true,"image_generation":false}],"default":{"provider":"openai","model":"gpt-example"}}"#,
    )
    .expect("models_result frame parses");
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

    assert!(state.models_pending.is_empty());
    match models_rx_out.try_recv().expect("the models wait resolved") {
        Ok(update) => {
            assert_eq!(update.request_id, "m1");
            assert_eq!(update.models.len(), 1);
            assert_eq!(update.models[0].name, "gpt-example");
        }
        Err(err) => panic!("expected the catalog, got {err:?}"),
    }
    let broadcast = models_rx.try_recv().expect("catalog fanned out");
    assert_eq!(broadcast.request_id, "m1");
}
