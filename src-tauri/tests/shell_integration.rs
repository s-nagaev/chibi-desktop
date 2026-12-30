//! Integration tests for the Tauri shell (task 4) against the vendored
//! deterministic fake backend (`tests/fake_backend.py` at the workspace root).
//!
//! What is exercised where:
//!
//! * [`crate::bridge`] over a REAL child process: spawn + handshake, the full
//!   request lifecycle (status → deltas → result), cancel, graceful shutdown,
//!   reconnect, unexpected backend death, the stall advisory, and the payload
//!   mapping of every declared `backend://*` event;
//! * the mock bridge (`--mock` development mode);
//! * the command-layer logic (`AppState`): thread store round trip, app
//!   settings, backend dotenv settings (generate, save, validation, disk
//!   conflict) and the installer probe.
//!
//! Tests are serialized through one async mutex: they all point the
//! process-global `CHIBI_FAKE_BACKEND` seam at the same script, and serializing
//! keeps that single environment write away from every concurrent spawn.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chibi_desktop_lib::bridge::{
    self, Bridge, BridgeConfig, BridgeMode, EVENT_AGENT_EVENT, EVENT_ATTACHMENT,
    EVENT_BACKEND_ERROR, EVENT_CONNECTION, EVENT_CWD_UPDATE, EVENT_DELTA, EVENT_ERROR,
    EVENT_MESSAGE, EVENT_MODELS, EVENT_READY, EVENT_RESULT, EVENT_STATUS, RecordingSink,
    connection,
};
use chibi_desktop_lib::commands::{AppState, CmdError, SettingsEdit, SettingsSaveRequest, codes};
use chibi_desktop_lib::install::InstallManager;
use chibi_desktop_lib::thread_store::{ROLE_USER, StoredMessage, StoredThread};
use serde_json::{Value, json};

/// Generous ceiling for one protocol step (a python child spawn plus a
/// handshake on a loaded machine).
const TIMEOUT: Duration = Duration::from_secs(20);

/// Serializes the tests of this binary (see the module docs).
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Point `CHIBI_FAKE_BACKEND` at the vendored script, exactly once.
///
/// Tests run with CWD = the crate dir, and the pipeline resolves the seam from
/// the environment only, so the absolute path is resolved from
/// `CARGO_MANIFEST_DIR`.
fn fake_backend_env() -> String {
    static ONCE: std::sync::Once = std::sync::Once::new();
    static PATH: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    ONCE.call_once(|| {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fake_backend.py");
        let script = script
            .canonicalize()
            .expect("the vendored fake backend must exist");
        // SAFETY: process-global env mutation, done exactly once before any
        // test connects; the `SERIAL` guard keeps every spawn out of the way of
        // this single write.
        unsafe { std::env::set_var("CHIBI_FAKE_BACKEND", &script) };
        let _ = PATH.set(script.display().to_string());
    });
    PATH.get().expect("fake backend path").clone()
}

/// A live-mode fixture: temp workspace root, recording sink, launched bridge.
struct Live {
    bridge: Bridge,
    sink: RecordingSink,
    root: PathBuf,
}

impl Live {
    /// Launch a live bridge with extra fake-backend flags and a stall
    /// threshold, at the production auto-retry defaults (section 9.3).
    async fn launch(tag: &str, extra_args: &[&str], stall: Duration) -> Self {
        Self::launch_with_retry(
            tag,
            extra_args,
            stall,
            BridgeConfig::DEFAULT_MAX_AUTO_RETRIES,
            BridgeConfig::DEFAULT_RETRY_BACKOFF,
        )
        .await
    }

    /// [`Live::launch`] with an explicit auto-retry budget and backoff base
    /// (section 9.3). `0` attempts disables auto-retry, which is what a test
    /// about the link-loss surface itself wants; small budgets and delays keep
    /// the retry tests fast.
    async fn launch_with_retry(
        tag: &str,
        extra_args: &[&str],
        stall: Duration,
        max_auto_retries: u32,
        retry_backoff: Duration,
    ) -> Self {
        let root = temp_dir(tag);
        let extra_args: Vec<String> = extra_args.iter().map(|a| (*a).to_owned()).collect();
        Self::launch_in(root, &extra_args, stall, max_auto_retries, retry_backoff)
    }

