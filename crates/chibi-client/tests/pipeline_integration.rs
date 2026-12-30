//! Integration tests for the request pipeline against the
//! deterministic fake backend (`tests/fake_backend.py` at the workspace
//! root, vendored from chibi-tui per design-doc section 2.2).
//!
//! Every await step is wrapped in a generous timeout so a protocol deadlock
//! fails fast in CI instead of hanging the suite.

use std::time::Duration;

use chibi_client::backend_client::BackendError;
use chibi_client::request_pipeline::{RequestArgs, RequestPipeline, StatusUpdate};
use chibi_protocol::{CursorPosition, ErrorCode, Selection, ServerMessage, StatusState};

const TIMEOUT: Duration = Duration::from_secs(10);

/// The fake backend lives at the workspace `tests/` dir (shared with the
/// future src-tauri integration tests), not inside this crate. Tests run
/// with CWD = crate dir, so the `CHIBI_FAKE_BACKEND` seam is pointed at the
/// absolute path resolved from `CARGO_MANIFEST_DIR`.
fn fake_pipeline_env() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let script =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fake_backend.py");
        // SAFETY: process-global env mutation, done exactly once before any
        // test connects (the Once guard serializes all racers on this
        // single write; every test agrees on the same value).
        unsafe { std::env::set_var("CHIBI_FAKE_BACKEND", script) };
    });
}

async fn connect(extra: &[&str]) -> RequestPipeline {
    fake_pipeline_env();
    let extra: Vec<String> = extra.iter().map(|s| (*s).to_owned()).collect();
    tokio::time::timeout(TIMEOUT, RequestPipeline::connect_with_args(".", 16, &extra))
        .await
        .expect("connect within timeout")
        .expect("connect succeeds")
}

async fn send(
    pipeline: &RequestPipeline,
    args: RequestArgs,
) -> tokio::sync::oneshot::Receiver<Result<ServerMessage, BackendError>> {
    tokio::time::timeout(TIMEOUT, pipeline.send_request(args))
        .await
        .expect("send_request within timeout")
        .expect("send_request accepted")
}

/// Wait for the next status for `request_id` on the subscription.
async fn next_status_for(
    sub: &mut tokio::sync::broadcast::Receiver<StatusUpdate>,
    request_id: &str,
) -> StatusUpdate {
    loop {
        let update = tokio::time::timeout(TIMEOUT, sub.recv())
            .await
            .expect("status within timeout")
            .expect("status channel alive");
        if update.request_id.0 == request_id {
            return update;
        }
    }
}

/// Drain statuses for `request_id` until it reaches `target`. The protocol
/// always emits `queued` before `running`, so waiting for a later state means
/// consuming the earlier ones — never asserting on the first frame.
async fn wait_for_state(
    sub: &mut tokio::sync::broadcast::Receiver<StatusUpdate>,
    request_id: &str,
    target: StatusState,
) -> StatusUpdate {
    loop {
        let update = next_status_for(sub, request_id).await;
        if update.state == target {
            return update;
        }
    }
}

#[tokio::test]
async fn valid_session_status_then_result_correlated() {
    let pipeline = connect(&[]).await;
    let mut sub = pipeline.subscribe_status();

    let rx = send(
        &pipeline,
        RequestArgs::new("01HXY9K1ABCDEFGH", 3, "Explain what this function does.")
            .active_file("/home/user/projects/demo/src/main.py")
            .selection(Selection {
                start_line: 10,
                end_line: 22,
                text: "def foo():\n    return 42".to_owned(),
            })
            .cursor_position(CursorPosition {
                line: 15,
                character: 8,
            })
            .language_id("python"),
    )
    .await;

    // Exactly Queued then Running, in that order.
    let queued = next_status_for(&mut sub, "01HXY9K1ABCDEFGH").await;
    assert_eq!(queued.state, StatusState::Queued);
    let running = next_status_for(&mut sub, "01HXY9K1ABCDEFGH").await;
    assert_eq!(running.state, StatusState::Running);
    assert!(
        tokio::time::timeout(Duration::from_millis(200), sub.recv())
            .await
            .is_err(),
        "no further statuses expected"
    );

    // Final outcome on the per-request receiver.
    let outcome = tokio::time::timeout(TIMEOUT, rx)
        .await
        .expect("result within timeout")
        .expect("final frame present");
    match outcome.expect("request succeeds") {
        ServerMessage::Result {
            request_id,
            content,
            model,
            provider,
            ..
        } => {
            assert_eq!(request_id, "01HXY9K1ABCDEFGH");
            assert!(content.contains("42"), "content: {content}");
            assert_eq!(model.as_deref(), Some("gpt-example"));
            assert_eq!(provider.as_deref(), Some("openai"));
        }
        other => panic!("expected Result, got: {other:?}"),
    }

    // Map cleanup proof: the same id is free again and gets served again.
    let rx2 = send(
        &pipeline,
        RequestArgs::new("01HXY9K1ABCDEFGH", 3, "And once more?"),
    )
    .await;
    let _queued2 = next_status_for(&mut sub, "01HXY9K1ABCDEFGH").await;
    let _running2 = next_status_for(&mut sub, "01HXY9K1ABCDEFGH").await;
    let outcome2 = tokio::time::timeout(TIMEOUT, rx2)
        .await
        .expect("second result within timeout")
        .expect("final frame present");
    assert!(outcome2.is_ok());

    pipeline.shutdown().await.unwrap();
}

