use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use chibi_protocol::{
    ClientCapabilities, ClientInfo, ClientMessage, ErrorCode, ProtocolVersion, ServerMessage,
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::time;

use crate::diag_sink::{DiagLogSink, SharedDiagSink};

use super::io::{ReapHandle, capture_stderr};
use super::{
    BackendClient, BackendError, CLIENT_NAME, ExitStatusDisplay, Ready, SHUTDOWN_TIMEOUT,
    SPAWN_DEATH_GRACE,
};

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
    pub(super) async fn spawn_command(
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
    pub(super) async fn spawn_script(script: &str) -> Result<Self, BackendError> {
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
    pub(super) fn initialize_message() -> ClientMessage {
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

/// Production spawn argv: `<program> stdio --tui --workspace <root>`, where
/// `<program>` comes from `CHIBI_BACKEND_BIN` (fallback `"chibi"`).
pub(super) fn default_argv() -> Vec<std::ffi::OsString> {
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
