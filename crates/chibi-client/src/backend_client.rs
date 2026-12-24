//! Backend process lifecycle for `chibi stdio --tui` (protocol v1).
//!
//! [`BackendClient`] owns the child process: it spawns the backend binary,
//! pipes JSONL frames over stdin/stdout, performs the mandatory
//! `initialize` → `ready` handshake and shuts the process down gracefully.
//!
//! Scope of this module (process lifecycle):
//! spawn / handshake / `send_raw` / `read_line` / graceful shutdown.
//!
//! Out of scope here — request correlation lives in [`crate::request_pipeline`]:
//! request_id correlation, cancel, reconnect, request-level timeouts.
//!
//! Errors are reported via [`BackendError`]. A non-zero child exit is only an
//! error where the protocol says so (handshake, shutdown): plain
//! `read_line`/`send_raw` surface pure I/O state so a future pipeline can
//! interpret it itself.
//!
//! Spec: `.project/ide_integration/architecture_specification.md` §4.
//! Fixtures: `crates/chibi-protocol/tests/fixtures/ide_protocol/`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use chibi_protocol::{
    Capabilities, ClientCapabilities, ClientInfo, ClientMessage, ErrorCode, ProtocolVersion,
    ServerInfo, ServerMessage,
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::time;

use crate::diag_sink::{DiagLogSink, SharedDiagSink};

/// Client identification sent with the `initialize` frame. Desktop identity
/// (design-doc section 2.2): the backend sees `chibi-desktop`, not the old
/// `chibi-tui` name.
pub const CLIENT_NAME: &str = "chibi-desktop";

/// How long [`BackendClient::shutdown`] waits for the child to exit before
/// escalating to `kill`. Generous: the backend flushes state on exit.
pub const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

/// Grace period for the child to actually die after its stdout hit EOF
/// (reaping races with pipe teardown).
const SPAWN_DEATH_GRACE: Duration = Duration::from_millis(500);

/// Everything that can go wrong while driving the backend process or its
/// request pipeline.
#[derive(Debug, thiserror::Error)]
pub enum BackendError {
    /// Failed to spawn the backend binary (not found, permissions…).
    #[error("failed to spawn `{program}`: {source}")]
    Spawn {
        program: String,
        #[source]
        source: std::io::Error,
    },

    /// Handshake failed before or during `initialize` → `ready`
    /// (malformed frame, unexpected frame kind, clean premature close…).
    #[error("handshake failed: {0}")]
    Handshake(String),

    /// The backend refused our protocol version
    /// (`error` with code `unsupported_protocol_version`).
    #[error("unsupported protocol version (server supports {server_protocol_version}): {message}")]
    UnsupportedProtocol {
        server_protocol_version: u64,
        message: String,
    },

    /// The backend answered with a global error other than
    /// `unsupported_protocol_version` during the handshake.
    #[error("backend rejected handshake ({code:?}): {message}")]
    HandshakeRejected { code: ErrorCode, message: String },

    /// Underlying stdin/stdout I/O failure.
    #[error("I/O error talking to backend: {0}")]
    Io(#[from] std::io::Error),

    /// The child process exited with a non-zero status where exit code 0 was
    /// required (handshake refusal per spec §10, unclean shutdown).
    #[error("backend exited unexpectedly with status {status}")]
    UnexpectedExit { status: ExitStatusDisplay },

    /// A `cancel` frame named a request that is no longer in flight (already
    /// answered or never issued).
    #[error("unknown request id: {request_id}")]
    UnknownRequest { request_id: String },

    /// The pipeline is broken (backend died) and must be
    /// re-established (see [`crate::RequestPipeline::reconnect`]) before further use.
    #[error("pipeline broken: {0}")]
    Broken(String),

    /// A request-scoped protocol error frame (`error` with a request_id)
    /// routed to that request.
    #[error("request failed ({code:?}): {message}")]
    RequestFailed {
        request_id: Option<String>,
        code: ErrorCode,
        message: String,
    },

    /// The opt-in per-request hard deadline (design-doc section 9.1) expired
    /// before the request's terminal frame arrived. Only ever produced by
    /// [`crate::request_pipeline::await_terminal_with_deadline`]; with the
    /// default (no deadline) it cannot occur.
    #[error("request `{request_id}` exceeded its hard deadline of {timeout:?}")]
    DeadlineExceeded {
        request_id: String,
        timeout: Duration,
    },
}

/// `std::process::ExitStatus` has no stable `Display` across platforms, so we
/// normalize it to the raw exit code (`-9` after a kill, `-1` on signal death).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExitStatusDisplay(pub i32);

impl From<std::process::ExitStatus> for ExitStatusDisplay {
    fn from(status: std::process::ExitStatus) -> Self {
        Self(status.code().unwrap_or(-1))
    }
}

impl std::fmt::Display for ExitStatusDisplay {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

/// Owns the `chibi stdio --tui` child process and its JSONL pipes.
///
/// Construct via [`BackendClient::spawn`], then call
/// [`BackendClient::handshake`] before session traffic; end with
/// [`BackendClient::shutdown`] or [`BackendClient::kill`] — drop is the last
/// resort and kills the child (`kill_on_drop(true)`).
pub struct BackendClient {
    workspace_root: PathBuf,
    program: String,
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    /// Injected diagnostics seam (design-doc section 2.2): lifecycle events
    /// go through the sink instead of a hard `diag` dependency, so the
    /// transport stays log-agnostic.
    diag: SharedDiagSink,
}

impl BackendClient {
    /// Spawn `chibi stdio --tui --workspace <root>` with piped stdio/stderr.
    ///
    /// `workspace_root` is stored for later `request` frames; this task only
    /// carries it. Stderr is drained by a background task so a chatty backend
    /// can never deadlock on a full pipe.
    ///
    /// The binary is resolved from `CHIBI_BACKEND_BIN` (override seam),
    /// falling back to `"chibi"` on `$PATH`. Diagnostics flow into the
    /// crate-global ring buffer ([`DiagLogSink`]).
    pub async fn spawn(workspace_root: impl AsRef<Path>) -> Result<Self, BackendError> {
        Self::spawn_with_sink(workspace_root, Arc::new(DiagLogSink)).await
    }

