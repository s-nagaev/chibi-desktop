//! Connection state, bridge configuration and the shared request/thread tables.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde_json::json;

use super::events::{EventSink, wire_thread_id};
use super::util::no_nulls;
use super::wire::ReadyInfo;
use super::{EVENT_CONNECTION, connection};

#[cfg(doc)]
use chibi_client::backend::MockBackend;

/// Snapshot of the connection state machine (section 3.4) for the sidebar
/// status dot / topbar pill.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionState {
    pub state: String,
    pub detail: Option<String>,
    pub mock: bool,
}

/// Synchronously queryable bridge state (events emitted before the webview
/// attached are recoverable through `get_connection_state`/`get_ready_info`).
#[derive(Clone, Debug)]
pub struct PublicState {
    pub connection: ConnectionState,
    pub ready: Option<ReadyInfo>,
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/// Which backend source the bridge drives.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BridgeMode {
    /// Real `chibi stdio --tui` child process via `RequestPipeline`.
    Live,
    /// [`MockBackend`] canned replies (section 3.5): every screen is
    /// developable with no backend installed.
    Mock,
}

/// Launch-time bridge configuration.
#[derive(Clone, Debug)]
pub struct BridgeConfig {
    pub mode: BridgeMode,
    pub workspace_root: PathBuf,
    /// Stall advisory threshold (section 9.1): no status/delta/agent_event
    /// frame for this long while a request is in flight emits the stalled
    /// connection event. Warning only, never an auto-cancel.
    pub stall_timeout: Duration,
    /// Extra argv appended after the resolved program's `stdio --tui` argv
    /// (live mode only). Empty in production: this is the seam that lets the
    /// integration tests drive the vendored `fake_backend.py`'s behavior flags
    /// (`--with-deltas`, `--result-delay`, …) through the real bridge.
    pub extra_args: Vec<String>,
    /// Bounded auto-retry budget on unexpected backend death (section 9.3):
    /// how many reconnect attempts the bridge makes before it settles on
    /// `disconnected`. `0` disables auto-retry (manual reconnect only).
    pub max_auto_retries: u32,
    /// Exponential-backoff base of the auto-retry: attempt N waits
    /// `retry_backoff * 2^(N-1)`.
    pub retry_backoff: Duration,
}

impl BridgeConfig {
    /// Section 9.1 default: 30 s of silence before the stalled advisory.
    pub const DEFAULT_STALL_TIMEOUT: Duration = Duration::from_secs(30);
    /// Section 9.3 default: a few attempts, then settle on `disconnected`.
    pub const DEFAULT_MAX_AUTO_RETRIES: u32 = 3;
    /// Section 9.3 default backoff base: 0.5 s, 1 s, 2 s for the three
    /// default attempts. Long enough not to hammer a crashing child, short
    /// enough that an adapter restart heals within a couple of seconds.
    pub const DEFAULT_RETRY_BACKOFF: Duration = Duration::from_millis(500);

    pub fn new(mode: BridgeMode, workspace_root: impl Into<PathBuf>) -> Self {
        Self {
            mode,
            workspace_root: workspace_root.into(),
            stall_timeout: Self::DEFAULT_STALL_TIMEOUT,
            extra_args: Vec::new(),
            max_auto_retries: Self::DEFAULT_MAX_AUTO_RETRIES,
            retry_backoff: Self::DEFAULT_RETRY_BACKOFF,
        }
    }

    /// [`BridgeConfig::new`] with a stall threshold (section 9.1: configurable).
    pub fn with_stall_timeout(mut self, stall_timeout: Duration) -> Self {
        self.stall_timeout = stall_timeout;
        self
    }

    /// [`BridgeConfig::new`] with an auto-retry budget and backoff base
    /// (section 9.3: bounded, and small values keep the tests fast).
    pub fn with_auto_retry(mut self, max_auto_retries: u32, retry_backoff: Duration) -> Self {
        self.max_auto_retries = max_auto_retries;
        self.retry_backoff = retry_backoff;
        self
    }

    /// [`BridgeConfig::new`] with extra backend argv (test seam, see the field).
    pub fn with_extra_args(mut self, extra_args: Vec<String>) -> Self {
        self.extra_args = extra_args;
        self
    }
}

// ---------------------------------------------------------------------------
// Shared tables
// ---------------------------------------------------------------------------

/// Stall-tracker state for one in-flight request.
pub(crate) struct Activity {
    pub(crate) last_activity: Instant,
    pub(crate) stalled: bool,
}