#[tokio::test]
async fn valid_cancel_resolves_only_target() {
    let pipeline = connect(&[]).await;

    let rx = send(
        &pipeline,
        RequestArgs::new("01HXY9K2CANCELL0", 1, "Long running task"),
    )
    .await;

    // Prove it is actually in flight before cancelling. `queued` precedes
    // `running` by protocol design — drain until the target state.
    let mut sub = pipeline.subscribe_status();
    let running = wait_for_state(&mut sub, "01HXY9K2CANCELL0", StatusState::Running).await;
    assert_eq!(running.state, StatusState::Running);

    tokio::time::timeout(TIMEOUT, pipeline.cancel("01HXY9K2CANCELL0"))
        .await
        .expect("cancel call within timeout")
        .expect("cancel accepted");

    let outcome = tokio::time::timeout(TIMEOUT, rx)
        .await
        .expect("cancelled answer within timeout")
        .expect("final frame present");
    match outcome {
        Err(BackendError::RequestFailed { code, .. }) => {
            assert_eq!(code, ErrorCode::Cancelled)
        }
        other => panic!("expected Cancelled RequestFailed, got: {other:?}"),
    }

    // Negative control: unknown id rejected locally without a wire round trip.
    let err = tokio::time::timeout(TIMEOUT, pipeline.cancel("01HXY9K6NOPE0000"))
        .await
        .expect("negative cancel within timeout")
        .expect_err("unknown cancel must fail");
    assert!(
        matches!(
            err,
            BackendError::UnknownRequest { ref request_id } if request_id == "01HXY9K6NOPE0000"
        ),
        "got: {err:?}"
    );

    pipeline.shutdown().await.unwrap();
}

#[tokio::test]
async fn valid_shutdown_graceful_exit() {
    let pipeline = connect(&[]).await;
    tokio::time::timeout(TIMEOUT, pipeline.shutdown())
        .await
        .expect("shutdown within timeout")
        .expect("graceful exit 0");
}

#[tokio::test]
async fn garbage_server_output_does_not_kill_pipeline() {
    let pipeline = connect(&["--garbage-on-start"]).await;
    let mut sub = pipeline.subscribe_status();

    let rx = send(
        &pipeline,
        RequestArgs::new("01GARBAGEPROOF001", 7, "short prompt"),
    )
    .await;

    let queued = next_status_for(&mut sub, "01GARBAGEPROOF001").await;
    assert_eq!(queued.state, StatusState::Queued);
    let running = next_status_for(&mut sub, "01GARBAGEPROOF001").await;
    assert_eq!(running.state, StatusState::Running);

    let outcome = tokio::time::timeout(TIMEOUT, rx)
        .await
        .expect("result within timeout despite garbage line")
        .expect("final frame present");
    assert!(outcome.is_ok(), "got: {outcome:?}");

    pipeline.shutdown().await.unwrap();
}

#[tokio::test]
async fn broken_pipe_fails_pending_and_reconnect_restores() {
    let mut pipeline = connect(&["--crash-after-running"]).await;
    let mut sub = pipeline.subscribe_status();

    let rx = send(
        &pipeline,
        RequestArgs::new("01BRKPIPE00000001", 1, "this will crash the backend"),
    )
    .await;

    let running = wait_for_state(&mut sub, "01BRKPIPE00000001", StatusState::Running).await;
    assert_eq!(running.state, StatusState::Running);

    // Backend os._exit(69)ed right after `running`: the reader must notice
    // EOF/Died and fail all pending with Broken.
    let outcome = tokio::time::timeout(TIMEOUT, rx)
        .await
        .expect("broken-pipe failure within timeout")
        .expect("final frame present");
    assert!(
        matches!(&outcome, Err(BackendError::Broken(_))),
        "expected Broken, got: {outcome:?}"
    );

    // New requests are refused while broken (and their receivers resolved).
    let err = tokio::time::timeout(
        TIMEOUT,
        pipeline.send_request(RequestArgs::new("01BRKPIPEDENIED01", 1, "nope")),
    )
    .await
    .expect("send while broken within timeout")
    .expect_err("broken pipeline refuses new requests");
    assert!(matches!(err, BackendError::Broken(_)), "got: {err:?}");

    // Reconnect restores full service.
    tokio::time::timeout(TIMEOUT, pipeline.reconnect())
        .await
        .expect("reconnect within timeout")
        .expect("reconnect succeeds");

    let rx2 = send(
        &pipeline,
        RequestArgs::new("01BRKPIPE00000002", 2, "after reconnect"),
    )
    .await;
    let queued = next_status_for(&mut sub, "01BRKPIPE00000002").await;
    assert_eq!(queued.state, StatusState::Queued);
    let running2 = next_status_for(&mut sub, "01BRKPIPE00000002").await;
    assert_eq!(running2.state, StatusState::Running);

    let outcome2 = tokio::time::timeout(TIMEOUT, rx2)
        .await
        .expect("post-reconnect result within timeout")
        .expect("final frame present");
    assert!(outcome2.is_ok(), "got: {outcome2:?}");

    tokio::time::timeout(TIMEOUT, pipeline.shutdown())
        .await
        .expect("cleanup shutdown within timeout")
        .expect("graceful shutdown after reconnect");
}

