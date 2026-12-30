//! Model catalog and attachment request tests.

use super::*;

/// The empty-prompt guard mirrors the backend's contract (8aa13ed): an
/// attachment-only turn (empty prompt, non-empty `attachments`) is valid
/// and reaches the pipeline, while an empty prompt with no attachments
/// (or an empty list) is still rejected before any frame is built.
#[tokio::test]
async fn attachment_only_send_passes_the_guard_and_bare_empty_prompt_still_fails() {
    let sink = RecordingSink::new();
    let (mut actor, _public) = test_actor(BridgeMode::Mock, 0, Duration::from_millis(1), sink);
    actor.start_mock();

    // Empty prompt + one attachment: accepted, a wire request id answers.
    let spec: SendRequestSpec = serde_json::from_value(json!({
        "prompt": "",
        "threadId": "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071",
        "attachments": [
            {
                "path": "/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/photo-abc.png",
                "filename": "photo.png",
                "mimeType": "image/png",
                "size": 15_728_640
            }
        ]
    }))
    .expect("attachment-only spec deserializes");
    let (tx, rx) = tokio::sync::oneshot::channel();
    actor.handle_send(spec, None, tx).await;
    let request_id = rx
        .await
        .expect("a reply arrives")
        .expect("an attachment-only turn is accepted");
    assert!(
        uuid::Uuid::parse_str(&request_id).is_ok(),
        "the pipeline minted the request id, got {request_id}"
    );

    // Whitespace-only prompt + explicitly empty list: still rejected
    // client-side, before any session work.
    let spec: SendRequestSpec = serde_json::from_value(json!({
        "prompt": "   ",
        "threadId": "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071",
        "attachments": []
    }))
    .expect("empty-attachments spec deserializes");
    let (tx, rx) = tokio::sync::oneshot::channel();
    actor.handle_send(spec, None, tx).await;
    let error = rx
        .await
        .expect("a reply arrives")
        .expect_err("a bare empty prompt is rejected");
    assert_eq!(error, "prompt must not be empty");

    // No attachments field at all: same rejection.
    let spec: SendRequestSpec = serde_json::from_value(json!({ "prompt": "", "threadId": "t" }))
        .expect("fieldless spec deserializes");
    let (tx, rx) = tokio::sync::oneshot::channel();
    actor.handle_send(spec, None, tx).await;
    let error = rx
        .await
        .expect("a reply arrives")
        .expect_err("a fieldless empty prompt is rejected");
    assert_eq!(error, "prompt must not be empty");

    actor.drop_mock("test teardown");
}

/// The catalog crosses from the protocol's snake_case entries to the
/// frontend's camelCase ones without losing a field, and the mock session's
/// canned catalog keeps the shape the selector consumes: several entries,
/// exactly one active, an image model among them.
#[test]
fn models_catalog_maps_the_wire_update_and_the_mock_is_shape_identical() {
    use chibi_client::request_pipeline::ModelsResultUpdate;
    use chibi_protocol::{DefaultModel, ModelEntry};

    let update = ModelsResultUpdate {
        request_id: "m1".to_owned(),
        models: vec![ModelEntry {
            name: "gpt-example".to_owned(),
            provider: "openai".to_owned(),
            display_name: "GPT Example".to_owned(),
            active: true,
            image_generation: false,
        }],
        default: Some(DefaultModel {
            provider: "openai".to_owned(),
            model: "gpt-example".to_owned(),
        }),
    };
    let catalog = ModelsCatalog::from(update);
    let payload = serde_json::to_value(&catalog).expect("catalog serializes");
    assert_eq!(payload["models"][0]["name"], "gpt-example");
    assert_eq!(payload["models"][0]["provider"], "openai");
    assert_eq!(
        payload["models"][0]["displayName"], "GPT Example",
        "the frontend reads camelCase"
    );
    assert_eq!(payload["models"][0]["active"], true);
    assert_eq!(payload["models"][0]["imageGeneration"], false);
    assert_eq!(payload["default"]["provider"], "openai");
    assert_eq!(payload["default"]["model"], "gpt-example");

    let mock = mock_models_catalog();
    assert_eq!(mock.models.len(), 2, "a small canned catalog");
    assert_eq!(
        mock.models.iter().filter(|entry| entry.active).count(),
        1,
        "exactly one mock entry is the active selection"
    );
    assert!(mock.default.is_some());

    // The event payload keeps the same key names (and drops an absent
    // `default` rather than sending `null`, like every other payload).
    let empty = ModelsCatalog {
        models: Vec::new(),
        default: None,
    };
    assert_eq!(models_payload(&empty), json!({ "models": [] }));
}

/// `list_models` waits for the outcome of the one `models` request it
/// sent: the catalog is returned, the backend's own error frame for that
/// request surfaces as the real error instead of a deadline, a backend
/// that never answers resolves as a deadline, and a dropped outcome
/// sender (session torn down mid-wait) is reported as a closed channel.
#[tokio::test]
async fn await_models_answer_returns_the_catalog_and_the_real_error() {
    use chibi_client::request_pipeline::ModelsResultUpdate;
    use chibi_protocol::ModelEntry;

    let entry = |name: &str| ModelEntry {
        name: name.to_owned(),
        provider: "openai".to_owned(),
        display_name: name.to_owned(),
        active: true,
        image_generation: false,
    };

    // The correlated catalog resolves the wait.
    let (tx, rx) = oneshot::channel();
    tx.send(Ok(ModelsResultUpdate {
        request_id: "mine".to_owned(),
        models: vec![entry("mine")],
        default: None,
    }))
    .unwrap();
    let catalog = await_models_answer(rx, Duration::from_secs(5))
        .await
        .expect("the correlated answer is returned");
    assert_eq!(catalog.models.len(), 1);
    assert_eq!(catalog.models[0].name, "mine");

    // The backend's real error frame for this request surfaces as-is.
    let (tx, rx) = oneshot::channel();
    tx.send(Err(BackendError::RequestFailed {
        request_id: Some("m1".to_owned()),
        code: ErrorCode::RequestFailed,
        message: "The model listing is not available right now.".to_owned(),
    }))
    .unwrap();
    let err = await_models_answer(rx, Duration::from_secs(5))
        .await
        .expect_err("the backend's own refusal is a failure, not a catalog");
    assert!(
        err.contains("model listing is not available"),
        "the real error reaches the caller, got {err}"
    );

    // A silent backend (outcome sender alive, nothing sent): the deadline
    // wins instead of hanging the command.
    let (_silent_tx, silent) = oneshot::channel();
    let started = std::time::Instant::now();
    let err = await_models_answer(silent, Duration::from_millis(30))
        .await
        .expect_err("an answerless backend must not hang the command");
    assert!(err.contains("timed out"), "got {err}");
    assert!(started.elapsed() < Duration::from_secs(5));

    // A dropped outcome sender (session torn down mid-wait) is reported
    // as a closed channel, not a hang.
    let (closed_tx, closed_rx) =
        oneshot::channel::<chibi_client::request_pipeline::ModelsOutcome>();
    drop(closed_tx);
    let err = await_models_answer(closed_rx, Duration::from_secs(5))
        .await
        .expect_err("a closed channel is a failure, not a hang");
    assert!(err.contains("closed"), "got {err}");
}