/// The request/thread correlation state shared by the actor, the session
/// pumps and the stall ticker. Every lock is held only for one map
/// operation, so pumps can never block the actor.
pub(crate) struct Tables {
    /// request_id → thread UUID (filled at submit time, section 3.1).
    threads: Mutex<HashMap<String, String>>,
    /// wire thread id (masked hash) → thread UUID; the reverse direction
    /// for delta/message/cwd frames that carry the wire form.
    pub(crate) wire: Mutex<HashMap<i64, String>>,
    /// request_id → stall-tracker entry; presence means in-flight.
    pub(crate) activity: Mutex<HashMap<String, Activity>>,
    /// The actor's connection snapshot. The pumps read it to report the real
    /// current state when a stale stalled advisory clears: the bridge never
    /// hardcodes `connected` into a clearing event.
    public: Arc<RwLock<PublicState>>,
}

impl Default for Tables {
    /// Tables with a private snapshot in the initial `connecting` state:
    /// what the pump unit tests need, since they never run the connection
    /// state machine.
    fn default() -> Self {
        Self::new(Arc::new(RwLock::new(PublicState {
            connection: ConnectionState {
                state: connection::CONNECTING.to_owned(),
                detail: None,
                mock: false,
            },
            ready: None,
        })))
    }
}

impl Tables {
    pub(crate) fn new(public: Arc<RwLock<PublicState>>) -> Self {
        Self {
            threads: Mutex::new(HashMap::new()),
            wire: Mutex::new(HashMap::new()),
            activity: Mutex::new(HashMap::new()),
            public,
        }
    }

    /// The connection state the actor last published.
    fn connection_snapshot(&self) -> ConnectionState {
        self.public.read().unwrap().connection.clone()
    }

    pub(crate) fn register(&self, request_id: &str, thread_id: &str) {
        let wire = wire_thread_id(thread_id);
        self.threads
            .lock()
            .unwrap()
            .insert(request_id.to_owned(), thread_id.to_owned());
        self.wire.lock().unwrap().insert(wire, thread_id.to_owned());
        self.activity.lock().unwrap().insert(
            request_id.to_owned(),
            Activity {
                last_activity: Instant::now(),
                stalled: false,
            },
        );
    }

    /// Forget a request entirely (send failure, terminal reached). Returns
    /// `true` when the request was still under a stalled advisory, so the
    /// caller can clear it in the UI.
    fn finish_request(&self, request_id: &str) -> bool {
        self.activity
            .lock()
            .unwrap()
            .remove(request_id)
            .is_some_and(|entry| entry.stalled)
    }

    /// Drop the thread mapping too (used when a send never reached the wire).
    pub(crate) fn forget_request(&self, request_id: &str) {
        self.activity.lock().unwrap().remove(request_id);
        self.threads.lock().unwrap().remove(request_id);
    }

    /// A status/delta/agent_event frame arrived: refresh the stall clock.
    /// Returns `true` when this clears a previously-emitted stalled advisory.
    pub(crate) fn note_activity(&self, request_id: &str) -> bool {
        let mut guard = self.activity.lock().unwrap();
        let Some(entry) = guard.get_mut(request_id) else {
            return false;
        };
        entry.last_activity = Instant::now();
        std::mem::replace(&mut entry.stalled, false)
    }

    pub(crate) fn thread_of(&self, request_id: &str) -> Option<String> {
        self.threads.lock().unwrap().get(request_id).cloned()
    }

    pub(crate) fn thread_by_wire(&self, wire_thread_id: i64) -> Option<String> {
        self.wire.lock().unwrap().get(&wire_thread_id).cloned()
    }

    /// Session teardown (disconnect/reconnect/shutdown): every mapping of
    /// the dead connection becomes unusable at once.
    pub(crate) fn clear(&self) {
        self.threads.lock().unwrap().clear();
        self.wire.lock().unwrap().clear();
        self.activity.lock().unwrap().clear();
    }
}

/// End a stalled advisory in the UI: the connection store is last-event-wins,
/// so without this event the status pill would keep showing `stalled` forever
/// after the request resumed or ended. The event carries the connection state
/// the actor last published, never a hardcoded `connected`: a request waking
/// up on a dead connection must report the dead connection.
pub(crate) fn clear_stalled_advisory(sink: &dyn EventSink, tables: &Tables) {
    let snapshot = tables.connection_snapshot();
    sink.emit(
        EVENT_CONNECTION,
        no_nulls(json!({
            "state": snapshot.state,
            "detail": snapshot.detail,
        })),
    );
}

/// Retire an in-flight request; if it was under a stalled advisory, clear it
/// in the UI with the real connection state.
pub(crate) fn end_request(sink: &dyn EventSink, tables: &Tables, request_id: &str) {
    if tables.finish_request(request_id) {
        clear_stalled_advisory(sink, tables);
    }
}
