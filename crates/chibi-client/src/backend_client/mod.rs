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

mod io;
mod spawn;
#[cfg(test)]
mod tests;

pub(crate) use io::ReapHandle;
pub(crate) use spawn::spawn_argv;

use std::path::PathBuf;
use std::time::Duration;

use chibi_protocol::{Capabilities, ErrorCode, ProtocolVersion, ServerInfo};
use tokio::io::BufReader;
use tokio::process::{Child, ChildStdin, ChildStdout};

use crate::diag_sink::SharedDiagSink;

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