    /// [`BackendClient::spawn`] with an injected diagnostics sink
    /// (design-doc section 2.2): lifecycle events and backend stderr are
    /// forwarded to `diag` instead of the crate-global ring buffer.
    pub async fn spawn_with_sink(
        workspace_root: impl AsRef<Path>,
        diag: SharedDiagSink,
    ) -> Result<Self, BackendError> {
        Self::spawn_command(workspace_root, &default_argv(), &[], diag).await
    }

    /// Shared spawn path. `argv` is either the production command line or
    /// (in tests) `/bin/sh -c <script>` / `python3 fake_backend.py`.
    /// `extra_path_dirs` are PREPENDED to the child's `PATH` (backend spawn
    /// R1-A): a freshly installed `chibi` usually lives in a directory that
    /// is not on the client's own `PATH` (`~/.local/bin`, a venv's bin dir, an
    /// interpreter-specific user scripts dir). `std::env::join_paths` handles
    /// the platform separator (`:` vs `;`).
    async fn spawn_command(
        workspace_root: impl AsRef<Path>,
        argv: &[std::ffi::OsString],
        extra_path_dirs: &[std::path::PathBuf],
        diag: SharedDiagSink,
    ) -> Result<Self, BackendError> {
        let workspace_root = workspace_root.as_ref().to_path_buf();
        let (program, args) = argv.split_first().ok_or_else(|| BackendError::Spawn {
            program: String::new(),
            source: std::io::Error::other("empty argv"),
        })?;
        let program_display = program.to_string_lossy().to_string();

        let mut command = Command::new(program);
        command
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Never leave orphan processes behind if we are dropped in the middle of the protocol.
            .kill_on_drop(true)
            // A `CHIBI_ENV=dev` leaked from the launching shell (via `open` /
            // LaunchServices) made the backend skip the user settings file
            // entirely (`chibi/config/app.py`), silently emptying the models
            // list. The desktop app always needs production settings
            // semantics; a dev backend is opt-in through `CHIBI_BACKEND_BIN`,
            // never through the inherited environment.
            .env_remove("CHIBI_ENV");

        // R1-A: prepend the resolved backend bin dir(s) to the child PATH so
        // the freshly installed binary (and any helper it shells out to) is
        // findable even when the TUI itself was launched with a minimal PATH.
        if !extra_path_dirs.is_empty() {
            let mut joined: Vec<std::path::PathBuf> = extra_path_dirs.to_vec();
            joined.extend(std::env::split_paths(
                &std::env::var_os("PATH").unwrap_or_default(),
            ));
            if let Ok(path_value) = std::env::join_paths(&joined) {
                command.env("PATH", path_value);
            }
        }

        let mut child = command.spawn().map_err(|source| BackendError::Spawn {
            program: program_display.clone(),
            source,
        })?;

        let stdin = child.stdin.take().ok_or_else(|| BackendError::Spawn {
            program: program_display.clone(),
            source: std::io::Error::other("child stdin not captured"),
        })?;
        let stdout = child.stdout.take().ok_or_else(|| BackendError::Spawn {
            program: program_display.clone(),
            source: std::io::Error::other("child stdout not captured"),
        })?;

        // stderr is pumped into the injected diagnostics sink (verbatim
        // lines + optional file mirror on the default sink) instead of being
        // discarded. Still a fire-and-forget background task: a chatty
        // backend can never deadlock on a full stderr pipe, and the append
        // only holds the sink's internal lock for the instant of one push.
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(capture_stderr(stderr, Arc::clone(&diag)));
        }
        diag.append_event(format!(
            "spawn `{program_display}` (pid {})",
            child.id().unwrap_or(0)
        ));

        Ok(Self {
            workspace_root,
            program: program_display,
            child,
            stdin,
            stdout: BufReader::new(stdout),
            diag,
        })
    }

    /// Workspace root this client was spawned with.
    /// Test-only seam: spawn `/bin/sh -c <script>` as a deterministic stand-in
    /// backend so lifecycle behaviour can be exercised without a real
    /// `chibi` install. Diagnostics go to the default ring-buffer sink.
    #[cfg(test)]
    async fn spawn_script(script: &str) -> Result<Self, BackendError> {
        Self::spawn_command(
            ".",
            &["/bin/sh".into(), "-c".into(), script.into()],
            &[],
            Arc::new(DiagLogSink),
        )
        .await
    }

