//! Where bridge events go (`EventSink`) and the deterministic wire thread id.

use std::sync::{Arc, Mutex};

use serde_json::Value;

// ---------------------------------------------------------------------------
// Event sink
// ---------------------------------------------------------------------------

/// Where bridge events go. Production wraps the Tauri `AppHandle`
/// ([`TauriEventSink`]); integration tests record them — the names and
/// payload shapes are identical either way, so a green test proves the
/// wire contract the webview will see.
pub trait EventSink: Send + Sync {
    fn emit(&self, event: &str, payload: Value);
}

/// Production sink: one Tauri event per bridge event, payload as-is.
pub struct TauriEventSink {
    pub app: tauri::AppHandle,
}

impl EventSink for TauriEventSink {
    fn emit(&self, event: &str, payload: Value) {
        use tauri::Emitter;
        if let Err(e) = self.app.emit(event, payload) {
            chibi_client::diag::append_client_event(format!("emit {event} failed: {e}"));
        }
    }
}

/// In-memory sink used by the unit and integration tests (and available to any
/// future headless consumer): it records `(event, payload)` pairs in emission
/// order, so a green test proves the wire contract the webview will see
/// without a webview, a process or a filesystem.
#[derive(Clone, Default)]
pub struct RecordingSink {
    /// Shared buffer: clones record into the same log, so a test can hand one
    /// clone to the bridge and keep another to read from.
    events: Arc<Mutex<Vec<(String, Value)>>>,
}

impl RecordingSink {
    pub fn new() -> Self {
        Self::default()
    }

    /// Snapshot of everything emitted so far, in order.
    pub fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
    }

    /// Payloads of one event name, in emission order.
    pub fn payloads(&self, event: &str) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == event)
            .map(|(_, payload)| payload.clone())
            .collect()
    }

    /// Number of emissions recorded so far.
    pub fn len(&self) -> usize {
        self.events.lock().unwrap().len()
    }

    /// Whether nothing was emitted yet.
    pub fn is_empty(&self) -> bool {
        self.events.lock().unwrap().is_empty()
    }

    pub fn clear(&self) {
        self.events.lock().unwrap().clear();
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_owned(), payload));
    }
}

// ---------------------------------------------------------------------------
// Wire thread id (section 9.6)
// ---------------------------------------------------------------------------

/// Deterministic, always-non-negative i64 form of a thread's stable UUID for
/// the protocol's `thread_id: integer` field. Same construction as
/// chibi-tui's `live::wire_thread_id` (masked `DefaultHasher` finish), so
/// the UUID → wire id mapping stays stable across clients and restarts.
pub fn wire_thread_id(thread_uuid: &str) -> i64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    thread_uuid.hash(&mut hasher);
    // Mask off the sign bit so the result fits the Python backend's
    // `thread_id >= 0` validation constraint.
    (hasher.finish() & 0x7FFF_FFFF_FFFF_FFFF) as i64
}
