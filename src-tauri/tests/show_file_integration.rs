//! Integration tests for the desktop `show_file` receive path: a scripted
//! `show_file` frame from the vendored deterministic fake backend
//! (`tests/fake_backend.py` at the workspace root) reaches the bridge's event
//! channel as `backend://show_file`, and the fake backend emits the frame only
//! for a client that opted in with `capabilities.file_viewer`.
//!
//! The bridge always declares `file_viewer` (the desktop's handshake is fixed),
//! so the capability-negative case is proven against the script itself, the
//! way `fake_backend_models.rs` drives the backend's rejection paths: raw
//! JSONL in, raw JSONL out.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chibi_desktop_lib::bridge::{
    self, Bridge, BridgeConfig, BridgeMode, EVENT_READY, EVENT_RESULT, EVENT_SHOW_FILE,
    RecordingSink, connection,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

/// Generous ceiling for one protocol step (a python child spawn plus a
/// handshake on a loaded machine).
const TIMEOUT: Duration = Duration::from_secs(20);

/// Serializes the bridge tests of this binary: they all point the
/// process-global `CHIBI_FAKE_BACKEND` seam at the same script.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Point `CHIBI_FAKE_BACKEND` at the vendored script, exactly once.
fn fake_backend_env() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fake_backend.py");
        let script = script
            .canonicalize()
            .expect("the vendored fake backend must exist");
        // SAFETY: process-global env mutation, done exactly once before any
        // bridge test connects; the `SERIAL` guard keeps every spawn out of
        // the way of this single write.
        unsafe { std::env::set_var("CHIBI_FAKE_BACKEND", &script) };
    });
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "chibi-desktop-show-file-it-{tag}-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A live-mode fixture: temp workspace root, recording sink, launched bridge.
struct Live {
    bridge: Bridge,
    sink: RecordingSink,
    root: PathBuf,
}

impl Live {
    fn launch(tag: &str, extra_args: &[&str]) -> Self {
        fake_backend_env();
        let root = temp_dir(tag);
        let extra_args: Vec<String> = extra_args.iter().map(|a| (*a).to_owned()).collect();
        let sink = RecordingSink::new();
        let config = BridgeConfig::new(BridgeMode::Live, root.clone()).with_extra_args(extra_args);
        let bridge = Bridge::launch(config, Arc::new(sink.clone()));
        Self { bridge, sink, root }
    }

