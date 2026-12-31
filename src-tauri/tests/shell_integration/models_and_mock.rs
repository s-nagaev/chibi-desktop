//! Model selection and catalog tests, plus the mock bridge (section 3.5).

use super::common::{Live, SERIAL, TIMEOUT, spec, temp_dir, wait_for, wait_for_matching};

use chibi_desktop_lib::bridge::{
    Bridge, BridgeConfig, BridgeMode, EVENT_BACKEND_ERROR, EVENT_CWD_UPDATE, EVENT_MODELS,
    EVENT_READY, EVENT_RESULT, EVENT_STATUS, RecordingSink, connection,
};
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

// ---------------------------------------------------------------------------
// Model selection and catalog (model selector)
// ---------------------------------------------------------------------------

/// `list_models` against the real child: the catalog comes back as the
/// command's value AND reaches the webview as a `backend://models` event, and
/// the ready frame advertises the capability the selector gates on.
#[tokio::test]
async fn live_list_models_returns_the_catalog_and_emits_the_event() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch("models", &[], BridgeConfig::DEFAULT_STALL_TIMEOUT).await;
    live.ready().await;

    let ready = live.bridge.ready_info().expect("ready info cached");
    assert!(
        ready.models,
        "the backend advertises capabilities.models, which is what the UI gates on"
    );
    let ready_event = live
        .sink
        .payloads(EVENT_READY)
        .pop()
        .expect("ready event recorded");
    assert_eq!(ready_event["models"], json!(true));

    let thread_id = "11111111-2222-4333-8444-999999999999";
    let catalog = live
        .bridge
        .list_models(Some(thread_id))
        .await
        .expect("catalog returned");
    assert_eq!(
        catalog.models.len(),
        3,
        "the fake catalog lists three models"
    );
    assert_eq!(
        catalog.models.iter().filter(|entry| entry.active).count(),
        1,
        "exactly one entry is the thread's active selection"
    );
    assert_eq!(catalog.models[0].name, "gpt-example");
    assert_eq!(catalog.models[0].display_name, "GPT Example");
    assert!(
        catalog.models.iter().any(|entry| entry.image_generation),
        "the catalog marks the image model"
    );
    assert_eq!(
        catalog.default.as_ref().map(|d| d.model.as_str()),
        Some("gpt-example"),
        "the account default rides along"
    );

    // The same answer fanned out to the event surface (the pump's job).
    let (_, event) = wait_for(&live.sink, EVENT_MODELS, TIMEOUT).await;
    assert_eq!(event["models"][0]["name"], json!("gpt-example"));
    assert_eq!(
        event["models"][0]["displayName"],
        json!("GPT Example"),
        "the event payload is camelCase for the frontend"
    );
    assert_eq!(event["models"][0]["active"], json!(true));
    assert_eq!(event["default"]["model"], json!("gpt-example"));

    live.teardown().await;
}

/// The capability gate: a session whose ready frame never advertised
/// `capabilities.models` is refused locally, so no `models` frame reaches a
/// backend that would answer it with a global `unknown_message` error. The
/// connection itself is untouched by the refusal.
#[tokio::test]
async fn live_list_models_is_refused_when_the_capability_is_missing() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "models-gate",
        &["--without-models-capability"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let ready = live.bridge.ready_info().expect("ready info cached");
    assert!(!ready.models, "the backend advertised no models capability");
    let ready_event = live
        .sink
        .payloads(EVENT_READY)
        .pop()
        .expect("ready event recorded");
    assert_eq!(ready_event["models"], json!(false));

    let err = live
        .bridge
        .list_models(Some("11111111-2222-4333-8444-999999999999"))
        .await
        .expect_err("an unadvertised capability must be refused, not sent");
    assert!(err.contains("models capability"), "got {err}");

    // Two proof surfaces that nothing went on the wire: no catalog event, and
    // no global error (the frame the backend would have answered with).
    assert!(
        live.sink.payloads(EVENT_MODELS).is_empty(),
        "no catalog event without a request"
    );
    assert!(
        live.sink.payloads(EVENT_BACKEND_ERROR).is_empty(),
        "no models frame may reach a backend that does not support it"
    );
    assert_eq!(
        live.bridge.connection_state().state,
        connection::CONNECTED,
        "the refusal is local: the connection stays up"
    );

    // The session keeps working for everything else.
    let thread_id = "33333333-4444-4555-8666-777777777777";
    live.bridge
        .send_request(spec(thread_id, "still works"))
        .await
        .expect("requests are unaffected by the model capability");
    let result = wait_for_matching(
        &live.sink,
        EVENT_RESULT,
        |p| p["threadId"] == json!(thread_id),
        TIMEOUT,
    )
    .await;
    assert_eq!(result["model"], json!("gpt-example"));

    live.teardown().await;
}

