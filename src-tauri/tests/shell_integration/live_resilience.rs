//! Live bridge resilience tests: unexpected backend death, the bounded
//! auto-retry, the per-request deadline, the payload mapping of the declared
//! `backend://*` events and the stall advisory.

use super::common::{
    Live, SERIAL, TIMEOUT, spec, temp_dir, wait_for, wait_for_connection_state,
    wait_for_error_code, wait_for_matching,
};

use chibi_desktop_lib::bridge::{
    BridgeConfig, EVENT_AGENT_EVENT, EVENT_BACKEND_ERROR, EVENT_CONNECTION, EVENT_CWD_UPDATE,
    EVENT_DELTA, EVENT_ERROR, EVENT_MESSAGE, EVENT_READY, EVENT_RESULT, EVENT_STATUS, connection,
};
use serde_json::json;
use std::time::Duration;

#[tokio::test]
async fn live_backend_death_emits_disconnected_and_fails_the_in_flight_request() {
    let _serial = SERIAL.lock().await;
    // The child hard-exits right after `status running` (exit 69). Auto-retry
    // is disabled here on purpose: this test pins the link-loss surface itself
    // (section 9.4), not the retry behaviour that follows it.
    let live = Live::launch_with_retry(
        "link-lost",
        &["--crash-after-running"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
        0,
        Duration::from_millis(50),
    )
    .await;
    live.ready().await;

    let thread_id = "cccccccc-1111-4222-8333-444444444444";
    live.bridge
        .send_request(spec(thread_id, "This will die"))
        .await
        .expect("request accepted");

    let (_, error) = wait_for(&live.sink, EVENT_ERROR, TIMEOUT).await;
    assert_eq!(error["threadId"], json!(thread_id));
    assert_eq!(
        error["code"],
        json!("connection_lost"),
        "the pending request is marked lost, never silently dropped"
    );

    // Section 9.4: the link-lost signal the TUI defined but never emitted.
    wait_for_connection_state(&live.sink, connection::DISCONNECTED, TIMEOUT).await;
    assert_eq!(
        live.bridge.connection_state().state,
        connection::DISCONNECTED
    );
    let _ = std::fs::remove_dir_all(&live.root);
}

#[tokio::test]
async fn live_auto_retry_recovers_the_session_after_an_unexpected_death() {
    let _serial = SERIAL.lock().await;
    // The child dies only for a prompt containing DIE, so the retried child is
    // healthy: the retry must therefore end in a usable session, not just in a
    // new process.
    let live = Live::launch_with_retry(
        "auto-retry",
        &[
            "--crash-on-prompt",
            "DIE",
            "--with-deltas",
            "--with-global-error",
        ],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
        2,
        Duration::from_millis(50),
    )
    .await;
    live.ready().await;

    let dying_thread = "11111111-1111-4222-8333-444444444444";
    live.bridge
        .send_request(spec(dying_thread, "DIE now"))
        .await
        .expect("request accepted");
    let lost = wait_for_error_code(&live.sink, "connection_lost", TIMEOUT).await;
    assert_eq!(lost["threadId"], json!(dying_thread));

    // Retry progress is a connection event whose string detail names the
    // attempt and the delay, and the budget bounds it at 2.
    wait_for_connection_state(&live.sink, connection::RECONNECTING, TIMEOUT).await;
    let progress = live
        .sink
        .payloads(EVENT_CONNECTION)
        .into_iter()
        .find(|p| p["state"] == json!(connection::RECONNECTING) && p["detail"].is_string())
        .expect("reconnecting payload with a detail");
    let detail = progress["detail"].as_str().expect("detail is a string");
    assert!(detail.contains("auto-retry 1/2"), "got {detail}");
    assert!(
        detail.contains("50 ms"),
        "the delay is reported too: {detail}"
    );

    // The retry lands on a FULL session: connected again, a fresh handshake
    // (new ready event, commands re-advertised), handshake info available.
    let ready_before = live.sink.payloads(EVENT_READY).len();
    let deadline = std::time::Instant::now() + TIMEOUT;
    loop {
        let connected = live.bridge.connection_state().state == connection::CONNECTED;
        let re_announced = live.sink.payloads(EVENT_READY).len() > ready_before;
        if connected && re_announced {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the auto-retry never restored the session; connection={:?} events={:?}",
            live.bridge.connection_state(),
            live.sink.payloads(EVENT_CONNECTION)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let ready = live
        .bridge
        .ready_info()
        .expect("handshake info after the auto-retry");
    assert!(
        ready.commands.iter().any(|c| c == "/help"),
        "the fresh handshake re-announced the commands, got {:?}",
        ready.commands
    );

    // Session pumps of the NEW connection must be subscribed: the session's
    // global error broadcast fired for request 1 (it dies before that frame)
    // and must fire again for request 2 on the fresh pipeline.
    assert!(
        live.sink.payloads(EVENT_BACKEND_ERROR).is_empty(),
        "the dying session never got as far as its global error frame"
    );

    let healthy_thread = "22222222-1111-4222-8333-444444444444";
    let request_id = live
        .bridge
        .send_request(spec(healthy_thread, "healthy prompt"))
        .await
        .expect("request accepted on the retried session");
    let running = wait_for_matching(
        &live.sink,
        EVENT_STATUS,
        |p| p["requestId"] == json!(request_id) && p["state"] == json!("running"),
        TIMEOUT,
    )
    .await;
    assert_eq!(running["threadId"], json!(healthy_thread));
    let delta = wait_for_matching(
        &live.sink,
        EVENT_DELTA,
        |p| p["requestId"] == json!(request_id),
        TIMEOUT,
    )
    .await;
    assert_eq!(delta["threadId"], json!(healthy_thread));
    let result = wait_for_matching(
        &live.sink,
        EVENT_RESULT,
        |p| p["requestId"] == json!(request_id),
        TIMEOUT,
    )
    .await;
    assert!(
        result["content"].as_str().is_some_and(|c| !c.is_empty()),
        "the retried session answered with content"
    );
    let backend_error = wait_for_matching(&live.sink, EVENT_BACKEND_ERROR, |_| true, TIMEOUT).await;
    assert!(
        backend_error.get("requestId").is_none(),
        "the global error stays request-less: {backend_error}"
    );

    live.teardown().await;
}

#[tokio::test]
async fn live_auto_retry_budget_is_bounded_and_exhaustion_is_reported() {
    let _serial = SERIAL.lock().await;
    // First start runs (and dies on its first request); every later start
    // exits before the handshake, so both attempts of the budget fail.
    let root = temp_dir("retry-exhaustion");
    let marker = root.join("start-marker");
    let live = Live::launch_in(
        root,
        &[
            "--crash-after-running".to_owned(),
            "--fail-start-once-marker".to_owned(),
            marker.display().to_string(),
        ],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
        2,
        Duration::from_millis(50),
    );
    live.ready().await;

    let thread_id = "33333333-1111-4222-8333-444444444444";
    live.bridge
        .send_request(spec(thread_id, "kill the child"))
        .await
        .expect("request accepted");
    let lost = wait_for_error_code(&live.sink, "connection_lost", TIMEOUT).await;
    assert_eq!(lost["threadId"], json!(thread_id));

    // Bounded: exactly the budget is spent, then the bridge settles on the
    // terminal `disconnected` naming the exhaustion.
    let deadline = std::time::Instant::now() + TIMEOUT;
    loop {
        let exhausted = live.sink.payloads(EVENT_CONNECTION).iter().any(|p| {
            p["state"] == json!(connection::DISCONNECTED)
                && p["detail"]
                    .as_str()
                    .is_some_and(|d| d.contains("auto-retry exhausted after 2"))
        });
        if exhausted {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "no exhaustion report; connection events: {:?}",
            live.sink.payloads(EVENT_CONNECTION)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let attempts: Vec<String> = live
        .sink
        .payloads(EVENT_CONNECTION)
        .into_iter()
        .filter(|p| p["state"] == json!(connection::RECONNECTING))
        .filter_map(|p| p["detail"].as_str().map(str::to_owned))
        .collect();
    assert_eq!(
        attempts.len(),
        2,
        "exactly the budget is spent: {attempts:?}"
    );
    assert!(
        attempts[0].contains("auto-retry 1/2"),
        "got {}",
        attempts[0]
    );
    assert!(
        attempts[1].contains("auto-retry 2/2"),
        "got {}",
        attempts[1]
    );
    assert_eq!(
        live.bridge.connection_state().state,
        connection::DISCONNECTED
    );
    assert!(
        live.bridge.ready_info().is_none(),
        "an exhausted bridge has no live handshake"
    );
    let refused = live
        .bridge
        .send_request(spec(thread_id, "too late"))
        .await
        .unwrap_err();
    assert!(refused.contains("backend not connected"), "got {refused}");
    let _ = std::fs::remove_dir_all(&live.root);
}

#[tokio::test]
async fn live_opt_in_deadline_errors_only_that_request_and_keeps_the_connection() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "deadline",
        &["--result-delay", "1"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let thread_id = "44444444-1111-4222-8333-444444444444";
    let started = std::time::Instant::now();
    let request_id = live
        .bridge
        .send_request_with_deadline(
            spec(thread_id, "slow one"),
            Some(Duration::from_millis(100)),
        )
        .await
        .expect("request accepted");
    let (_, error) = wait_for(&live.sink, EVENT_ERROR, TIMEOUT).await;
    assert!(
        started.elapsed() < Duration::from_millis(900),
        "the 100 ms deadline must fire before the 1 s answer, took {:?}",
        started.elapsed()
    );
    assert_eq!(error["requestId"], json!(request_id));
    assert_eq!(error["code"], json!("deadline_exceeded"));
    assert_eq!(error["threadId"], json!(thread_id));
    assert!(
        error["message"]
            .as_str()
            .is_some_and(|m| m.contains("100 ms")),
        "the message names the deadline: {error}"
    );
    assert_eq!(
        live.bridge.connection_state().state,
        connection::CONNECTED,
        "an expired deadline is not a transport failure"
    );

    // No deadline on the next request: the same slow backend keeps its full
    // second, so the deadline is per request and strictly opt-in.
    let started = std::time::Instant::now();
    let patient = live
        .bridge
        .send_request(spec(thread_id, "patient one"))
        .await
        .expect("request accepted");
    let result = wait_for_matching(
        &live.sink,
        EVENT_RESULT,
        |p| p["requestId"] == json!(patient),
        TIMEOUT,
    )
    .await;
    assert!(
        started.elapsed() >= Duration::from_millis(900),
        "no deadline must wait for the real answer, returned after {:?}",
        started.elapsed()
    );
    assert!(result["content"].as_str().is_some_and(|c| !c.is_empty()));

    // A zero deadline is a caller bug, refused before anything is sent.
    let refused = live
        .bridge
        .send_request_with_deadline(spec(thread_id, "now"), Some(Duration::ZERO))
        .await
        .unwrap_err();
    assert!(refused.contains("deadline"), "got {refused}");
    live.teardown().await;
}

#[tokio::test]
async fn live_event_mapping_covers_delta_agent_message_cwd_and_global_error() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "mapping",
        &[
            "--with-deltas",
            "--with-subagents",
            "--with-background-message",
            "--with-cwd-update",
            "--with-global-error",
        ],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let thread_id = "dddddddd-1111-4222-8333-444444444444";
    let request_id = live
        .bridge
        .send_request(spec(thread_id, "Map every frame"))
        .await
        .expect("request accepted");

    // agent_event: request-scoped subagent progress, thread-annotated.
    let (_, agent) = wait_for(&live.sink, EVENT_AGENT_EVENT, TIMEOUT).await;
    assert_eq!(agent["requestId"], json!(request_id));
    assert_eq!(agent["threadId"], json!(thread_id));
    assert!(matches!(
        agent["event"].as_str(),
        Some("started") | Some("finished")
    ));
    assert!(agent["active"].is_number() && agent["total"].is_number());

    // Global error (`request_id: null`): the section 9.4 banner surface.
    let (_, backend_error) = wait_for(&live.sink, EVENT_BACKEND_ERROR, TIMEOUT).await;
    assert_eq!(backend_error["code"], json!("backend_error"));
    assert_eq!(backend_error["message"], json!("overloaded"));
    assert!(
        backend_error.get("requestId").is_none(),
        "a global error is not attributed to a request: {backend_error}"
    );

    // result, then the out-of-band frames (message, cwd_update) that route by
    // wire thread id alone.
    let (_, result) = wait_for(&live.sink, EVENT_RESULT, TIMEOUT).await;
    assert_eq!(result["threadId"], json!(thread_id));

    let (_, message) = wait_for(&live.sink, EVENT_MESSAGE, TIMEOUT).await;
    assert_eq!(message["threadId"], json!(thread_id));
    assert!(message["content"].as_str().is_some_and(|c| !c.is_empty()));

    let (_, cwd) = wait_for(&live.sink, EVENT_CWD_UPDATE, TIMEOUT).await;
    assert_eq!(cwd["threadId"], json!(thread_id));
    assert_eq!(cwd["cwd"], json!("/home/dev/chibi"));

    // get_cwd asks for a re-emission on the same event contract: the command's
    // own return value proves acceptance, the event proves the round trip.
    let before = live.sink.payloads(EVENT_CWD_UPDATE).len();
    live.bridge
        .get_cwd(thread_id)
        .await
        .expect("get_cwd accepted");
    let deadline = std::time::Instant::now() + TIMEOUT;
    while live.sink.payloads(EVENT_CWD_UPDATE).len() <= before {
        assert!(
            std::time::Instant::now() < deadline,
            "no cwd_update answer to the explicit get_cwd"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let answered = live.sink.payloads(EVENT_CWD_UPDATE).pop().expect("payload");
    assert_eq!(answered["threadId"], json!(thread_id));
    assert_eq!(answered["cwd"], json!("/home/dev/chibi"));

    live.teardown().await;
}

#[tokio::test]
async fn live_stall_detector_warns_after_the_configured_silence() {
    let _serial = SERIAL.lock().await;
    // A 20 s result delay plus emitted deltas: silence starts after the last
    // delta, well before the terminal frame.
    let live = Live::launch(
        "stall",
        &["--with-deltas", "--result-delay", "20"],
        Duration::from_millis(400),
    )
    .await;
    live.ready().await;

    live.bridge
        .send_request(spec(
            "eeeeeeee-1111-4222-8333-444444444444",
            "Freeze please",
        ))
        .await
        .expect("request accepted");

    wait_for_connection_state(&live.sink, connection::STALLED, TIMEOUT).await;
    let advisory = live
        .sink
        .payloads(EVENT_CONNECTION)
        .into_iter()
        .find(|p| p["state"] == json!(connection::STALLED))
        .expect("stalled payload");
    assert!(
        advisory["detail"].is_string(),
        "`detail` stays a string for every connection state: {advisory}"
    );
    assert_eq!(
        advisory["threadId"],
        json!("eeeeeeee-1111-4222-8333-444444444444")
    );
    assert!(advisory["requestId"].is_string());
    assert!(
        advisory["idleSeconds"].as_f64().is_some_and(|s| s > 0.0),
        "the advisory carries how long the request has been silent"
    );
    assert_eq!(
        live.bridge.connection_state().state,
        connection::CONNECTED,
        "the advisory warns, it never flips the connection state"
    );
    let _ = std::fs::remove_dir_all(&live.root);
}
