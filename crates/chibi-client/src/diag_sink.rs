//! Injected diagnostics seam (design-doc section 2.2).
//!
//! [`crate::backend_client`] and [`crate::request_pipeline`] never call the
//! diagnostics ring buffer directly: they write through a [`DiagSink`] that is
//! injected at construction. The default implementation
//! ([`DiagLogSink`]) forwards into the crate-global [`crate::diag`] ring
//! buffer; a future shell layer (src-tauri) can substitute its own sink
//! without touching the transport code. This replaces chibi-tui's hard-coded
//! TUI-side diag dependency so the transport stays log-agnostic.

use std::sync::Arc;

use crate::diag;

/// Where transport-layer diagnostics go. `append_line` receives verbatim
/// lines (backend stderr); `append_event` receives client-side lifecycle
/// events (spawn, handshake ok/fail, reconnect, pipe closed).
///
/// Implementations must be cheap and non-blocking: they are called from the
/// protocol path (reader loop, actor) and from background stderr pump tasks,
/// so a slow sink would stall request handling.
pub trait DiagSink: Send + Sync {
    /// Append one verbatim line (already split by the caller).
    fn append_line(&self, line: String);

    /// Append one client-side lifecycle event.
    fn append_event(&self, event: String);
}

/// Default sink: forwards to the crate-global diagnostics ring buffer
/// ([`diag::append`] / [`diag::append_client_event`]).
pub struct DiagLogSink;

impl DiagSink for DiagLogSink {
    fn append_line(&self, line: String) {
        diag::append(line);
    }

    fn append_event(&self, event: String) {
        diag::append_client_event(event);
    }
}

/// Shared sink handle used across spawn/pipeline plumbing.
pub(crate) type SharedDiagSink = Arc<dyn DiagSink>;

#[cfg(test)]
mod tests {
    use super::*;

    /// Recording sink for tests: collects lines and events in order.
    struct RecordingSink {
        lines: std::sync::Mutex<Vec<String>>,
        events: std::sync::Mutex<Vec<String>>,
    }

    impl DiagSink for RecordingSink {
        fn append_line(&self, line: String) {
            self.lines.lock().unwrap().push(line);
        }

        fn append_event(&self, event: String) {
            self.events.lock().unwrap().push(event);
        }
    }

    #[test]
    fn default_sink_forwards_into_the_global_ring() {
        let marker = format!(
            "diag-sink-marker-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let sink = DiagLogSink;
        sink.append_line(marker.clone());
        let snap = diag::snapshot();
        assert!(
            snap.iter().any(|l| l.text == marker),
            "verbatim line must land in the global ring"
        );
    }

    #[test]
    fn recording_sink_keeps_lines_and_events_apart() {
        let sink = RecordingSink {
            lines: std::sync::Mutex::new(Vec::new()),
            events: std::sync::Mutex::new(Vec::new()),
        };
        sink.append_line("stderr noise".to_owned());
        sink.append_event("handshake ok".to_owned());
        assert_eq!(sink.lines.lock().unwrap().as_slice(), ["stderr noise"]);
        assert_eq!(sink.events.lock().unwrap().as_slice(), ["handshake ok"]);
    }
}