/// A models listing outage (the backend answers the `models` request with an
/// `error` frame carrying its own `request_id`) surfaces as the real error
/// promptly instead of hanging until the 5 s models deadline: the pipeline
/// resolves the waiting caller on the error frame, so `list_models` reports
/// the backend's message and the connection stays up.
#[tokio::test]
async fn live_list_models_surfaces_a_backend_error_frame_instead_of_timing_out() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "models-error",
        &["--models-listing-fails"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let ready = live.bridge.ready_info().expect("ready info cached");
    assert!(
        ready.models,
        "the backend still advertises the capability; only the listing is down"
    );

    let started = std::time::Instant::now();
    let err = live
        .bridge
        .list_models(Some("11111111-2222-4333-8444-999999999999"))
        .await
        .expect_err("a listing outage must be reported, not hidden");
    assert!(
        err.contains("model listing is not available"),
        "the backend's own error message travels, got {err}"
    );
    // The real error frame resolves the wait immediately: the fixed 5 s
    // models deadline is not what ended the command.
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "the error frame must resolve the wait before the 5 s deadline, took {:?}",
        started.elapsed()
    );

    // The listing outage is a failure, not a poison pill: the connection
    // stays up and the session keeps serving requests.
    assert_eq!(live.bridge.connection_state().state, connection::CONNECTED);
    let thread_id = "44444444-5555-4666-8777-888888888888";
    live.bridge
        .send_request(spec(thread_id, "still works"))
        .await
        .expect("requests are unaffected by a listing outage");
    wait_for_matching(
        &live.sink,
        EVENT_RESULT,
        |p| p["threadId"] == json!(thread_id),
        TIMEOUT,
    )
    .await;

    live.teardown().await;
}

/// The selected model travels from the bridge spec into the request frame: the
/// fake backend names the model it received on the result frame, so a green
/// assertion proves the whole path (spec → RequestArgs → wire → answer label).
#[tokio::test]
async fn live_request_forwards_the_selected_model_to_the_backend() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch("model-override", &[], BridgeConfig::DEFAULT_STALL_TIMEOUT).await;
    live.ready().await;

    let thread_id = "22222222-3333-4444-8555-666666666666";
    let mut request = spec(thread_id, "who answers?");
    request.model = Some("claude-example".to_owned());
    live.bridge
        .send_request(request)
        .await
        .expect("request with a model selection accepted");

    let result = wait_for_matching(
        &live.sink,
        EVENT_RESULT,
        |p| p["threadId"] == json!(thread_id),
        TIMEOUT,
    )
    .await;
    assert_eq!(
        result["model"],
        json!("claude-example"),
        "the selection must reach the backend"
    );

    // Control: no selection → the backend's own default.
    let thread_id = "22222222-3333-4444-8555-777777777777";
    live.bridge
        .send_request(spec(thread_id, "and now?"))
        .await
        .expect("request without a selection accepted");
    let result = wait_for_matching(
        &live.sink,
        EVENT_RESULT,
        |p| p["threadId"] == json!(thread_id),
        TIMEOUT,
    )
    .await;
    assert_eq!(result["model"], json!("gpt-example"));

    live.teardown().await;
}

// ---------------------------------------------------------------------------
// Mock mode (section 3.5)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn mock_mode_serves_canned_replies_without_a_backend() {
    let _serial = SERIAL.lock().await;
    let root = temp_dir("mock");
    let sink = RecordingSink::new();
    let bridge = Bridge::launch(
        BridgeConfig::new(BridgeMode::Mock, root.clone()),
        Arc::new(sink.clone()),
    );
    assert!(bridge.is_mock());

    let (_, ready) = wait_for(&sink, EVENT_READY, TIMEOUT).await;
    assert_eq!(ready["serverVersion"], json!("chibi-desktop-mock"));
    assert_eq!(
        ready["models"],
        json!(true),
        "the mock session advertises the capability it can serve"
    );
    assert_eq!(bridge.connection_state().state, connection::CONNECTED);

    let thread_id = "ffffffff-1111-4222-8333-444444444444";
    bridge
        .send_request(spec(thread_id, "Explain the protocol"))
        .await
        .expect("mock accepts the request");

    let (_, status) = wait_for(&sink, EVENT_STATUS, TIMEOUT).await;
    assert_eq!(status["threadId"], json!(thread_id));
    let (_, result) = wait_for(&sink, EVENT_RESULT, TIMEOUT).await;
    assert_eq!(result["threadId"], json!(thread_id));
    assert!(
        result["content"].as_str().is_some_and(|c| c.contains('\n')),
        "the canned reply is markdown"
    );

    // get_cwd in mock mode answers on the same event contract, no process.
    bridge.get_cwd(thread_id).await.expect("mock cwd answer");
    let (_, cwd) = wait_for(&sink, EVENT_CWD_UPDATE, TIMEOUT).await;
    assert_eq!(cwd["threadId"], json!(thread_id));
    assert_eq!(cwd["cwd"], json!(root.display().to_string()));

    // list_models in mock mode answers from the canned catalog: the value for
    // the caller, the `backend://models` event for the webview.
    let catalog = bridge
        .list_models(Some(thread_id))
        .await
        .expect("mock catalog");
    assert_eq!(catalog.models.len(), 2, "a small canned catalog");
    assert_eq!(
        catalog.models.iter().filter(|entry| entry.active).count(),
        1,
        "exactly one mock entry is active"
    );
    assert_eq!(
        catalog.default.as_ref().map(|d| d.model.as_str()),
        Some("mock-chat")
    );
    let (_, models) = wait_for(&sink, EVENT_MODELS, TIMEOUT).await;
    assert_eq!(models["models"][0]["name"], json!("mock-chat"));
    assert_eq!(models["models"][0]["active"], json!(true));
    assert_eq!(models["models"][1]["imageGeneration"], json!(true));

    let unknown = bridge.cancel_request("not-a-request").await.unwrap_err();
    assert!(unknown.contains("unknown request id"), "got {unknown}");
    let _ = std::fs::remove_dir_all(&root);
}