    pub fn workspace_root(&self) -> &Path {
        &self.workspace_root
    }

    /// Program (binary name or path) backing this client.
    pub fn program(&self) -> &str {
        &self.program
    }

    /// Mandatory first exchange: send `initialize` (protocol v1), wait for
    /// `ready`.
    ///
    /// Mapping per spec §4/§10:
    /// - `ready` → success;
    /// - `error {code: unsupported_protocol_version}` → [`BackendError::UnsupportedProtocol`];
    /// - any other global error → [`BackendError::HandshakeRejected`];
    /// - premature exit: non-zero status → [`BackendError::UnexpectedExit`],
    ///   zero status → [`BackendError::Handshake`];
    /// - any other frame kind → [`BackendError::Handshake`].
    ///
    /// the outcome is stamped into the diagnostics
    /// stream as a `[client] handshake ok/failed` lifecycle event.
    pub async fn handshake(&mut self) -> Result<Ready, BackendError> {
        let result = self.handshake_inner().await;
        match &result {
            Ok(ready) => {
                let server = ready
                    .server
                    .as_ref()
                    .map(|s| format!(" (server {} {})", s.name, s.version))
                    .unwrap_or_default();
                self.diag
                    .append_event(format!("handshake ok (protocol v1){server}"));
            }
            Err(e) => self.diag.append_event(format!("handshake failed: {e}")),
        }
        result
    }

    /// The handshake proper (logging wrapper above).
    async fn handshake_inner(&mut self) -> Result<Ready, BackendError> {
        let line = serde_json::to_string(&Self::initialize_message())
            .map_err(|e| BackendError::Handshake(format!("cannot serialize initialize: {e}")))?;
        self.send_raw(&line).await?;

        let raw = match self.read_line().await? {
            Some(line) => line,
            None => {
                // Stdout closed: distinguish "died with a refusal"
                // (non-zero exit) from a clean premature close. The child may
                // not be reaped at EOF yet, so we give it a short grace period.
                match time::timeout(SPAWN_DEATH_GRACE, self.child.wait()).await {
                    Ok(Ok(status)) if !status.success() => {
                        return Err(BackendError::UnexpectedExit {
                            status: status.into(),
                        });
                    }
                    _ => {}
                }
                return Err(BackendError::Handshake(
                    "backend closed stdout during handshake".to_owned(),
                ));
            }
        };

        // Stdout carries protocol frames only when --stdio mode is up;
        // anything else is a handshake failure by definition.
        let msg: ServerMessage = serde_json::from_str(&raw).map_err(|e| {
            BackendError::Handshake(format!("malformed frame during handshake: {e}"))
        })?;

        match msg {
            ServerMessage::Ready {
                protocol_version,
                server,
                capabilities,
            } => Ok(Ready {
                protocol_version,
                server,
                capabilities,
            }),
            ServerMessage::Error {
                code,
                server_protocol_version,
                message,
                ..
            } => match code {
                ErrorCode::UnsupportedProtocolVersion => Err(BackendError::UnsupportedProtocol {
                    server_protocol_version: server_protocol_version.unwrap_or(1),
                    message,
                }),
                other => {
                    self.kill().await;
                    Err(BackendError::HandshakeRejected {
                        code: other,
                        message,
                    })
                }
            },
            other => Err(BackendError::Handshake(format!(
                "unexpected frame during handshake: {other:?}"
            ))),
        }
    }

    /// The `initialize` frame of the mandatory handshake: desktop identity
    /// (design-doc section 2.2) — client name `chibi-desktop`, version from
    /// `CARGO_PKG_VERSION`, and all nine protocol v1 capability flags `true`
    /// (including `thread_renames`, design-doc section 8.4, `tool_events`,
    /// the media pair: `attachment` frames + `get_attachments`, and
    /// `file_viewer`: `show_file` frames).
    fn initialize_message() -> ClientMessage {
        ClientMessage::Initialize {
            protocol_version: ProtocolVersion::CURRENT,
            client: Some(ClientInfo {
                name: CLIENT_NAME.to_owned(),
                version: env!("CARGO_PKG_VERSION").to_owned(),
            }),
            capabilities: Some(ClientCapabilities {
                thoughts: true,
                subagents: true,
                background_messages: true,
                cwd_updates: true,
                streaming: true,
                thread_renames: true,
                tool_events: true,
                media: true,
                file_viewer: true,
            }),
        }
    }

    /// Write one JSONL frame to the child's stdin followed by `\n`, then flush.
    ///
    /// `line` must be a single-line JSON document (caller's responsibility:
    /// protocol frames are one object per line). A closed stdin surfaces as
    /// [`BackendError::Io`] (`BrokenPipe`).
    pub async fn send_raw(&mut self, line: &str) -> Result<(), BackendError> {
        assert!(!line.contains('\n'), "protocol frames are single-line");
        self.stdin.write_all(line.as_bytes()).await?;
        self.stdin.write_all(b"\n").await?;
        self.stdin.flush().await?;
        Ok(())
    }