    async fn ready(&self) {
        let (_, payload) = wait_for(&self.sink, EVENT_READY, TIMEOUT).await;
        assert_eq!(payload["protocolVersion"], json!(1));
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

/// Poll the recording sink until the first event named `name` shows up, and
/// return its payload.
async fn wait_for(sink: &RecordingSink, name: &str, timeout: Duration) -> (String, Value) {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Some(hit) = sink.events().into_iter().find(|(event, _)| event == name) {
            return hit;
        }
        if std::time::Instant::now() >= deadline {
            let seen: Vec<String> = sink.events().into_iter().map(|(e, _)| e).collect();
            panic!("timed out waiting for {name}; recorded events: {seen:?}");
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn wait_for_matching(
    sink: &RecordingSink,
    name: &str,
    predicate: impl Fn(&Value) -> bool,
    timeout: Duration,
) -> Value {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Some((_, payload)) = sink
            .events()
            .into_iter()
            .find(|(event, payload)| event == name && predicate(payload))
        {
            return payload;
        }
        if std::time::Instant::now() >= deadline {
            let seen: Vec<Value> = sink.payloads(name);
            panic!("timed out waiting for {name}; recorded payloads: {seen:?}");
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn spec(thread_id: &str, prompt: &str) -> bridge::SendRequestSpec {
    serde_json::from_value(json!({ "prompt": prompt, "threadId": thread_id }))
        .expect("spec deserializes")
}

/// The happy path: the fake backend emits one request-scoped `show_file` frame
/// mid-turn and the bridge routes it through the submit-time wire thread table
/// to a single `backend://show_file` event carrying the local thread UUID, the
/// scripted path verbatim and the owning request id.
#[tokio::test]
async fn live_show_file_frame_reaches_the_show_file_event_once() {
    let _serial = SERIAL.lock().await;
    // Spaces and a non-ASCII character: the path must survive the JSON wire
    // encoding and the bridge's payload mapping byte-for-byte.
    let scripted_path = "/tmp/chibi-show-file/café notes.md";
    let live = Live::launch("show-file", &["--show-file-path", scripted_path]);
    live.ready().await;

    let thread_id = "5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    let request_id = live
        .bridge
        .send_request(spec(thread_id, "Show me the deploy notes."))
        .await
        .expect("request accepted");

    let event = wait_for(&live.sink, EVENT_SHOW_FILE, TIMEOUT).await.1;
    assert_eq!(event["threadId"], json!(thread_id));
    assert_eq!(
        event["path"],
        json!(scripted_path),
        "the path reaches the event verbatim: {event}"
    );
    assert_eq!(
        event["requestId"],
        json!(request_id),
        "the request-scoped frame correlates to the owning request: {event}"
    );

    // The turn completes normally, and the frame stays a single event.
    let result = wait_for_matching(
        &live.sink,
        EVENT_RESULT,
        |p| p["requestId"] == json!(request_id),
        TIMEOUT,
    )
    .await;
    assert_eq!(result["threadId"], json!(thread_id));
    let events = live.sink.payloads(EVENT_SHOW_FILE);
    assert_eq!(
        events.len(),
        1,
        "exactly one show_file event for one frame: {events:?}"
    );
    assert_eq!(
        live.bridge.connection_state().state,
        connection::CONNECTED,
        "a show_file frame never touches the connection state"
    );

    live.teardown().await;
}

// ---------------------------------------------------------------------------
// Capability gate against the script itself (raw JSONL, no bridge)
// ---------------------------------------------------------------------------

/// A fake backend child driven frame by frame.
struct FakeBackend {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl FakeBackend {
    async fn start(extra: &[&str]) -> Self {
        let script: PathBuf =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fake_backend.py");
        assert!(
            script.exists(),
            "the vendored fake backend must exist at {}",
            script.display()
        );
        let mut command = Command::new("python3");
        command
            .arg(&script)
            .arg("--workspace")
            .arg(std::env::temp_dir())
            .arg("--result-delay")
            .arg("0.05")
            .args(extra)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let mut child = command.spawn().expect("python3 spawns the fake backend");
        let stdin = child.stdin.take().expect("child stdin captured");
        let stdout = BufReader::new(child.stdout.take().expect("child stdout captured"));
        Self {
            child,
            stdin,
            stdout,
        }
    }

    async fn send(&mut self, frame: Value) {
        let line = serde_json::to_string(&frame).expect("frame serializes");
        self.stdin.write_all(line.as_bytes()).await.unwrap();
        self.stdin.write_all(b"\n").await.unwrap();
        self.stdin.flush().await.unwrap();
    }

    async fn next_frame(&mut self) -> Value {
        let mut line = String::new();
        let read = tokio::time::timeout(TIMEOUT, self.stdout.read_line(&mut line))
            .await
            .expect("a frame within the timeout")
            .expect("stdout readable");
        assert!(read > 0, "backend closed stdout unexpectedly");
        serde_json::from_str(line.trim_end()).expect("every line is one JSON frame")
    }

    async fn frame_matching(&mut self, predicate: impl Fn(&Value) -> bool) -> Value {
        loop {
            let frame = self.next_frame().await;
            if predicate(&frame) {
                return frame;
            }
        }
    }

    /// Handshake with an explicit client capability block; returns `ready`.
    async fn handshake(&mut self, capabilities: Value) -> Value {
        self.send(json!({
            "type": "initialize",
            "protocol_version": 1,
            "client": { "name": "chibi-desktop", "version": "0.0.0" },
            "capabilities": capabilities
        }))
        .await;
        self.frame_matching(|frame| frame["type"] == "ready").await
    }

    async fn shutdown(mut self) {
        self.send(json!({ "type": "shutdown" })).await;
        let _ = tokio::time::timeout(TIMEOUT, self.child.wait()).await;
    }
}

/// The script-side negative case: `--show-file-path` emits a `show_file` frame
/// only for a handshake that declared `capabilities.file_viewer`. Without the
/// flag in the handshake the turn runs to its result with no `show_file` frame
/// at all; declaring it mid-turn emits exactly one request-scoped frame whose
/// fields are the scripted path verbatim, the wire thread id and the request
/// id (resolved like the other request-scoped fixtures).
#[tokio::test]
async fn show_file_frame_is_gated_on_the_declared_file_viewer_capability() {
    let scripted_path = "/tmp/chibi-show-file/notes with spaces.md";

    // Negative: handshake WITHOUT file_viewer.
    let mut backend = FakeBackend::start(&["--show-file-path", scripted_path]).await;
    backend
        .handshake(json!({ "thoughts": true, "tool_events": true }))
        .await;
    backend
        .send(json!({
            "type": "request",
            "request_id": "req-show-file-off",
            "thread_id": 3,
            "prompt": "show me the deploy notes",
            "workspace_root": "/tmp"
        }))
        .await;
    let terminal = backend
        .frame_matching(|frame| frame["type"] == "result" || frame["type"] == "show_file")
        .await;
    assert_eq!(
        terminal["type"],
        json!("result"),
        "no show_file frame may reach a client that did not declare file_viewer: {terminal}"
    );
    assert_eq!(terminal["request_id"], json!("req-show-file-off"));
    backend.shutdown().await;

    // Positive: handshake WITH file_viewer.
    let mut backend = FakeBackend::start(&["--show-file-path", scripted_path]).await;
    backend.handshake(json!({ "file_viewer": true })).await;
    backend
        .send(json!({
            "type": "request",
            "request_id": "req-show-file-on",
            "thread_id": 3,
            "prompt": "show me the deploy notes",
            "workspace_root": "/tmp"
        }))
        .await;
    let frame = backend
        .frame_matching(|frame| frame["type"] == "result" || frame["type"] == "show_file")
        .await;
    assert_eq!(frame["type"], json!("show_file"), "got {frame}");
    assert_eq!(frame["request_id"], json!("req-show-file-on"));
    assert_eq!(frame["thread_id"], json!(3));
    assert_eq!(
        frame["path"],
        json!(scripted_path),
        "the scripted path travels verbatim: {frame}"
    );
    // The result still closes the turn after the show_file frame.
    let result = backend
        .frame_matching(|frame| frame["type"] == "result")
        .await;
    assert_eq!(result["request_id"], json!("req-show-file-on"));
    backend.shutdown().await;
}