#[tokio::test]
async fn status_channel_is_broadcast_not_oneshot() {
    let pipeline = connect(&[]).await;
    let mut sub_a = pipeline.subscribe_status();
    let mut sub_b = pipeline.subscribe_status();

    let rx = send(
        &pipeline,
        RequestArgs::new("01FANOUTCHECK0001", 4, "fan-out check"),
    )
    .await;

    for sub in [&mut sub_a, &mut sub_b] {
        let queued = next_status_for(sub, "01FANOUTCHECK0001").await;
        assert_eq!(queued.state, StatusState::Queued);
        let running = next_status_for(sub, "01FANOUTCHECK0001").await;
        assert_eq!(running.state, StatusState::Running);
    }

    let outcome = tokio::time::timeout(TIMEOUT, rx)
        .await
        .expect("result within timeout")
        .expect("final frame present");
    // The statuses were pure fan-out; the final outcome still lands here.
    assert!(matches!(outcome, Ok(ServerMessage::Result { .. })));

    pipeline.shutdown().await.unwrap();
}

// fieldless result frame -----------------------

/// A backend variant that omits the optional `model`/`provider` fields on
/// the result frame (old backend / fallback) must parse leniently into
/// `None` on both — the UI then keeps the plain `● Chibi` header.
#[tokio::test]
async fn result_without_model_fields_parses_with_none() {
    let pipeline = connect(&["--result-without-model"]).await;

    let rx = send(
        &pipeline,
        RequestArgs::new("01NOMODELFIELD001", 5, "who answered?"),
    )
    .await;
    let outcome = tokio::time::timeout(TIMEOUT, rx)
        .await
        .expect("result within timeout")
        .expect("final frame present");
    match outcome.expect("request succeeds") {
        ServerMessage::Result {
            request_id,
            content,
            model,
            provider,
            ..
        } => {
            assert_eq!(request_id, "01NOMODELFIELD001");
            assert!(content.contains("42"));
            assert_eq!(model, None, "fieldless frame → no model label");
            assert_eq!(provider, None, "fieldless frame → no provider label");
        }
        other => panic!("expected Result, got: {other:?}"),
    }

    pipeline.shutdown().await.unwrap();
}

/// Section 9.1 opt-in deadline against a real child process: a backend that
/// takes ~1 s to answer is cut off at 100 ms as `DeadlineExceeded`, while the
/// same backend answers normally when no deadline is requested (the default).
/// Both halves matter: the deadline is opt-in, never implicit.
#[tokio::test]
async fn opt_in_deadline_cuts_a_slow_backend_off_while_the_default_waits() {
    let pipeline = connect(&["--result-delay", "1"]).await;

    let started = std::time::Instant::now();
    let cut_off = pipeline
        .send_request_with_deadline(
            RequestArgs::new("01DEADLINE0001", 7, "takes a second"),
            Some(Duration::from_millis(100)),
        )
        .await;
    let elapsed = started.elapsed();
    match cut_off {
        Err(BackendError::DeadlineExceeded {
            request_id,
            timeout,
        }) => {
            assert_eq!(request_id, "01DEADLINE0001");
            assert_eq!(timeout, Duration::from_millis(100));
        }
        other => panic!("expected DeadlineExceeded, got: {other:?}"),
    }
    assert!(
        elapsed < Duration::from_millis(900),
        "the 100 ms deadline must beat the 1 s answer, took {elapsed:?}"
    );

    let started = std::time::Instant::now();
    let answered = pipeline
        .send_request_with_deadline(RequestArgs::new("01DEADLINE0002", 7, "patient"), None)
        .await;
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_millis(900),
        "no deadline must wait for the real answer, returned after {elapsed:?}"
    );
    match answered {
        Ok(ServerMessage::Result { request_id, .. }) => assert_eq!(request_id, "01DEADLINE0002"),
        other => panic!("expected the real result with no deadline, got: {other:?}"),
    }

    pipeline.shutdown().await.unwrap();
}