    /// Read the next JSONL line from the child's stdout.
    ///
    /// Returns `Ok(None)` on clean EOF (backend closed stdout). Partial data
    /// without a trailing newline at EOF is returned as the final line,
    /// matching [`AsyncBufReadExt::read_line`] semantics.
    pub async fn read_line(&mut self) -> Result<Option<String>, BackendError> {
        let mut buf = String::new();
        let n = self.stdout.read_line(&mut buf).await?;
        if n == 0 {
            return Ok(None);
        }
        Ok(Some(buf.trim_end_matches(['\n', '\r']).to_owned()))
    }

    /// Graceful shutdown: send the `shutdown` frame and wait up to
    /// [`SHUTDOWN_TIMEOUT`] for exit code 0. On timeout the child is killed
    /// and [`BackendError::UnexpectedExit`] is returned.
    ///
    /// A broken pipe while writing the frame means the child already died;
    /// we then skip straight to reaping and report its exit status.
    pub async fn shutdown(&mut self) -> Result<(), BackendError> {
        self.shutdown_with_timeout(SHUTDOWN_TIMEOUT).await
    }

    /// [`BackendClient::shutdown`] with an explicit wait budget (used by tests
    /// to keep the timeout-kill scenario fast).
    pub async fn shutdown_with_timeout(&mut self, timeout: Duration) -> Result<(), BackendError> {
        let shutdown_line = serde_json::to_string(&ClientMessage::Shutdown {})
            .map_err(|e| BackendError::Io(std::io::Error::other(e)))?;

        // Best effort only: the real verdict comes from the exit status below.
        if let Err(err) = self.send_raw(&shutdown_line).await {
            let broken = matches!(&err,
                BackendError::Io(e) if e.kind() == std::io::ErrorKind::BrokenPipe);
            if !broken {
                return Err(err);
            }
        }

        match time::timeout(timeout, self.child.wait()).await {
            Err(_elapsed) => {
                // Timed out: escalate to kill so that nothing can hang forever.
                let _ = self.child.start_kill();
                let _ = self.child.wait().await;
                Err(BackendError::UnexpectedExit {
                    status: ExitStatusDisplay(-9),
                })
            }
            Ok(Err(e)) => Err(e.into()),
            Ok(Ok(status)) if status.success() => Ok(()),
            Ok(Ok(status)) => Err(BackendError::UnexpectedExit {
                status: status.into(),
            }),
        }
    }

    /// Kill the child immediately (no grace period). Used internally on
    /// unrecoverable protocol violations so no orphan survives the session.
    pub async fn kill(&mut self) {
        let _ = self.child.start_kill();
        let _ = self.child.wait().await;
    }

    /// Split the client into its pipe halves plus a reaper handle.
    ///
    /// The child keeps running: [`ReapHandle`] is the only way to stop it
    /// afterwards. This is the hand-off point for the reader actor in
    /// [`crate::request_pipeline`], which owns both directions of the JSONL
    /// pipe while exit control stays with the pipeline.
    pub(crate) fn into_parts(
        self,
    ) -> (
        Option<ChildStdin>,
        Option<BufReader<ChildStdout>>,
        ReapHandle,
    ) {
        // IMPORTANT: `stdin`/`stdout` were already moved OUT of `child` in
        // `spawn_command`; `child.stdin.take()` here would silently yield
        // `None`. Hand over the REAL pipes here. The `BufReader` moves intact, so
        // bytes buffered during the handshake (e.g. an early garbage line)
        // are preserved for the reader of the pipeline.
        let Self {
            child,
            stdin,
            stdout,
            ..
        } = self;
        (Some(stdin), Some(stdout), ReapHandle { child })
    }
}

/// Controlled spawn seam: run an exact argv instead of the production command
/// line. The request pipeline drives `python3 tests/fake_backend.py`
/// through it; the integration tests rely on the same path. Diagnostics go
/// through the injected `diag` sink.
pub(crate) async fn spawn_argv(
    workspace_root: &str,
    argv: Vec<std::ffi::OsString>,
    extra_path_dirs: &[std::path::PathBuf],
    diag: SharedDiagSink,
) -> Result<BackendClient, BackendError> {
    BackendClient::spawn_command(workspace_root, &argv, extra_path_dirs, diag).await
}

// ---------------------------------------------------------------------------
// stderr → diagnostics ring buffer
// ---------------------------------------------------------------------------

/// Pump the backend's stderr into the diagnostics log, line by line.
///
/// Reads run in fixed-size chunks (stderr lines may be partial/chunky —
/// a single `read` never corresponds to a line). Complete lines are appended
/// verbatim as they complete; a trailing partial line with no newline is
/// flushed as one final line at EOF. The task never fails and never touches
/// the protocol path: it holds the diag mutex only for the instant of one
/// push, so it can never block the event loop or request handling.
async fn capture_stderr<R>(mut stderr: R, diag: SharedDiagSink)
where
    R: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::AsyncReadExt;
    let mut chunk = [0u8; 8192];
    let mut pending: Vec<u8> = Vec::new();
    loop {
        match stderr.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                pending.extend_from_slice(&chunk[..n]);
                for line in drain_complete_lines(&mut pending) {
                    diag.append_line(line);
                }
            }
        }
    }
    // EOF: a partial line without its newline is still a line (flush as the
    // final entry, matching the AsyncBufReadExt::read_line semantics).
    if !pending.is_empty() {
        diag.append_line(clean_line(&pending));
    }
}