    /// [`Live::launch_with_retry`] inside an existing root: a test that has to
    /// name files in the root (a fake-backend marker path) creates it first.
    fn launch_in(
        root: PathBuf,
        extra_args: &[String],
        stall: Duration,
        max_auto_retries: u32,
        retry_backoff: Duration,
    ) -> Self {
        fake_backend_env();
        let sink = RecordingSink::new();
        let config = BridgeConfig::new(BridgeMode::Live, root.clone())
            .with_stall_timeout(stall)
            .with_extra_args(extra_args.to_vec())
            .with_auto_retry(max_auto_retries, retry_backoff);
        let bridge = Bridge::launch(config, Arc::new(sink.clone()));
        Self { bridge, sink, root }
    }

    /// Wait for the handshake event and assert the connection is up.
    async fn ready(&self) {
        let (_, payload) = wait_for(&self.sink, EVENT_READY, TIMEOUT).await;
        assert_eq!(payload["protocolVersion"], json!(1));
        assert!(payload["commands"].is_array(), "advertised slash commands");
        assert_eq!(
            self.bridge.connection_state().state,
            connection::CONNECTED,
            "a completed handshake means connected"
        );
    }

    async fn teardown(&self) {
        let _ = self.bridge.shutdown_backend().await;
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "chibi-desktop-shell-it-{tag}-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Poll the recording sink until the FIRST event named `name` (or, when a
/// predicate is given, the first one it accepts) shows up, and return its
/// payload. Panics with the recorded event names on timeout.
async fn wait_for(sink: &RecordingSink, name: &str, timeout: Duration) -> (String, Value) {
    let (event, payload) = wait_for_optional(sink, name, |_| true, timeout).await;
    (event, payload)
}

async fn wait_for_matching(
    sink: &RecordingSink,
    name: &str,
    predicate: impl Fn(&Value) -> bool,
    timeout: Duration,
) -> Value {
    wait_for_optional(sink, name, predicate, timeout).await.1
}

/// [`wait_for`] with a payload filter: tests that issue more than one request
/// must select the event of the request they are waiting for, never the first
/// one that happens to be recorded.
async fn wait_for_optional(
    sink: &RecordingSink,
    name: &str,
    predicate: impl Fn(&Value) -> bool,
    timeout: Duration,
) -> (String, Value) {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Some(hit) = sink
            .events()
            .into_iter()
            .find(|(event, payload)| event == name && predicate(payload))
        {
            return hit;
        }
        if std::time::Instant::now() >= deadline {
            let seen: Vec<String> = sink.events().into_iter().map(|(e, _)| e).collect();
            panic!("timed out waiting for {name}; recorded events: {seen:?}");
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Poll until a `backend://error` with the given `code` shows up (a test with
/// several requests cannot use the first-error-wins helper).
async fn wait_for_error_code(sink: &RecordingSink, code: &str, timeout: Duration) -> Value {
    wait_for_matching(sink, EVENT_ERROR, |p| p["code"] == json!(code), timeout).await
}

/// Poll until a `backend://connection` event with the given state shows up.
async fn wait_for_connection_state(sink: &RecordingSink, state: &str, timeout: Duration) {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let hit = sink
            .payloads(EVENT_CONNECTION)
            .into_iter()
            .any(|p| p["state"] == json!(state));
        if hit {
            return;
        }
        if std::time::Instant::now() >= deadline {
            let seen: Vec<Value> = sink.payloads(EVENT_CONNECTION);
            panic!("timed out waiting for connection state {state}; saw {seen:?}");
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// An app state around an existing bridge (temp stores): lets a test drive the
/// command layer's classification against a live connection.
fn state_around(bridge: &Bridge, root: &Path) -> AppState {
    let sink = RecordingSink::new();
    AppState::new(
        bridge.clone(),
        root.to_path_buf(),
        root.join("settings"),
        InstallManager::new(Arc::new(sink)),
    )
}

fn spec(thread_id: &str, prompt: &str) -> bridge::SendRequestSpec {
    serde_json::from_value(json!({ "prompt": prompt, "threadId": thread_id }))
        .expect("spec deserializes")
}

// ---------------------------------------------------------------------------
// Live bridge: spawn, lifecycle, cancel, shutdown, reconnect, link loss
// ---------------------------------------------------------------------------

#[tokio::test]
async fn live_spawn_handshake_emits_ready_with_advertised_commands() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch("ready", &[], BridgeConfig::DEFAULT_STALL_TIMEOUT).await;
    live.ready().await;

    let ready = live.bridge.ready_info().expect("ready info cached");
    assert_eq!(ready.protocol_version, 1);
    assert_eq!(ready.server_version.as_deref(), Some("1.0.0"));
    assert!(
        ready.commands.iter().any(|c| c == "/help"),
        "detection-based gating needs the advertised list, got {:?}",
        ready.commands
    );
    assert!(!live.bridge.is_mock(), "live mode");
    // The spawn's diagnostics went through the client-side diag sink
    // (`[client]` prefix, `CHIBI_DESKTOP_LOG` mirror), so the transport log the
    // settings screen shows has the process it belongs to.
    assert!(
        chibi_client::diag::snapshot()
            .iter()
            .any(|entry| entry.text.contains("spawn `")),
        "the bridge's spawn is recorded in the diagnostics ring"
    );
    live.teardown().await;
}

#[tokio::test]
async fn live_request_streams_status_deltas_and_result_with_thread_annotation() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "lifecycle",
        &["--with-deltas", "--with-usage"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let thread_id = "6f1b0c2e-6a1e-4a9d-9d0a-2f0b1c2d3e4f";
    let request_id = live
        .bridge
        .send_request(spec(thread_id, "Summarize the repository."))
        .await
        .expect("request accepted");
    assert!(
        uuid::Uuid::parse_str(&request_id).is_ok(),
        "the bridge mints a wire UUID, got {request_id}"
    );

    // Status: queued then running, both annotated with the frontend thread id.
    let (_, queued) = wait_for(&live.sink, EVENT_STATUS, TIMEOUT).await;
    assert_eq!(queued["requestId"], json!(request_id));
    assert_eq!(queued["threadId"], json!(thread_id));
    assert_eq!(queued["state"], json!("queued"));
    let deadline = std::time::Instant::now() + TIMEOUT;
    loop {
        if live
            .sink
            .payloads(EVENT_STATUS)
            .iter()
            .any(|p| p["state"] == json!("running"))
        {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "no running status");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Deltas: non-terminal chunks, normalized to the thread UUID.
    let (_, delta) = wait_for(&live.sink, EVENT_DELTA, TIMEOUT).await;
    assert_eq!(delta["threadId"], json!(thread_id));
    assert_eq!(delta["requestId"], json!(request_id));
    assert!(
        delta["text"].as_str().is_some_and(|t| !t.is_empty()),
        "delta carries the incremental chunk"
    );

    // Result: terminal, authoritative content plus usage.
    let (_, result) = wait_for(&live.sink, EVENT_RESULT, TIMEOUT).await;
    assert_eq!(result["requestId"], json!(request_id));
    assert_eq!(result["threadId"], json!(thread_id));
    assert!(result["content"].as_str().is_some_and(|c| !c.is_empty()));
    assert!(
        result["usage"]["inputTokens"].is_number(),
        "usage is camelCased, got {result}"
    );
    assert!(
        result.get("thoughts").is_none(),
        "absent optional fields are omitted, never null"
    );

    live.teardown().await;
}

#[tokio::test]
async fn live_attachment_only_prompt_reaches_the_backend_and_answers() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch("attach-only", &[], BridgeConfig::DEFAULT_STALL_TIMEOUT).await;
    live.ready().await;

    let thread_id = "7b2a1c3e-9d4f-4a8b-b1c2-3d4e5f607182";
    // The backend contract (8aa13ed): an attachment-only turn (empty prompt,
    // non-empty attachments list) is a valid request. The fake backend
    // ignores the attachment paths (no validation there), so a green result
    // proves the bridge let the turn through instead of failing it
    // client-side with `prompt must not be empty`.
    let attach_spec: bridge::SendRequestSpec = serde_json::from_value(json!({
        "prompt": "",
        "threadId": thread_id,
        "attachments": [
            {
                "path": "/tmp/fake-backend-does-not-care/photo-abc.png",
                "filename": "photo.png",
                "mimeType": "image/png",
                "size": 1024
            }
        ]
    }))
    .expect("attachment-only spec deserializes");
    let request_id = live
        .bridge
        .send_request(attach_spec)
        .await
        .expect("the attachment-only turn is accepted");
    assert!(uuid::Uuid::parse_str(&request_id).is_ok());

    let (_, result) = wait_for(&live.sink, EVENT_RESULT, TIMEOUT).await;
    assert_eq!(result["requestId"], json!(request_id));
    assert!(
        result["content"].as_str().is_some_and(|c| !c.is_empty()),
        "the backend answered the attachment-only turn"
    );

    // A bare empty prompt (no attachments) is still rejected client-side.
    let error = live
        .bridge
        .send_request(spec(thread_id, "   "))
        .await
        .unwrap_err();
    assert!(
        error.contains("prompt must not be empty"),
        "the guard error surfaces, got {error}"
    );

    live.teardown().await;
}

#[tokio::test]
async fn live_cancel_resolves_the_request_with_a_cancelled_error() {
    let _serial = SERIAL.lock().await;
    // A long result delay keeps the turn in flight while we cancel it.
    let live = Live::launch(
        "cancel",
        &["--result-delay", "30"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let thread_id = "aaaaaaaa-1111-4222-8333-444444444444";
    let request_id = live
        .bridge
        .send_request(spec(thread_id, "Long running prompt"))
        .await
        .expect("request accepted");

    live.bridge
        .cancel_request(&request_id)
        .await
        .expect("cancel of an in-flight request is acknowledged");

    let (_, error) = wait_for(&live.sink, EVENT_ERROR, TIMEOUT).await;
    assert_eq!(error["requestId"], json!(request_id));
    assert_eq!(error["threadId"], json!(thread_id));
    assert_eq!(error["code"], json!("cancelled"), "clean Cancelled state");

    // Unknown ids fail fast client-side.
    let unknown = live.bridge.cancel_request(&request_id).await.unwrap_err();
    assert!(unknown.contains("unknown request id"), "got {unknown}");
    live.teardown().await;
}

#[tokio::test]
async fn live_shutdown_disconnects_and_reconnect_restores_the_session() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "shutdown-reconnect",
        &[],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    live.bridge
        .shutdown_backend()
        .await
        .expect("graceful shutdown");
    assert_eq!(
        live.bridge.connection_state().state,
        connection::DISCONNECTED
    );
    wait_for_connection_state(&live.sink, connection::DISCONNECTED, TIMEOUT).await;
    assert!(
        live.bridge.ready_info().is_none(),
        "a dead connection has no handshake info"
    );

    // No connection: sending is refused instead of silently queued.
    let refused = live
        .bridge
        .send_request(spec("bbbbbbbb-1111-4222-8333-444444444444", "hi"))
        .await
        .unwrap_err();
    assert!(refused.contains("backend not connected"), "got {refused}");
    // The command layer classifies that failure, so the UI can offer reconnect
    // instead of printing a transport message.
    let state = state_around(&live.bridge, &live.root);
    assert_eq!(
        CmdError::from_bridge(&state, refused).code,
        codes::NOT_CONNECTED
    );

    // App-level fresh connect (section 9.3): a new handshake, a new ready event.
    let before = live.sink.payloads(EVENT_READY).len();
    live.bridge.reconnect().await.expect("reconnect succeeds");
    assert_eq!(live.bridge.connection_state().state, connection::CONNECTED);
    assert!(
        live.sink.payloads(EVENT_READY).len() > before,
        "the fresh connection re-announces its commands"
    );
    let ready = live
        .bridge
        .ready_info()
        .expect("handshake info after reconnect");
    assert!(!ready.commands.is_empty());

    // And the restored session serves requests again.
    live.bridge
        .send_request(spec("bbbbbbbb-1111-4222-8333-444444444444", "hello again"))
        .await
        .expect("request accepted after reconnect");
    wait_for(&live.sink, EVENT_RESULT, TIMEOUT).await;
    live.teardown().await;
}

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

// ---------------------------------------------------------------------------
// Command layer: thread store, app settings, backend settings, installer probe
// ---------------------------------------------------------------------------

/// App state over a mock bridge (no child process) with temp stores.
async fn test_state(tag: &str) -> (Arc<AppState>, PathBuf) {
    let root = temp_dir(tag);
    let sink = RecordingSink::new();
    let bridge = Bridge::launch(
        BridgeConfig::new(BridgeMode::Mock, root.clone()),
        Arc::new(sink.clone()),
    );
    let state = AppState::new(
        bridge,
        root.clone(),
        root.join("settings"),
        InstallManager::new(Arc::new(sink)),
    );
    (Arc::new(state), root)
}

#[tokio::test]
async fn thread_commands_round_trip_and_write_atomically() {
    let _serial = SERIAL.lock().await;
    let (state, root) = test_state("threads").await;
    let thread = StoredThread {
        id: "12345678-1234-4234-8234-123456789012".to_owned(),
        title: "Persisted chat".to_owned(),
        created_at: 100,
        updated_at: 200,
        messages: vec![StoredMessage {
            id: "m1".to_owned(),
            role: ROLE_USER.to_owned(),
            content: "hello".to_owned(),
            created_at: 101,
            ..StoredMessage::default()
        }],
        ..StoredThread::default()
    };

    let meta = state.thread_save(&thread).expect("thread saved");
    assert_eq!(meta.message_count, 1);

    let snapshot = root.join("threads").join(format!("{}.json", thread.id));
    assert!(
        snapshot.is_file(),
        "one JSON snapshot per thread id, at {}",
        snapshot.display()
    );
    let residue: Vec<String> = std::fs::read_dir(root.join("threads"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".tmp"))
        .collect();
    assert!(residue.is_empty(), "atomic write leaves no temp file");

    assert_eq!(state.thread_list().unwrap().len(), 1);
    let loaded = state.thread_load(&thread.id).expect("thread loaded");
    assert_eq!(loaded, thread, "the whole snapshot round trips");
    assert!(state.thread_delete(&thread.id).unwrap());
    assert!(!state.thread_delete(&thread.id).unwrap());
    assert!(state.thread_list().unwrap().is_empty());

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn app_settings_commands_persist_theme_and_window() {
    let _serial = SERIAL.lock().await;
    let (state, root) = test_state("app-settings").await;
    let mut prefs = state.app_settings();
    assert_eq!(prefs.theme, "claude", "shipped default theme");

    prefs.theme = "tokyo-night".to_owned();
    prefs.font_size = 16;
    prefs.window.width = 1600;
    let stored = state.save_app_settings(&prefs).expect("settings saved");
    assert_eq!(stored.theme, "tokyo-night");

    let reread = state.app_settings();
    assert_eq!(reread.theme, "tokyo-night");
    assert_eq!(reread.font_size, 16);
    assert_eq!(reread.window.width, 1600);
    assert!(
        root.join("app-settings.json").exists(),
        "app prefs live in the desktop data root, never in the backend dotenv file"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn backend_settings_commands_generate_save_validate_and_guard() {
    let _serial = SERIAL.lock().await;
    let (state, root) = test_state("backend-settings").await;
    let settings_file = root.join("settings");

    // First run: the file is generated with the desktop defaults (section 6.3).
    let snapshot = state.settings_read().await.expect("settings read");
    assert!(!snapshot.existed, "the file did not exist before");
    assert_eq!(snapshot.applied_defaults.len(), 3);
    assert_eq!(settings_file.display().to_string(), snapshot.path);
    let text = std::fs::read_to_string(&settings_file).unwrap();
    assert!(text.contains("FILESYSTEM_ACCESS=true"), "forced default");
    assert!(text.contains("ENABLE_MCP_SSE=true"));
    assert!(text.contains("ENABLE_MCP_REST=true"));
    assert!(text.contains("MAX_CONVERSATION_AGE_MINUTES=99999"));
    assert!(
        snapshot
            .values
            .iter()
            .any(|(k, _)| k == "FILESYSTEM_ACCESS"),
        "every file key is reported with its state"
    );

    // A save applies the edit through the lossless engine.
    let edit = SettingsSaveRequest {
        edits: vec![SettingsEdit {
            key: "FILESYSTEM_ACCESS".to_owned(),
            value: Some("false".to_owned()),
        }],
        force: false,
    };
    let after = state.settings_save(&edit).await.expect("settings saved");
    let values: HashMap<&str, &str> = after
        .values
        .iter()
        .filter_map(|(k, v)| v.value.as_deref().map(|value| (k.as_str(), value)))
        .collect();
    assert_eq!(values["FILESYSTEM_ACCESS"], "false");
    assert_eq!(
        values["MAX_CONVERSATION_AGE_MINUTES"], "99999",
        "the pinned key is rewritten in place, never exposed as a row"
    );

    // A registry-validated value is refused with a machine-readable code.
    let invalid = state
        .settings_save(&SettingsSaveRequest {
            edits: vec![SettingsEdit {
                key: "FILESYSTEM_ACCESS".to_owned(),
                value: Some("maybe".to_owned()),
            }],
            force: false,
        })
        .await
        .expect_err("invalid value is rejected");
    assert_eq!(invalid.code, codes::INVALID_VALUE);
    assert!(
        std::fs::read_to_string(&settings_file)
            .unwrap()
            .contains("FILESYSTEM_ACCESS=false"),
        "a rejected save changes nothing on disk"
    );

    // An external edit during the session is detected, and refuses the write
    // until the user decides (section 5.5/6.4).
    let before = std::fs::read_to_string(&settings_file).unwrap();
    std::fs::write(&settings_file, format!("{before}# edited by hand\n")).unwrap();
    let report = state
        .settings_check_conflict()
        .await
        .expect("conflict check");
    assert!(report.changed, "mtime+len guard sees the external edit");
    assert!(report.meta.is_some());

    let refused = state
        .settings_save(&edit)
        .await
        .expect_err("guard refuses the stale write");
    assert_eq!(refused.code, codes::CHANGED_ON_DISK);
    assert!(
        std::fs::read_to_string(&settings_file)
            .unwrap()
            .contains("# edited by hand"),
        "the refused save left the external edit intact"
    );

    // "Keep my changes" writes anyway, and the external edit survives the
    // lossless round trip.
    let forced = state
        .settings_save(&SettingsSaveRequest {
            force: true,
            ..edit.clone()
        })
        .await
        .expect("forced save");
    assert!(forced.meta.is_some());
    assert!(
        std::fs::read_to_string(&settings_file)
            .unwrap()
            .contains("# edited by hand"),
        "unknown lines are preserved verbatim"
    );

    // "Reload from disk" re-reads and refreshes the guard.
    let reloaded = state.settings_reload().await.expect("reload");
    assert!(reloaded.existed);
    assert!(
        reloaded
            .values
            .iter()
            .any(|(k, _)| k == "FILESYSTEM_ACCESS")
    );
    assert!(
        !state.settings_check_conflict().await.unwrap().changed,
        "a fresh read adopts the on-disk fingerprint"
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn install_probe_returns_the_full_ladder_and_streams_the_probe_phase() {
    let _serial = SERIAL.lock().await;
    let (_state, root) = test_state("install-probe").await;
    let sink = RecordingSink::new();
    let mut manager = InstallManager::new(Arc::new(sink.clone()));
    let plan = manager.probe().await;

    assert_eq!(
        plan.rungs.len(),
        4,
        "the wizard always sees the whole ladder, applicability marked per rung"
    );
    let ids: Vec<&str> = plan.rungs.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, ["pipx", "venv", "pipUser", "breakSystemPackages"]);
    if let Some(recommended) = &plan.recommended {
        assert!(
            plan.rungs
                .iter()
                .any(|r| &r.id == recommended && r.applicable),
            "the recommended rung must be an applicable one"
        );
    }

    let progress = sink.payloads(chibi_desktop_lib::install::EVENT_INSTALL_PROGRESS);
    assert_eq!(progress.len(), 1, "one probe event");
    assert_eq!(progress[0]["phase"], json!("probe"));
    assert_eq!(progress[0]["plan"]["rungs"].as_array().unwrap().len(), 4);

    let _ = std::fs::remove_dir_all(&root);
}

// ---------------------------------------------------------------------------
// Media: attachment live push, background shape, history command, gate
// ---------------------------------------------------------------------------

/// The live `attachment` frame reaches the webview as a thread-annotated
/// camelCase `backend://attachment` event, correlated to the running request
/// exactly like a tool_event (drained before the terminal result frame).
#[tokio::test]
async fn live_attachment_frame_maps_to_the_attachment_event() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "attachment",
        &["--with-attachments"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let ready = live.bridge.ready_info().expect("ready info cached");
    assert!(
        ready.media,
        "the backend advertises capabilities.media, which the UI gates on"
    );
    let ready_event = live
        .sink
        .payloads(EVENT_READY)
        .pop()
        .expect("ready event recorded");
    assert_eq!(ready_event["media"], json!(true));

    let thread_id = "eeeeeeee-1111-4222-8333-444444444444";
    let request_id = live
        .bridge
        .send_request(spec(thread_id, "Make me media"))
        .await
        .expect("request accepted");

    let (_, attachment) = wait_for(&live.sink, EVENT_ATTACHMENT, TIMEOUT).await;
    assert_eq!(attachment["requestId"], json!(request_id));
    assert_eq!(attachment["threadId"], json!(thread_id));
    assert_eq!(attachment["kind"], json!("image"));
    assert_eq!(attachment["mimeType"], json!("image/png"));
    assert_eq!(attachment["filename"], json!("cover.png"));
    assert_eq!(attachment["source"], json!("file"));
    assert!(
        attachment["payload"]
            .as_str()
            .is_some_and(|p| !p.is_empty())
    );
    assert!(
        attachment.get("caption").is_none() && attachment.get("messageId").is_none(),
        "null optionals stay off the payload: {attachment}"
    );

    live.teardown().await;
}

/// The scheduled/background shape (`request_id: null`) arrives after the
/// result, correlated by thread id alone; the command surface recovers the
/// persisted history through `get_attachments`.
#[tokio::test]
async fn live_background_attachment_and_history_recovery_work() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "attachment-history",
        &["--with-attachments", "--with-background-attachment"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let thread_id = "ffffffff-1111-4222-8333-444444444444";
    live.bridge
        .send_request(spec(thread_id, "Scheduled media"))
        .await
        .expect("request accepted");

    // The terminal result first, then the background attachment frame
    // (request_id null, routed by the wire thread id).
    let (_, result) = wait_for(&live.sink, EVENT_RESULT, TIMEOUT).await;
    assert_eq!(result["threadId"], json!(thread_id));
    let background = wait_for_matching(
        &live.sink,
        EVENT_ATTACHMENT,
        |p| p.get("requestId").is_none(),
        TIMEOUT,
    )
    .await;
    assert_eq!(background["threadId"], json!(thread_id));
    assert_eq!(background["kind"], json!("audio"));
    assert_eq!(background["caption"], json!("Made for you"));

    // History recovery: the `get_attachments` command answers the flat
    // persisted history with camelCase entries, `threadId` annotated.
    let history = live
        .bridge
        .get_attachments(thread_id)
        .await
        .expect("history returned");
    assert_eq!(history.len(), 2, "one entry per persisted attachment");
    assert_eq!(history[0].thread_id.as_deref(), Some(thread_id));
    assert_eq!(history[0].message_id, Some(1));
    assert_eq!(history[0].role.as_deref(), Some("assistant"));
    assert_eq!(history[0].kind, "image");
    assert_eq!(history[1].message_id, Some(2));
    assert_eq!(history[1].role.as_deref(), Some("user"));
    assert_eq!(history[1].kind, "file");
    assert_eq!(history[1].caption.as_deref(), Some("the report"));

    live.teardown().await;
}

/// The capability gate: a session whose ready frame never advertised
/// `capabilities.media` refuses `get_attachments` locally (no frame on the
/// wire, no global error) and reports `media: false` on the ready surface.
#[tokio::test]
async fn live_get_attachments_is_refused_when_the_media_capability_is_missing() {
    let _serial = SERIAL.lock().await;
    let live = Live::launch(
        "media-gate",
        &["--without-media-capability"],
        BridgeConfig::DEFAULT_STALL_TIMEOUT,
    )
    .await;
    live.ready().await;

    let ready = live.bridge.ready_info().expect("ready info cached");
    assert!(!ready.media, "the backend advertised no media capability");
    let ready_event = live
        .sink
        .payloads(EVENT_READY)
        .pop()
        .expect("ready event recorded");
    assert_eq!(ready_event["media"], json!(false));

    let err = live
        .bridge
        .get_attachments("aaaaaaaa-1111-4222-8333-444444444444")
        .await
        .expect_err("an unadvertised capability must be refused, not sent");
    assert!(err.contains("media capability"), "got {err}");

    assert!(
        live.sink.payloads(EVENT_ATTACHMENT).is_empty(),
        "no attachment event without a request"
    );
    assert!(
        live.sink.payloads(EVENT_BACKEND_ERROR).is_empty(),
        "no get_attachments frame may reach a backend that does not support it"
    );
    assert_eq!(
        live.bridge.connection_state().state,
        connection::CONNECTED,
        "the refusal is local: the connection stays up"
    );

    live.teardown().await;
}