// model selection + catalog --------------

/// The optional per-request model override travels on the wire: the fake
/// backend names the model it received on the result frame, so a green
/// assertion here proves the selection left the client (a request without an
/// override still answers with the backend's own default, i.e. the field was
/// genuinely absent).
#[tokio::test]
async fn request_model_override_reaches_the_backend() {
    let pipeline = connect(&[]).await;

    let rx = send(
        &pipeline,
        RequestArgs::new("01MODELOVER00001", 9, "who answers?").model("claude-example"),
    )
    .await;
    let outcome = tokio::time::timeout(TIMEOUT, rx)
        .await
        .expect("result within timeout")
        .expect("final frame present");
    match outcome.expect("request succeeds") {
        ServerMessage::Result { model, .. } => {
            assert_eq!(
                model.as_deref(),
                Some("claude-example"),
                "the selection must reach the backend"
            );
        }
        other => panic!("expected Result, got: {other:?}"),
    }

    // Control: no selection → the backend's own default, so the override
    // cannot have been a wire-level accident.
    let rx = send(
        &pipeline,
        RequestArgs::new("01MODELOVER00002", 9, "and now?"),
    )
    .await;
    let outcome = tokio::time::timeout(TIMEOUT, rx)
        .await
        .expect("result within timeout")
        .expect("final frame present");
    match outcome.expect("request succeeds") {
        ServerMessage::Result { model, .. } => assert_eq!(model.as_deref(), Some("gpt-example")),
        other => panic!("expected Result, got: {other:?}"),
    }

    pipeline.shutdown().await.unwrap();
}

/// The ready frame's `capabilities.models` is captured at connect and the
/// `models` request is answered on the dedicated models channel, correlated by
/// the id the caller minted.
#[tokio::test]
async fn models_capability_and_catalog_request_round_trip() {
    let pipeline = connect(&[]).await;
    assert!(
        pipeline.models_capability(),
        "the fake backend advertises capabilities.models"
    );

    // Subscribe BEFORE asking (the answer also fans out as a broadcast).
    let mut sub = pipeline.subscribe_models();
    let outcome_rx = tokio::time::timeout(
        TIMEOUT,
        pipeline.request_models("01MODELSREQ00001", Some(4)),
    )
    .await
    .expect("request_models within timeout")
    .expect("models frame accepted");

    // The correlated outcome resolves the caller's own wait with the catalog.
    let update = tokio::time::timeout(TIMEOUT, outcome_rx)
        .await
        .expect("catalog outcome within timeout")
        .expect("models outcome channel alive")
        .expect("models request succeeds");
    assert_eq!(update.request_id, "01MODELSREQ00001");

    // The same catalog fans out on the models broadcast.
    let broadcast = tokio::time::timeout(TIMEOUT, sub.recv())
        .await
        .expect("catalog fan-out within timeout")
        .expect("models channel alive");
    assert_eq!(broadcast.request_id, "01MODELSREQ00001");
    assert_eq!(broadcast.models.len(), 3);
    assert_eq!(broadcast.models[0].name, "gpt-example");

    assert_eq!(
        update.models.len(),
        3,
        "the fake catalog lists three models"
    );
    assert_eq!(
        update.models.iter().filter(|entry| entry.active).count(),
        1,
        "exactly one entry is the active selection"
    );
    assert_eq!(update.models[0].name, "gpt-example");
    assert_eq!(update.models[0].provider, "openai");
    assert_eq!(update.models[0].display_name, "GPT Example");
    assert!(update.models[0].active);
    assert!(!update.models[0].image_generation);
    assert!(
        update.models.iter().any(|entry| entry.image_generation),
        "the catalog marks the image model"
    );
    assert_eq!(
        update.default,
        Some(chibi_protocol::DefaultModel {
            provider: "openai".to_owned(),
            model: "gpt-example".to_owned(),
        })
    );

    pipeline.shutdown().await.unwrap();
}

/// A backend that does not advertise the capability reports `false`, which is
/// the signal callers gate on: putting the frame on the wire anyway only
/// produces the backend's `unknown_message` error, which surfaces as a global
/// error the UI would show as an unexplained warning.
#[tokio::test]
async fn models_capability_is_false_when_the_backend_lacks_it() {
    let pipeline = connect(&["--without-models-capability"]).await;
    assert!(
        !pipeline.models_capability(),
        "an unadvertised capability must read as absent"
    );
    pipeline.shutdown().await.unwrap();
}