/// Split and remove all complete (`\n`-terminated) lines out of `pending`,
/// returning them newline-stripped. Incomplete trailing bytes stay buffered
/// for the next chunk. Pure (sync) so the splitting rules are unit-testable
/// without a pipe.
fn drain_complete_lines(pending: &mut Vec<u8>) -> Vec<String> {
    let mut lines = Vec::new();
    while let Some(pos) = pending.iter().position(|&b| b == b'\n') {
        let line: Vec<u8> = pending.drain(..=pos).collect();
        lines.push(clean_line(&line));
    }
    lines
}

/// Decode one raw line: lossy UTF-8 (a broken byte must not kill the stream),
/// trailing `\n` and `\r` stripped (CRLF piping noise). Empty lines stay
/// verbatim — the buffer is a faithful mirror of what the backend printed.
fn clean_line(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes)
        .trim_end_matches('\n')
        .trim_end_matches('\r')
        .to_owned()
}

/// Ownership of the still-running child process after
/// [`BackendClient::into_parts`]; the only remaining way to kill/reap it.
pub(crate) struct ReapHandle {
    child: Child,
}

impl ReapHandle {
    /// Kill the child immediately and reap it. Idempotent.
    pub(crate) async fn kill(mut self) {
        let _ = self.child.start_kill();
        let _ = self.child.wait().await;
    }

    /// Wait up to `budget` for the child to exit on its own; on timeout,
    /// escalate to SIGKILL and report status `-9`. Otherwise return the real
    /// exit status for the caller to check against "exit 0 expected".
    pub(crate) async fn graceful_reap(
        &mut self,
        budget: Duration,
    ) -> Result<std::process::ExitStatus, BackendError> {
        match time::timeout(budget, self.child.wait()).await {
            Err(_elapsed) => {
                let _ = self.child.start_kill();
                let _ = self.child.wait().await;
                Err(BackendError::UnexpectedExit {
                    status: ExitStatusDisplay(-9),
                })
            }
            Ok(wait_result) => wait_result.map_err(BackendError::from),
        }
    }
}

/// Protocol result of a successful handshake.
#[derive(Clone, Debug)]
pub struct Ready {
    pub protocol_version: ProtocolVersion,
    pub server: Option<ServerInfo>,
    pub capabilities: Option<Capabilities>,
}

impl Ready {
    /// Slash-command set advertised by the backend (empty when absent).
    pub fn commands(&self) -> &[String] {
        static EMPTY: [String; 0] = [];
        self.capabilities
            .as_ref()
            .map(|c| c.commands.as_slice())
            .unwrap_or(&EMPTY)
    }
}

/// Production spawn argv: `<program> stdio --tui --workspace <root>`, where
/// `<program>` comes from `CHIBI_BACKEND_BIN` (fallback `"chibi"`).
fn default_argv() -> Vec<std::ffi::OsString> {
    vec![
        backend_program().into(),
        "stdio".into(),
        "--tui".into(),
        "--workspace".into(),
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .into_os_string(),
    ]
}

