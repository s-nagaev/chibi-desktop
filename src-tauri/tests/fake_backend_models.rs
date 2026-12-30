//! Protocol-level tests for the vendored fake backend's `models` handler
//! (`tests/fake_backend.py` at the workspace root).
//!
//! The client can only emit well-formed frames (`ClientMessage::Models` always
//! carries a `request_id`), so the rejection paths the backend defines are
//! exercised here by driving the script directly: raw JSONL in, raw JSONL out,
//! no bridge, no environment seam, no shared state — which also means these
//! tests need no serialization against the rest of the suite.

use std::path::PathBuf;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

/// Generous ceiling for one protocol step (a python spawn plus one frame).
const TIMEOUT: Duration = Duration::from_secs(20);

/// A fake backend child driven frame by frame.
struct FakeBackend {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl FakeBackend {
    /// Spawn `python3 tests/fake_backend.py --workspace <tmp> <extra…>`.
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

    /// Read the next frame, failing the test on a hung backend.
    async fn next_frame(&mut self) -> Value {
        let mut line = String::new();
        let read = tokio::time::timeout(TIMEOUT, self.stdout.read_line(&mut line))
            .await
            .expect("a frame within the timeout")
            .expect("stdout readable");
        assert!(read > 0, "backend closed stdout unexpectedly");
        serde_json::from_str(line.trim_end()).expect("every line is one JSON frame")
    }

    /// Read frames until one matches the predicate.
    async fn frame_matching(&mut self, predicate: impl Fn(&Value) -> bool) -> Value {
        loop {
            let frame = self.next_frame().await;
            if predicate(&frame) {
                return frame;
            }
        }
    }

    /// Handshake with the capability list the caller decided to declare (the
    /// server-side `models` capability is a backend property, not an opt-in).
    async fn handshake(&mut self) -> Value {
        self.send(json!({
            "type": "initialize",
            "protocol_version": 1,
            "client": { "name": "chibi-desktop", "version": "0.0.0" },
            "capabilities": { "thoughts": true, "subagents": true }
        }))
        .await;
        self.frame_matching(|frame| frame["type"] == "ready").await
    }

    /// Ask for the catalog and return the `models_result` frame.
    async fn request_models(&mut self, request_id: &str, thread_id: Value) -> Value {
        self.send(json!({
            "type": "models",
            "request_id": request_id,
            "thread_id": thread_id,
        }))
        .await;
        self.frame_matching(|frame| frame["type"] == "models_result" || frame["type"] == "error")
            .await
    }

    async fn shutdown(mut self) {
        self.send(json!({ "type": "shutdown" })).await;
        let _ = tokio::time::timeout(TIMEOUT, self.child.wait()).await;
    }
}

/// The happy path: a correlated request answers the structured catalog the
/// model selector consumes — several entries, exactly one active, at least one
/// image model, and the account-level default.
#[tokio::test]
async fn models_request_answers_with_the_catalog() {
    let mut backend = FakeBackend::start(&[]).await;
    let ready = backend.handshake().await;
    assert_eq!(
        ready["capabilities"]["models"],
        json!(true),
        "the fake backend advertises the capability by default"
    );
    assert!(ready["capabilities"]["commands"].is_array());

    let answer = backend.request_models("m-1", json!(7)).await;
    assert_eq!(answer["type"], json!("models_result"), "got {answer}");
    assert_eq!(answer["request_id"], json!("m-1"));
    let models = answer["models"].as_array().expect("models is a list");
    assert_eq!(models.len(), 3, "the canned catalog lists three models");
    let active: Vec<&Value> = models
        .iter()
        .filter(|m| m["active"] == json!(true))
        .collect();
    assert_eq!(active.len(), 1, "exactly one entry is active: {answer}");
    assert_eq!(active[0]["name"], json!("gpt-example"));
    assert_eq!(active[0]["provider"], json!("openai"));
    assert_eq!(active[0]["display_name"], json!("GPT Example"));
    assert!(
        models.iter().any(|m| m["image_generation"] == json!(true)),
        "the catalog marks an image model"
    );
    assert_eq!(answer["default"]["provider"], json!("openai"));
    assert_eq!(answer["default"]["model"], json!("gpt-example"));

    // The optional thread id is tolerated (and absent is fine too).
    let no_thread = backend.request_models("m-2", Value::Null).await;
    assert_eq!(no_thread["type"], json!("models_result"));
    assert_eq!(no_thread["request_id"], json!("m-2"));

    backend.shutdown().await;
}

/// Correlation is mandatory: a `models` frame without a `request_id` is
/// rejected with the global `malformed_request` error instead of an
/// uncorrelatable catalog. (The client cannot produce this frame, which is why
/// the scenario is pinned here, against the script itself.)
#[tokio::test]
async fn models_without_request_id_is_rejected_as_malformed_request() {
    let mut backend = FakeBackend::start(&[]).await;
    backend.handshake().await;

    backend.send(json!({ "type": "models" })).await;
    let error = backend
        .frame_matching(|frame| frame["type"] == "error")
        .await;
    assert_eq!(error["code"], json!("malformed_request"));
    assert_eq!(error["request_id"], Value::Null, "a global error: {error}");
    assert!(error["message"].as_str().is_some_and(|m| !m.is_empty()));

    // The session is still usable afterwards.
    let answer = backend.request_models("m-3", json!(0)).await;
    assert_eq!(answer["type"], json!("models_result"));

    backend.shutdown().await;
}

/// The handler is capability-gated exactly like `handle_get_cwd`: against a
/// backend started with `--without-models-capability` the ready frame carries
/// no `models` flag and a `models` frame answers the global `unknown_message`
/// error — the reason the desktop client gates on the advertised capability
/// instead of sending the frame unconditionally.
#[tokio::test]
async fn models_is_capability_gated_on_the_advertised_flag() {
    let mut backend = FakeBackend::start(&["--without-models-capability"]).await;
    let ready = backend.handshake().await;
    assert_ne!(
        ready["capabilities"]["models"],
        json!(true),
        "the flag is withheld: {ready}"
    );

    let error = backend.request_models("m-4", json!(1)).await;
    assert_eq!(error["type"], json!("error"), "no catalog: {error}");
    assert_eq!(error["code"], json!("unknown_message"));
    assert_eq!(error["request_id"], Value::Null);

    backend.shutdown().await;
}

/// A total listing outage: the real backend answers the `models` request's
/// own `request_id` with a `request_failed` error frame. The
/// `--models-listing-fails` flag makes the fake mirror that, so a client's
/// error correlation can be proven against the wire.
#[tokio::test]
async fn models_listing_outage_answers_a_request_scoped_error() {
    let mut backend = FakeBackend::start(&["--models-listing-fails"]).await;
    let ready = backend.handshake().await;
    assert_eq!(
        ready["capabilities"]["models"],
        json!(true),
        "the capability is still advertised; only the listing is down: {ready}"
    );

    let error = backend.request_models("m-5", json!(3)).await;
    assert_eq!(error["type"], json!("error"), "no catalog: {error}");
    assert_eq!(error["code"], json!("request_failed"));
    assert_eq!(
        error["request_id"],
        json!("m-5"),
        "the outage error is correlated to the request that asked: {error}"
    );
    assert!(
        error["message"]
            .as_str()
            .is_some_and(|m| m.contains("model listing is not available")),
        "the real backend's message travels: {error}"
    );

    backend.shutdown().await;
}
