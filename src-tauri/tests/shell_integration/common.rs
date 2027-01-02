//! Shared fixtures and event helpers for the shell integration tests: the
//! process-global `CHIBI_FAKE_BACKEND` seam, its `SERIAL` guard, the live and
//! mock bridge fixtures and the recording-sink pollers every test group uses.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chibi_desktop_lib::bridge::{
    self, Bridge, BridgeConfig, BridgeMode, EVENT_CONNECTION, EVENT_ERROR, EVENT_READY,
    RecordingSink, connection,
};
use chibi_desktop_lib::commands::AppState;
use chibi_desktop_lib::install::InstallManager;
use serde_json::{Value, json};

/// Generous ceiling for one protocol step (a python child spawn plus a
/// handshake on a loaded machine).
pub(crate) const TIMEOUT: Duration = Duration::from_secs(20);

/// Serializes the tests of this binary (see the module docs).
pub(crate) static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Point `CHIBI_FAKE_BACKEND` at the vendored script, exactly once.
///
/// Tests run with CWD = the crate dir, and the pipeline resolves the seam from
/// the environment only, so the absolute path is resolved from
/// `CARGO_MANIFEST_DIR`.
pub(crate) fn fake_backend_env() -> String {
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
pub(crate) struct Live {
    pub(crate) bridge: Bridge,
    pub(crate) sink: RecordingSink,
    pub(crate) root: PathBuf,
}

impl Live {
    /// Launch a live bridge with extra fake-backend flags and a stall
    /// threshold, at the production auto-retry defaults (section 9.3).
    pub(crate) async fn launch(tag: &str, extra_args: &[&str], stall: Duration) -> Self {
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
    pub(crate) async fn launch_with_retry(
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
    pub(crate) fn launch_in(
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
    pub(crate) async fn ready(&self) {
        let (_, payload) = wait_for(&self.sink, EVENT_READY, TIMEOUT).await;
        assert_eq!(payload["protocolVersion"], json!(1));
        assert!(payload["commands"].is_array(), "advertised slash commands");
        assert_eq!(
            self.bridge.connection_state().state,
            connection::CONNECTED,
            "a completed handshake means connected"
        );
    }

    pub(crate) async fn teardown(&self) {
        let _ = self.bridge.shutdown_backend().await;
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

pub(crate) fn temp_dir(tag: &str) -> PathBuf {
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
pub(crate) async fn wait_for(
    sink: &RecordingSink,
    name: &str,
    timeout: Duration,
) -> (String, Value) {
    let (event, payload) = wait_for_optional(sink, name, |_| true, timeout).await;
    (event, payload)
}

pub(crate) async fn wait_for_matching(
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
pub(crate) async fn wait_for_optional(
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
pub(crate) async fn wait_for_error_code(
    sink: &RecordingSink,
    code: &str,
    timeout: Duration,
) -> Value {
    wait_for_matching(sink, EVENT_ERROR, |p| p["code"] == json!(code), timeout).await
}

/// Poll until a `backend://connection` event with the given state shows up.
pub(crate) async fn wait_for_connection_state(
    sink: &RecordingSink,
    state: &str,
    timeout: Duration,
) {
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
pub(crate) fn state_around(bridge: &Bridge, root: &Path) -> AppState {
    let sink = RecordingSink::new();
    AppState::new(
        Arc::new(bridge.clone()),
        root.to_path_buf(),
        root.join("settings"),
        InstallManager::new(Arc::new(sink)),
    )
}

pub(crate) fn spec(thread_id: &str, prompt: &str) -> bridge::SendRequestSpec {
    serde_json::from_value(json!({ "prompt": prompt, "threadId": thread_id }))
        .expect("spec deserializes")
}

/// App state over a mock bridge (no child process) with temp stores.
pub(crate) async fn test_state(tag: &str) -> (Arc<AppState>, PathBuf) {
    let root = temp_dir(tag);
    let sink = RecordingSink::new();
    let bridge = Bridge::launch(
        BridgeConfig::new(BridgeMode::Mock, root.clone()),
        Arc::new(sink.clone()),
    );
    let state = AppState::new(
        Arc::new(bridge),
        root.clone(),
        root.join("settings"),
        InstallManager::new(Arc::new(sink)),
    );
    (Arc::new(state), root)
}