/// Default backend binary: overridable via `CHIBI_BACKEND_BIN`.
fn backend_program() -> String {
    std::env::var("CHIBI_BACKEND_BIN").unwrap_or_else(|_| "chibi".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diag;

    // --- spawn ---------------------------------------------------------------

    #[test]
    fn default_argv_launches_chibi_stdio_tui_with_workspace() {
        let argv = default_argv();
        assert_eq!(argv.len(), 5, "unexpected default argv shape: {argv:?}");
        assert_eq!(argv[1], std::ffi::OsString::from("stdio"));
        assert_eq!(argv[2], std::ffi::OsString::from("--tui"));
        assert_eq!(argv[3], std::ffi::OsString::from("--workspace"));
    }

    #[tokio::test]
    async fn spawn_starts_process_with_pipes() {
        let mut client = BackendClient::spawn_script("read line")
            .await
            .expect("spawn");
        assert_eq!(client.program(), "/bin/sh");
        client.kill().await;
    }

    #[tokio::test]
    async fn spawn_missing_binary_reports_spawn_error() {
        let res = BackendClient::spawn_command(
            ".",
            &[
                "/nonexistent/chibi-binary-xyz".into(),
                "stdio".into(),
                "--tui".into(),
            ],
            &[],
            Arc::new(DiagLogSink),
        )
        .await;
        let err = match res {
            Err(e) => e,
            Ok(_) => panic!("spawn of a missing binary must fail"),
        };
        assert!(matches!(err, BackendError::Spawn { .. }), "got: {err:?}");
    }

    /// `CHIBI_BACKEND_BIN` set to a broken path: the setup screen must NOT
    /// apply (the override is explicit), so the generic error popup is the
    /// surface, and its text names the exact binary the user pointed at,
    /// not the default `chibi`.
    #[tokio::test]
    async fn broken_env_override_surfaces_a_generic_error_naming_the_binary() {
        // Production argv shape with the override resolved as the program:
        // `<CHIBI_BACKEND_BIN> stdio --tui`.
        let err = match BackendClient::spawn_command(
            ".",
            &[
                "/nonexistent/broken-chibi".into(),
                "stdio".into(),
                "--tui".into(),
            ],
            &[],
            Arc::new(DiagLogSink),
        )
        .await
        {
            Err(e) => e,
            Ok(_) => panic!("broken override binary must fail to spawn"),
        };
        assert!(matches!(err, BackendError::Spawn { .. }), "got: {err:?}");
        let text = err.to_string();
        assert!(
            text.contains("/nonexistent/broken-chibi"),
            "error must name the overridden binary, got: {text}"
        );
        assert!(
            !text.contains("setup"),
            "no setup-screen framing in the popup path"
        );
    }

    /// R1-A: the extra bin dir is PREPENDED to the backend child's `PATH`
    /// (not appended, not replacing), so a freshly installed `chibi`'s helpers
    /// must win over whatever the TUI inherited.
    #[tokio::test]
    async fn extra_bin_dir_is_prepended_to_the_child_path() {
        let extra =
            std::env::temp_dir().join(format!("chibi-tui-pathinj-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&extra).unwrap();
        let probe =
            std::env::temp_dir().join(format!("chibi-tui-pathinj-out-{}", uuid::Uuid::new_v4()));
        let script = format!("printf '%s' \"$PATH\" > {}; sleep 60", probe.display());
        let mut client = BackendClient::spawn_command(
            ".",
            &["/bin/sh".into(), "-c".into(), script.into()],
            std::slice::from_ref(&extra),
            Arc::new(DiagLogSink),
        )
        .await
        .expect("sh is always spawnable");
        // Give the shell a moment to write the file.
        for _ in 0..50 {
            if std::fs::read_to_string(&probe).is_ok() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let child_path = std::fs::read_to_string(&probe).expect("child must have written $PATH");
        client.kill().await;
        let mut parts = std::env::split_paths(&child_path);
        assert_eq!(
            parts.next().as_deref(),
            Some(extra.as_path()),
            "extra bin dir must be FIRST on the child PATH, got: {child_path}"
        );
        let _ = std::fs::remove_file(&probe);
        let _ = std::fs::remove_dir_all(&extra);
    }

    /// The spawned backend must NOT inherit `CHIBI_ENV`: in dev mode the
    /// backend ignores the user settings file entirely, which silently
    /// empties the models list (the overnight-bug regression this guards).
    #[tokio::test]
    async fn spawned_child_does_not_inherit_chibi_env() {
        // SAFETY: same single-threaded seam as pipeline_integration.rs; no
        // other test in this binary reads `CHIBI_ENV`, and the value is
        // removed again before the assertions.
        unsafe { std::env::set_var("CHIBI_ENV", "dev") };
        let probe = std::env::temp_dir().join(format!("chibi-envprobe-{}", uuid::Uuid::new_v4()));
        // The child writes its own `$CHIBI_ENV` (empty after the strip) to
        // the probe file, then blocks so the pipe stays open.
        let script = format!("printf '%s' \"$CHIBI_ENV\" > {}; sleep 60", probe.display());
        let mut client = BackendClient::spawn_command(
            ".",
            &["/bin/sh".into(), "-c".into(), script.into()],
            &[],
            Arc::new(DiagLogSink),
        )
        .await
        .expect("sh is always spawnable");
        // Give the shell a moment to write the file.
        for _ in 0..50 {
            if std::fs::read_to_string(&probe).is_ok() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        client.kill().await;
        // Restore the parent process env before asserting.
        unsafe { std::env::remove_var("CHIBI_ENV") };

        let child_env =
            std::fs::read_to_string(&probe).expect("child must have written $CHIBI_ENV");
        assert!(
            child_env.is_empty(),
            "CHIBI_ENV must be stripped from the spawned child env, got: {child_env:?}"
        );
        let _ = std::fs::remove_file(&probe);
    }

    #[tokio::test]
    async fn existing_but_failing_binary_is_not_a_spawn_error() {
        // A shell that exits 1 right away execs fine: the failure surfaces
        // as an exit status, never as `Spawn`. The setup screen keys off
        // `Spawn` only, so it stays away from this case.
        let mut client = match BackendClient::spawn_script("exit 1").await {
            Ok(c) => c,
            Err(e) => panic!("`sh -c 'exit 1'` must spawn, got: {e:?}"),
        };
        let err = match client.handshake().await {
            Err(e) => e,
            Ok(_) => panic!("`sh -c 'exit 1'` must fail the handshake"),
        };
        assert!(!matches!(err, BackendError::Spawn { .. }), "got: {err:?}");
    }

    // --- handshake -----------------------------------------------------------

    #[tokio::test]
    async fn handshake_success_against_mock() {
        // Mock echoes a fixture-shaped `ready` after reading any line.
        let script = r#"
read line
echo '{"type":"ready","protocol_version":1,"server":{"name":"chibi","version":"1.0.0"},"capabilities":{"commands":["/help"]}}'
"#;
        let mut client = BackendClient::spawn_script(script).await.unwrap();
        let ready = client.handshake().await.expect("handshake must pass");
        assert_eq!(ready.protocol_version, ProtocolVersion::CURRENT);
        assert_eq!(ready.server.as_ref().unwrap().name, "chibi");
        assert_eq!(ready.commands(), ["/help".to_owned()]);
        client.kill().await;
    }

    /// Desktop identity (design-doc section 2.2): the `initialize` frame
    /// names the client `chibi-desktop` (not the TUI's old name), carries the
    /// crate version, and declares all nine capability flags.
    #[test]
    fn initialize_frame_carries_desktop_identity_and_all_capabilities() {
        match BackendClient::initialize_message() {
            ClientMessage::Initialize {
                client: Some(client),
                capabilities: Some(caps),
                ..
            } => {
                assert_eq!(client.name, "chibi-desktop");
                assert_eq!(client.version, env!("CARGO_PKG_VERSION"));
                assert!(caps.thoughts, "thoughts capability declared");
                assert!(caps.subagents, "subagents capability declared");
                assert!(caps.background_messages, "background_messages declared");
                assert!(caps.cwd_updates, "cwd_updates capability declared");
                assert!(caps.streaming, "streaming capability declared");
                assert!(caps.thread_renames, "thread_renames capability declared");
                assert!(caps.tool_events, "tool_events capability declared");
                assert!(caps.media, "media capability declared");
                assert!(caps.file_viewer, "file_viewer capability declared");
            }
            other => panic!("expected Initialize, got {other:?}"),
        }
    }

    /// Same identity, proven on the wire: the mock echoes the exact JSONL
    /// line the client sends, so the serialized frame is observable
    /// byte-for-byte (all nine flags spell out `true`; `skip_serializing_if`
    /// only omits `false` flags).
    #[tokio::test]
    async fn handshake_wire_frame_names_chibi_desktop() {
        let script = r#"
read line
echo "ack:$line"
read line
exit 0
"#;
        let mut client = BackendClient::spawn_script(script).await.unwrap();
        let frame = serde_json::to_string(&BackendClient::initialize_message()).unwrap();
        client.send_raw(&frame).await.unwrap();
        let echoed = client.read_line().await.unwrap().unwrap();
        let stripped = echoed
            .strip_prefix("ack:")
            .expect("mock echoes with prefix");
        let value: serde_json::Value =
            serde_json::from_str(stripped).expect("echoed frame is the initialize JSON we sent");
        assert_eq!(value["type"], "initialize");
        assert_eq!(value["client"]["name"], "chibi-desktop");
        assert_eq!(value["client"]["version"], env!("CARGO_PKG_VERSION"));
        for flag in [
            "thoughts",
            "subagents",
            "background_messages",
            "cwd_updates",
            "streaming",
            "thread_renames",
            "tool_events",
            "media",
            "file_viewer",
        ] {
            assert_eq!(value["capabilities"][flag], true, "{flag} must be true");
        }
        client.kill().await;
    }

    #[tokio::test]
    async fn handshake_unsupported_protocol_version() {
        // Mock answers with the canonical refusal frame from invalid_cases.jsonl
        // and exits non-zero, exactly like the real backend.
        let script = r#"
read line
echo '{"type":"error","request_id":null,"code":"unsupported_protocol_version","server_protocol_version":1,"message":"Unsupported protocol version: 99."}'
exit 42
"#;
        let mut client = BackendClient::spawn_script(script).await.unwrap();
        let err = match client.handshake().await {
            Err(e) => e,
            Ok(_) => panic!("handshake must fail"),
        };
        match err {
            BackendError::UnsupportedProtocol {
                server_protocol_version,
                ..
            } => assert_eq!(server_protocol_version, 1),
            other => panic!("expected UnsupportedProtocol, got: {other:?}"),
        }
    }

    #[tokio::test]
    async fn handshake_nonzero_exit_without_answer_is_unexpected_exit() {
        let script = "read line; exit 7";
        let mut client = BackendClient::spawn_script(script).await.unwrap();
        let err = client.handshake().await.expect_err("must fail");
        assert!(
            matches!(err, BackendError::UnexpectedExit { .. }),
            "got: {err:?}"
        );
    }

    #[tokio::test]
    async fn handshake_malformed_frame_fails_cleanly() {
        let script = r#"
read line
echo 'this is not json'
"#;
        let mut client = BackendClient::spawn_script(script).await.unwrap();
        let err = client.handshake().await.expect_err("must fail");
        assert!(matches!(err, BackendError::Handshake(_)), "got: {err:?}");
        client.kill().await;
    }

    // --- send/read framing -----------------------------------------------------

    #[tokio::test]
    async fn send_raw_and_read_line_roundtrip_multiple_frames() {
        // Mock echoes every line back prefixed so framing is observable.
        let script = r#"
while read line; do
  echo "ack:$line"
done
"#;
        let mut client = BackendClient::spawn_script(script).await.unwrap();
        client.send_raw("frame-one").await.unwrap();
        client.send_raw("frame-two").await.unwrap();

        assert_eq!(
            client.read_line().await.unwrap().as_deref(),
            Some("ack:frame-one")
        );
        assert_eq!(
            client.read_line().await.unwrap().as_deref(),
            Some("ack:frame-two")
        );

        // EOF follows once the mock's stdin closes; `client` drops here and
        // kill_on_drop reaps the child.
    }

    #[tokio::test]
    async fn read_line_returns_none_on_clean_eof() {
        // Mock prints nothing and exits as soon as its stdin closes.
        let script = "exit 0";
        let mut client = BackendClient::spawn_script(script).await.unwrap();
        // Give the mock a beat to exit, then read: pipe is open but writer is
        // gone -> clean EOF -> None.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(client.read_line().await.unwrap(), None);
        // `client` drops here; kill_on_drop reaps the exited child.
    }

    // --- shutdown ------------------------------------------------------------

    #[tokio::test]
    async fn shutdown_graceful_exit_zero() {
        // Mock waits for one line then exits 0, like the real backend on
        // a `shutdown` frame.
        let script = "read line; exit 0";
        let mut client = BackendClient::spawn_script(script).await.unwrap();
        client.shutdown().await.expect("graceful shutdown");
    }

    #[tokio::test]
    async fn shutdown_timeout_kills_stubborn_child() {
        // Mock ignores stdin entirely and never exits on its own.
        let script = r#"
read line
while true; do sleep 1; done
"#;
        let mut client = BackendClient::spawn_script(script).await.unwrap();
        let err = client
            .shutdown_with_timeout(Duration::from_millis(300))
            .await
            .expect_err("stubborn child must be killed and reported");
        assert!(
            matches!(err, BackendError::UnexpectedExit { status } if status.0 == -9),
            "got: {err:?}"
        );
    }

    #[tokio::test]
    async fn shutdown_after_child_death_surfaces_exit_status() {
        // Mock exits 3 on the first line: broken-pipe path + unclean status.
        let script = "read line; exit 3";
        let mut client = BackendClient::spawn_script(script).await.unwrap();
        let err = client.shutdown().await.expect_err("exit code 3 is unclean");
        assert!(
            matches!(err, BackendError::UnexpectedExit { status } if status.0 == 3),
            "got: {err:?}"
        );
    }

    // stderr capture ------------------------------

    // Pure splitting rules (no pipe needed).

    #[test]
    fn drain_complete_lines_splits_and_keeps_partial() {
        let mut buf = b"one\ntwo\nthr".to_vec();
        let lines = drain_complete_lines(&mut buf);
        assert_eq!(lines, ["one".to_owned(), "two".to_owned()]);
        assert_eq!(buf, b"thr", "partial line stays buffered");

        // The remainder completes on the NEXT chunk (chunky reads):
        buf.extend_from_slice(b"ee\nfour");
        let lines = drain_complete_lines(&mut buf);
        assert_eq!(lines, ["three".to_owned()]);
        assert_eq!(buf, b"four");
    }

    #[test]
    fn clean_line_strips_crlf_and_handles_empty_and_bad_utf8() {
        assert_eq!(clean_line(b"abc\r\n"), "abc");
        assert_eq!(clean_line(b"abc\n"), "abc");
        assert_eq!(clean_line(b"abc"), "abc");
        assert_eq!(clean_line(b"\r\n"), "", "empty lines stay verbatim");
        assert_eq!(clean_line(&[0xff, b'a']), "\u{fffd}a", "lossy UTF-8");
    }

    /// End-to-end through a real spawned process: stderr lands in the diag
    /// ring verbatim (complete line + EOF-flushed partial) and the `[client]`
    /// spawn lifecycle event is stamped. Assertions are CONTAINS-based — the
    /// global buffer is process state shared with other concurrent tests.
    #[tokio::test]
    async fn stderr_lines_land_in_diag_ring_buffer() {
        let marker = format!(
            "diag-marker-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        // The script writes to stderr, then BLOCKS on `read` so the child
        // cannot die (and close the pipe) before its writes land.
        let script =
            format!("echo out-stdout; echo '{marker}' >&2; printf 'partial-tail' >&2; read line");
        let mut client = BackendClient::spawn_script(&script).await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await; // writes settle
        client.kill().await; // stderr EOF → capture task flushes and exits
        // Give the background capture task a beat to drain and append.
        tokio::time::sleep(Duration::from_millis(300)).await;

        let snap = diag::snapshot();
        assert!(
            snap.iter().any(|l| l.text == *marker),
            "stderr line captured verbatim"
        );
        assert!(
            snap.iter().any(|l| l.text == "partial-tail"),
            "trailing partial line flushed as a final line at EOF"
        );
        assert!(
            snap.iter()
                .any(|l| l.text.starts_with("[client] spawn `/bin/sh`")),
            "spawn lifecycle event stamped with the [client] prefix"
        );
    }

    #[tokio::test]
    async fn handshake_outcome_lands_in_diag_stream() {
        // Success path.
        let script = r#"
read line
echo '{"type":"ready","protocol_version":1,"server":{"name":"chibi","version":"1.0.0"}}'
"#;
        let mut client = BackendClient::spawn_script(script).await.unwrap();
        client.handshake().await.expect("handshake ok");
        client.kill().await;
        let snap = diag::snapshot();
        assert!(
            snap.iter()
                .any(|l| l.text.starts_with("[client] handshake ok (protocol v1)")),
            "ok handshake stamped: {:?}",
            snap.last()
        );

        // Failure path.
        let mut client = BackendClient::spawn_script("read line; exit 7")
            .await
            .unwrap();
        assert!(client.handshake().await.is_err());
        let snap = diag::snapshot();
        assert!(
            snap.iter()
                .any(|l| l.text.starts_with("[client] handshake failed")),
            "failed handshake stamped"
        );
    }
}
