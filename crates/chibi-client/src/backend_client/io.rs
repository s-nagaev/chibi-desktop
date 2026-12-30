use std::time::Duration;

use tokio::process::Child;
use tokio::time;

use crate::diag_sink::SharedDiagSink;

use super::{BackendError, ExitStatusDisplay};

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
pub(super) async fn capture_stderr<R>(mut stderr: R, diag: SharedDiagSink)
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
pub(super) fn drain_complete_lines(pending: &mut Vec<u8>) -> Vec<String> {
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
pub(super) fn clean_line(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes)
        .trim_end_matches('\n')
        .trim_end_matches('\r')
        .to_owned()
}

/// Ownership of the still-running child process after
/// [`BackendClient::into_parts`]; the only remaining way to kill/reap it.
pub(crate) struct ReapHandle {
    pub(super) child: Child,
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
