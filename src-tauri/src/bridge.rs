//! The event bridge (design-doc section 3): the ONLY layer between the
//! frontend and the backend process. The frontend consumes `backend://*`
//! Tauri events and invokes commands; the child process, its pipes, the
//! installer and the dotenv file live entirely behind this module.
//!
//! Architecture (mirrors chibi-tui's `live.rs` glue, reshaped for the
//! desktop):
//!
//! * one actor task owns the connection state: a `RequestPipeline` (live
//!   mode) or a `MockBackend` session (mock mode, `--mock` dev flag,
//!   section 3.5), the `request_id → thread UUID` annotation table and the
//!   reverse wire-id map, filled at submit time so every forwarded event
//!   carries the frontend thread id;
//! * session-scoped pumps subscribe to the pipeline broadcasts BEFORE any
//!   request can be sent (the subscribe-before-send rule of the TUI glue,
//!   made structural), translating each update into its `backend://*`
//!   event;
//! * a per-request glue task awaits the terminal outcome and forwards
//!   exactly one `backend://result` / `backend://error` event;
//! * a stall ticker (section 9.1) watches in-flight requests: N seconds
//!   without a status/delta/agent_event frame emit a
//!   `backend://connection` stalled advisory (warning only — silence is
//!   legal during long tool runs, the user's choices stay cancel or wait);
//! * the link-lost signal (section 9.4): the pipeline's death broadcast
//!   flips the connection state machine to `disconnected` and clears the
//!   session (in-flight requests resolve as lost through the same
//!   broken-pipe path that fails their oneshots), then a bounded auto-retry
//!   (section 9.3) reconnects with exponential backoff, reporting every
//!   attempt as a `backend://connection` event whose string `detail` carries
//!   the attempt number and the delay;
//! * the per-request deadline (section 9.1) stays opt-in per request
//!   ([`Bridge::send_request_with_deadline`]): with no deadline a slow
//!   request is never cut off.
//!
//! Reconnects always go through a fresh `RequestPipeline::connect_with_bin_dir`
//! (section 9.3: app-level fresh connect, not the pipeline-level actor
//! respawn), which preserves the §5.2 PATH prepend and re-establishes the
//! whole session — re-handshake, refreshed advertised commands, fresh pumps
//! subscribed to the new pipeline's broadcasts — on every connect, the fix
//! over the TUI's reconnect path.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use chibi_client::backend::{BackendEvent, MockBackend};
use chibi_client::backend_client::BackendError;
use chibi_client::request_pipeline::{RequestArgs, RequestPipeline};
use chibi_protocol::{AgentEventKind, ErrorCode, ServerMessage, StatusState, Usage};
use serde_json::{Map, Value, json};
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio::task::JoinHandle;

// ---------------------------------------------------------------------------
// Event names and connection states (design-doc sections 3.2/3.4)
// ---------------------------------------------------------------------------

/// Handshake result: advertised slash commands + server identity.
pub const EVENT_READY: &str = "backend://ready";
/// Coarse request lifecycle (`queued` / `running`), thread-annotated.
pub const EVENT_STATUS: &str = "backend://status";
/// Live streaming text chunk (non-terminal).
pub const EVENT_DELTA: &str = "backend://delta";
/// Terminal success: the authoritative answer for one request.
pub const EVENT_RESULT: &str = "backend://result";
/// Terminal failure for one request (incl. `code: "cancelled"`).
pub const EVENT_ERROR: &str = "backend://error";
/// Backend-level global error (`request_id: null` frames, section 9.4).
pub const EVENT_BACKEND_ERROR: &str = "backend://backend_error";
/// Out-of-band background continuation answer.
pub const EVENT_MESSAGE: &str = "backend://message";
/// Mid-turn subagent progress.
pub const EVENT_AGENT_EVENT: &str = "backend://agent_event";
/// Foreground tool-call lifecycle (start/end), thread-annotated.
pub const EVENT_TOOL_EVENT: &str = "backend://tool_event";
/// Effective working directory update for a thread.
pub const EVENT_CWD_UPDATE: &str = "backend://cwd_update";
/// Agent-initiated thread rename (`thread_renamed` frame, section 8.4).
pub const EVENT_THREAD_RENAMED: &str = "backend://thread_renamed";
/// The `show_file` tool asked the client to display an existing file
/// (`show_file` frame, opt-in via the `file_viewer` capability).
pub const EVENT_SHOW_FILE: &str = "backend://show_file";
/// Structured model catalog (answer to a `models` request).
pub const EVENT_MODELS: &str = "backend://models";
/// Live-push media attachment (interactive `request_id` or background
/// `request_id: null` shape, routed per thread).
pub const EVENT_ATTACHMENT: &str = "backend://attachment";
/// Connection state machine + stalled advisory.
pub const EVENT_CONNECTION: &str = "backend://connection";

/// Connection states carried by [`EVENT_CONNECTION`] (section 3.4), plus the
/// bridge-side `stalled` advisory (section 9.1: silence while a request
/// runs is legal, so the event only warns — no auto-cancel).
pub mod connection {
    pub const CONNECTING: &str = "connecting";
    pub const CONNECTED: &str = "connected";
    pub const DISCONNECTED: &str = "disconnected";
    pub const RECONNECTING: &str = "reconnecting";
    /// Advisory only: the request looks stalled, the user keeps cancel/wait.
    pub const STALLED: &str = "stalled";
}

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

// ---------------------------------------------------------------------------
// Wire payload types (camelCase, converted once here — section 3.2)
// ---------------------------------------------------------------------------

/// `send_request` arguments (design-doc section 3.3): the frontend's flat
/// invoke shape. `workspace_root` travels in every request frame; editor
/// context is optional (desktop v1 sends `null`s, same as the TUI today).
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendRequestSpec {
    pub prompt: String,
    pub thread_id: String,
    #[serde(default)]
    pub workspace_root: Option<String>,
    #[serde(default)]
    pub editor_context: Option<EditorContext>,
    /// Per-request model override (the model selector's value, in the id space
    /// the `backend://models` catalog reports). `None` leaves the thread's own
    /// model in place; the field is then omitted from the request frame.
    #[serde(default)]
    pub model: Option<String>,
    /// User uploads registered for this turn (media capability): the files
    /// must already sit in the backend uploads directory (the composer's
    /// `stage_upload` copied them); the backend validates every path on
    /// receipt. Omitted when empty, keeping the pre-media wire shape.
    #[serde(default)]
    pub attachments: Option<Vec<RequestAttachmentSpec>>,
}

/// Frontend's camelCase shape of one registered upload (`SendRequestSpec`
/// `attachments` entry); mirrored one-to-one onto the protocol's
/// `RequestAttachment` (snake_case) when the request frame is built.
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestAttachmentSpec {
    /// Absolute path of the copied upload inside the backend uploads dir.
    pub path: String,
    /// Original filename, kept as metadata only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    /// Known MIME type hint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    /// File size in bytes, as the desktop measured it at copy time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// Marks a downscaled describe-copy of an oversized image (media vision).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub describe_copy: Option<bool>,
}

impl From<RequestAttachmentSpec> for chibi_protocol::RequestAttachment {
    fn from(spec: RequestAttachmentSpec) -> Self {
        Self {
            path: spec.path,
            filename: spec.filename,
            mime_type: spec.mime_type,
            size: spec.size,
            describe_copy: spec.describe_copy,
        }
    }
}

/// Optional editor context attached to a request (validated client-side;
/// server-side validation is weak, research gap #13).
#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorContext {
    pub active_file: Option<String>,
    pub language_id: Option<String>,
    pub cursor_position: Option<CursorWire>,
    pub selection: Option<SelectionWire>,
}

/// Wire form of the zero-based cursor position (camelCase for the frontend).
#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorWire {
    pub line: u64,
    pub character: u64,
}

/// Wire form of the zero-based half-open selection range.
#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionWire {
    pub start_line: u64,
    pub end_line: u64,
    pub text: String,
}

/// Handshake info exposed to the frontend (`backend://ready` payload shape
/// plus the synchronous `get_ready_info` query).
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyInfo {
    pub server_version: Option<String>,
    pub protocol_version: u64,
    pub commands: Vec<String>,
    /// `capabilities.models` of the handshake: whether the backend answers a
    /// `models` request. The model selector reads it and stays disabled when
    /// it is false, instead of invoking `list_models` against a backend that
    /// would only reject the frame.
    pub models: bool,
    /// Subagent event stream. The ready frame itself carries no server-side
    /// `subagents` flag (the Python backend's ready capabilities are just
    /// `commands` + `models`); the opt-in runs the other way: this bridge
    /// declares `subagents: true` in its initialize frame
    /// (backend_client.rs) and the backend then delivers mid-turn
    /// `agent_event` frames. A backend without subagent support ignores the
    /// flag and simply never emits frames, so this reports the bridge-side
    /// opt-in and the frontend uses it as the panel's gate.
    pub subagents: bool,
    /// Foreground tool-call stream (`backend://tool_event`). Mirror of
    /// [`ReadyInfo::subagents`] for the `tool_events` opt-in: the bridge
    /// declares `tool_events: true` in its initialize frame and the backend
    /// then delivers `tool_event` start/end frames. Reported as the
    /// bridge-side opt-in (an older backend ignores the flag and emits
    /// nothing); the frontend gates the tool-call UI on it.
    pub tool_events: bool,
    /// Media feature pair (`backend://attachment` live pushes and the
    /// `get_attachments` history command). Unlike the flags above this is a
    /// SERVER-side advertisement: the backend's ready frame carries
    /// `capabilities.media` and an older backend omits it (parses as
    /// `false`), so the frontend gates the composer's upload affordance on
    /// it instead of sending `get_attachments` frames the backend would
    /// reject with `unknown_message`.
    pub media: bool,
}

/// One entry of the model catalog, in the frontend's camelCase wire shape.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelWire {
    /// The model id a `send_request` selects (the protocol's `name`).
    pub name: String,
    pub provider: String,
    pub display_name: String,
    /// The model the requesting thread currently uses.
    pub active: bool,
    pub image_generation: bool,
}

/// Account-level default chat selection (`null` when no chat provider is
/// configured).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultModelWire {
    pub provider: String,
    pub model: String,
}

/// The structured model catalog: the `list_models` answer and the
/// `backend://models` payload (`models` in listing order, `default` for a
/// fresh thread).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsCatalog {
    pub models: Vec<ModelWire>,
    pub default: Option<DefaultModelWire>,
}

impl From<chibi_client::request_pipeline::ModelsResultUpdate> for ModelsCatalog {
    fn from(update: chibi_client::request_pipeline::ModelsResultUpdate) -> Self {
        Self {
            models: update
                .models
                .into_iter()
                .map(|entry| ModelWire {
                    name: entry.name,
                    provider: entry.provider,
                    display_name: entry.display_name,
                    active: entry.active,
                    image_generation: entry.image_generation,
                })
                .collect(),
            default: update.default.map(|default| DefaultModelWire {
                provider: default.provider,
                model: default.model,
            }),
        }
    }
}

/// One media attachment in the frontend's camelCase wire shape: the body of
/// a `backend://attachment` event and one entry of the `get_attachments`
/// answer. Mirrors `chibi_protocol::Attachment` (the backend's wire shape is
/// snake_case; the bridge normalizes, like every other payload).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentWire {
    /// Owning request id; `null` for scheduled/background turns (absent on
    /// the event payload via `no_nulls`).
    pub request_id: Option<String>,
    /// Local thread UUID the media belongs to (annotated by the pump).
    pub thread_id: Option<String>,
    /// Backend message id the metadata is persisted on (`null` on live v1
    /// pushes, present on history entries). The backend emits an integer
    /// (`Message.id: int`), so the wire type is a number.
    pub message_id: Option<u64>,
    /// Role of the owning message (history entries only).
    pub role: Option<String>,
    /// Presentation kind: image, video, audio or file.
    pub kind: String,
    pub mime_type: String,
    pub filename: String,
    pub size: u64,
    /// `file` (local storage path) or `url`.
    pub source: String,
    /// Path-or-url the bytes load from.
    pub payload: String,
    pub caption: Option<String>,
}

impl From<chibi_protocol::Attachment> for AttachmentWire {
    fn from(a: chibi_protocol::Attachment) -> Self {
        Self {
            request_id: a.request_id,
            thread_id: None,
            message_id: a.message_id,
            role: a.role,
            kind: match a.kind {
                chibi_protocol::AttachmentKind::Image => "image".to_owned(),
                chibi_protocol::AttachmentKind::Video => "video".to_owned(),
                chibi_protocol::AttachmentKind::Audio => "audio".to_owned(),
                chibi_protocol::AttachmentKind::File => "file".to_owned(),
            },
            mime_type: a.mime_type,
            filename: a.filename,
            size: a.size,
            source: match a.source {
                chibi_protocol::AttachmentSource::File => "file".to_owned(),
                chibi_protocol::AttachmentSource::Url => "url".to_owned(),
            },
            payload: a.payload,
            caption: a.caption,
        }
    }
}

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
struct Activity {
    last_activity: Instant,
    stalled: bool,
}

/// The request/thread correlation state shared by the actor, the session
/// pumps and the stall ticker. Every lock is held only for one map
/// operation, so pumps can never block the actor.
struct Tables {
    /// request_id → thread UUID (filled at submit time, section 3.1).
    threads: Mutex<HashMap<String, String>>,
    /// wire thread id (masked hash) → thread UUID; the reverse direction
    /// for delta/message/cwd frames that carry the wire form.
    wire: Mutex<HashMap<i64, String>>,
    /// request_id → stall-tracker entry; presence means in-flight.
    activity: Mutex<HashMap<String, Activity>>,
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
    fn new(public: Arc<RwLock<PublicState>>) -> Self {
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

    fn register(&self, request_id: &str, thread_id: &str) {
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
    fn forget_request(&self, request_id: &str) {
        self.activity.lock().unwrap().remove(request_id);
        self.threads.lock().unwrap().remove(request_id);
    }

    /// A status/delta/agent_event frame arrived: refresh the stall clock.
    /// Returns `true` when this clears a previously-emitted stalled advisory.
    fn note_activity(&self, request_id: &str) -> bool {
        let mut guard = self.activity.lock().unwrap();
        let Some(entry) = guard.get_mut(request_id) else {
            return false;
        };
        entry.last_activity = Instant::now();
        std::mem::replace(&mut entry.stalled, false)
    }

    fn thread_of(&self, request_id: &str) -> Option<String> {
        self.threads.lock().unwrap().get(request_id).cloned()
    }

    fn thread_by_wire(&self, wire_thread_id: i64) -> Option<String> {
        self.wire.lock().unwrap().get(&wire_thread_id).cloned()
    }

    /// Session teardown (disconnect/reconnect/shutdown): every mapping of
    /// the dead connection becomes unusable at once.
    fn clear(&self) {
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
fn clear_stalled_advisory(sink: &dyn EventSink, tables: &Tables) {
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
fn end_request(sink: &dyn EventSink, tables: &Tables, request_id: &str) {
    if tables.finish_request(request_id) {
        clear_stalled_advisory(sink, tables);
    }
}

// ---------------------------------------------------------------------------
// Model catalog (model selector)
// ---------------------------------------------------------------------------

/// How long `list_models` waits for the `models_result` it asked for. The
/// answer is a single frame from an already-connected backend, so this only
/// guards against a backend that accepts the frame and never answers; the
/// connection itself stays up either way.
const MODELS_ANSWER_TIMEOUT: Duration = Duration::from_secs(5);

/// Failure reported when the session's backend never advertised
/// `capabilities.models`: the frame is deliberately NOT sent.
const MODELS_UNSUPPORTED: &str = "backend does not advertise the models capability";

/// How long `get_attachments` waits for its `attachments_result`. Single
/// frame from an already-connected backend, same reasoning as
/// [`MODELS_ANSWER_TIMEOUT`].
const ATTACHMENTS_ANSWER_TIMEOUT: Duration = Duration::from_secs(5);

/// Failure reported when the session's backend never advertised
/// `capabilities.media`.
const MEDIA_UNSUPPORTED: &str = "backend does not advertise the media capability";

/// Wait for the `attachments_result` correlated to `request_id` on the
/// attachments-result broadcast, bounded by `timeout` (same contract as
/// [`await_models_answer`]).
async fn await_attachments_answer(
    rx: &mut broadcast::Receiver<chibi_client::request_pipeline::AttachmentsResultUpdate>,
    request_id: &str,
    thread_id: &str,
    timeout: Duration,
) -> Result<Vec<AttachmentWire>, String> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        match tokio::time::timeout_at(deadline, rx.recv()).await {
            Ok(Ok(update)) if update.request_id == request_id => {
                return Ok(update
                    .attachments
                    .into_iter()
                    .map(|a| {
                        let mut wire = AttachmentWire::from(a);
                        wire.thread_id = Some(thread_id.to_owned());
                        wire
                    })
                    .collect());
            }
            Ok(Ok(_)) => continue,
            Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(broadcast::error::RecvError::Closed)) => {
                return Err("attachments answer channel closed".to_owned());
            }
            Err(_elapsed) => {
                return Err(format!(
                    "timed out after {} ms waiting for the attachments answer",
                    timeout.as_millis()
                ));
            }
        }
    }
}

/// Event payload of one model catalog: `models` in listing order, `default`
/// for a fresh thread (`null`/absent when no chat provider is configured).
fn models_payload(catalog: &ModelsCatalog) -> Value {
    no_nulls(json!({
        "models": catalog.models,
        "default": catalog.default,
    }))
}

/// The canned `--mock` catalog: two entries with distinct providers, the first
/// one active, plus the account default the real backend would report.
fn mock_models_catalog() -> ModelsCatalog {
    ModelsCatalog {
        models: vec![
            ModelWire {
                name: "mock-chat".to_owned(),
                provider: "mock".to_owned(),
                display_name: "Mock Chat".to_owned(),
                active: true,
                image_generation: false,
            },
            ModelWire {
                name: "mock-vision".to_owned(),
                provider: "mock".to_owned(),
                display_name: "Mock Vision".to_owned(),
                active: false,
                image_generation: true,
            },
        ],
        default: Some(DefaultModelWire {
            provider: "mock".to_owned(),
            model: "mock-chat".to_owned(),
        }),
    }
}

/// Wait for the outcome of one `models` request, bounded by `timeout`. The
/// answer is the correlated outcome receiver the pipeline's `request_models`
/// handed back, so the backend's own `error` frame for this request (a
/// listing outage, say) resolves the wait immediately with the real error.
/// A receiver dropped unresolved (session torn down mid-wait) is reported as
/// a closed channel, and the deadline still wins over a backend that never
/// answers at all.
async fn await_models_answer(
    rx: oneshot::Receiver<chibi_client::request_pipeline::ModelsOutcome>,
    timeout: Duration,
) -> Result<ModelsCatalog, String> {
    let deadline = tokio::time::Instant::now() + timeout;
    match tokio::time::timeout_at(deadline, rx).await {
        Ok(Ok(Ok(update))) => Ok(ModelsCatalog::from(update)),
        Ok(Ok(Err(e))) => Err(e.to_string()),
        Ok(Err(_recv)) => Err("models answer channel closed".to_owned()),
        Err(_elapsed) => Err(format!(
            "timed out after {} ms waiting for the models answer",
            timeout.as_millis()
        )),
    }
}

// ---------------------------------------------------------------------------
// Bridge handle
// ---------------------------------------------------------------------------

/// Cloneable handle to the bridge actor.
#[derive(Clone)]
pub struct Bridge {
    cmd_tx: mpsc::Sender<BridgeCommand>,
    state: Arc<RwLock<PublicState>>,
}

/// Async command surface forwarded to the actor (plus the internal
/// link-lost notice from the live disconnect pump).
enum BridgeCommand {
    Send {
        /// Boxed: `SendRequestSpec` grew an attachments list and the command
        /// enum must not balloon the small control variants with it.
        spec: Box<SendRequestSpec>,
        /// Opt-in per-request hard deadline (section 9.1); `None` = no deadline.
        deadline: Option<Duration>,
        reply: oneshot::Sender<Result<String, String>>,
    },
    Cancel {
        request_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    GetCwd {
        thread_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    ListModels {
        thread_id: Option<String>,
        reply: oneshot::Sender<Result<ModelsCatalog, String>>,
    },
    GetAttachments {
        thread_id: String,
        reply: oneshot::Sender<Result<Vec<AttachmentWire>, String>>,
    },
    Shutdown {
        reply: oneshot::Sender<Result<(), String>>,
    },
    Reconnect {
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// Internal: the live reader died (sent by the disconnect pump). `session`
    /// names the session whose pump saw the death, so a notice that was
    /// already in flight while the bridge re-established a newer session
    /// cannot tear that newer session down.
    LinkLost { reason: String, session: u64 },
    /// Internal: one scheduled auto-retry tick (section 9.3). `generation`
    /// makes a stale timer harmless: teardown and manual actions bump the
    /// actor's generation, so a tick from a connection that is already gone
    /// is ignored instead of resurrecting a backend behind the user's back.
    AutoRetry { attempt: u32, generation: u64 },
}

impl Bridge {
    /// Launch the bridge actor. Must be called inside a tokio runtime (the
    /// Tauri async runtime in production, `#[tokio::test]` in tests). The
    /// first connect runs in the actor; its outcome surfaces as
    /// `backend://connection` + `backend://ready` events.
    pub fn launch(config: BridgeConfig, sink: Arc<dyn EventSink>) -> Self {
        let (cmd_tx, cmd_rx) = mpsc::channel(64);
        let state = Arc::new(RwLock::new(PublicState {
            connection: ConnectionState {
                state: connection::CONNECTING.to_owned(),
                detail: None,
                mock: config.mode == BridgeMode::Mock,
            },
            ready: None,
        }));
        let tables = Arc::new(Tables::new(Arc::clone(&state)));
        tokio::spawn(run_actor(Actor {
            mode: config.mode,
            stall_timeout: config.stall_timeout,
            workspace_root: config.workspace_root,
            extra_args: config.extra_args,
            max_auto_retries: config.max_auto_retries,
            retry_backoff: config.retry_backoff,
            auto_retry_attempt: 0,
            generation: 0,
            session_seq: 0,
            retry_timer: None,
            sink,
            public: Arc::clone(&state),
            tables,
            live: None,
            mock: None,
            self_tx: cmd_tx.clone(),
            cmd_rx,
        }));
        Self { cmd_tx, state }
    }

    /// Submit a prompt; returns the minted request UUID immediately. The
    /// outcome arrives as `backend://result` / `backend://error` events.
    /// No deadline (section 9.1 default): a slow request is never cut off.
    pub async fn send_request(&self, spec: SendRequestSpec) -> Result<String, String> {
        self.send_request_with_deadline(spec, None).await
    }

    /// [`Bridge::send_request`] with an opt-in per-request hard deadline
    /// (section 9.1). `None` is the default and identical to
    /// [`Bridge::send_request`]; `Some(limit)` bounds the wait for the
    /// terminal frame, and an expired deadline arrives as a
    /// `backend://error` with code `deadline_exceeded` while the request is
    /// best-effort cancelled. The connection itself stays up: a deadline is
    /// not a transport failure.
    pub async fn send_request_with_deadline(
        &self,
        spec: SendRequestSpec,
        deadline: Option<Duration>,
    ) -> Result<String, String> {
        self.roundtrip(|reply| BridgeCommand::Send {
            spec: Box::new(spec),
            deadline,
            reply,
        })
        .await
    }

    /// Cancel one in-flight request by id (unknown ids fail fast).
    pub async fn cancel_request(&self, request_id: &str) -> Result<(), String> {
        let request_id = request_id.to_owned();
        self.roundtrip(|reply| BridgeCommand::Cancel { request_id, reply })
            .await
    }

    /// Ask the backend to re-emit the effective cwd for a thread; the answer
    /// arrives as a `backend://cwd_update` event, never as the return value.
    pub async fn get_cwd(&self, thread_id: &str) -> Result<(), String> {
        let thread_id = thread_id.to_owned();
        self.roundtrip(|reply| BridgeCommand::GetCwd { thread_id, reply })
            .await
    }

    /// Structured model catalog of the current session (the model selector's
    /// data source), also emitted as a `backend://models` event.
    ///
    /// Capability-gated: a session whose `ready` frame did not advertise
    /// `capabilities.models` fails here instead of putting a `models` frame on
    /// the wire, because the backend answers unknown message types with an
    /// error and the bridge would only surface that noise. `thread_id` is the
    /// frontend thread whose `active` flag the answer describes (`None` asks
    /// for the backend's default thread).
    pub async fn list_models(&self, thread_id: Option<&str>) -> Result<ModelsCatalog, String> {
        let thread_id = thread_id.map(str::to_owned);
        self.roundtrip(|reply| BridgeCommand::ListModels { thread_id, reply })
            .await
    }

    /// Persisted attachment history of one thread (the media feature's
    /// single recovery path): the `get_attachments` answer, correlated by
    /// the minted request id, returned directly to the caller.
    ///
    /// Capability-gated like [`Bridge::list_models`]: a session whose ready
    /// frame did not advertise `capabilities.media` fails here instead of
    /// putting a `get_attachments` frame on the wire. This is the call the
    /// frontend makes on `thread_load` and after every reconnect; live
    /// `backend://attachment` pushes are best-effort only, and
    /// background/scheduled media has no terminal frame to drain at all.
    pub async fn get_attachments(&self, thread_id: &str) -> Result<Vec<AttachmentWire>, String> {
        let thread_id = thread_id.to_owned();
        self.roundtrip(|reply| BridgeCommand::GetAttachments { thread_id, reply })
            .await
    }

    /// Graceful shutdown of the backend (5 s budget inside the pipeline,
    /// SIGKILL on overrun; `kill_on_drop` is the last-resort backstop).
    pub async fn shutdown_backend(&self) -> Result<(), String> {
        self.roundtrip(|reply| BridgeCommand::Shutdown { reply })
            .await
    }

    /// App-level fresh connect (section 9.3): graceful teardown of the old
    /// handle, fresh `connect_with_bin_dir` spawn (§5.2 PATH prepend
    /// preserved), re-handshake, re-established session pumps.
    pub async fn reconnect(&self) -> Result<(), String> {
        self.roundtrip(|reply| BridgeCommand::Reconnect { reply })
            .await
    }

    /// Current connection state (synchronous; mirrors the last
    /// `backend://connection` event so a late-loading frontend can paint).
    pub fn connection_state(&self) -> ConnectionState {
        self.state.read().unwrap().connection.clone()
    }

    /// Handshake info of the live connection (`None` when not connected).
    pub fn ready_info(&self) -> Option<ReadyInfo> {
        self.state.read().unwrap().ready.clone()
    }

    /// Whether the bridge drives the mock backend (`--mock` dev flag).
    pub fn is_mock(&self) -> bool {
        self.state.read().unwrap().connection.mock
    }

    async fn roundtrip<T>(
        &self,
        build: impl FnOnce(oneshot::Sender<Result<T, String>>) -> BridgeCommand,
    ) -> Result<T, String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.cmd_tx
            .send(build(reply_tx))
            .await
            .map_err(|_| "bridge actor stopped".to_owned())?;
        reply_rx
            .await
            .map_err(|_| "bridge actor stopped".to_owned())?
    }
}

// ---------------------------------------------------------------------------
// Actor
// ---------------------------------------------------------------------------

/// One live connection: the pipeline handle plus its session pumps.
struct LiveSession {
    pipeline: RequestPipeline,
    pumps: Vec<JoinHandle<()>>,
}

/// One mock session (section 3.5): the `MockBackend`, the shared event
/// channel its spawned replies land on, and the set of client-cancelled
/// ids whose buffered results the pump must swallow.
struct MockSession {
    backend: MockBackend,
    tx: mpsc::Sender<BackendEvent>,
    cancelled: Arc<Mutex<HashSet<String>>>,
    pump: JoinHandle<()>,
}

struct Actor {
    mode: BridgeMode,
    stall_timeout: Duration,
    workspace_root: PathBuf,
    /// Extra backend argv (test seam, see [`BridgeConfig::extra_args`]).
    extra_args: Vec<String>,
    /// Auto-retry budget and backoff base (section 9.3).
    max_auto_retries: u32,
    retry_backoff: Duration,
    /// Auto-retry attempts already spent since the current session was
    /// established; reset by every successful connect.
    auto_retry_attempt: u32,
    /// Session generation, bumped whenever the session is torn down or a
    /// retry armed, so a stale retry timer can never touch a newer session.
    generation: u64,
    /// Identity of the CURRENT live session (bumped by every successful
    /// connect), carried by its pumps so a death notice can be attributed to
    /// the session it came from.
    session_seq: u64,
    /// Pending auto-retry timer; aborted on shutdown and on a manual
    /// reconnect so neither leaves a resurrection scheduled behind it.
    retry_timer: Option<JoinHandle<()>>,
    sink: Arc<dyn EventSink>,
    public: Arc<RwLock<PublicState>>,
    tables: Arc<Tables>,
    live: Option<LiveSession>,
    mock: Option<MockSession>,
    /// Sender of the actor's own command channel: the live disconnect pump
    /// reports link-loss back through it.
    self_tx: mpsc::Sender<BridgeCommand>,
    cmd_rx: mpsc::Receiver<BridgeCommand>,
}

impl Actor {
    fn set_connection(&self, state: &str, detail: Option<String>) {
        {
            let mut guard = self.public.write().unwrap();
            guard.connection = ConnectionState {
                state: state.to_owned(),
                detail: detail.clone(),
                mock: self.mode == BridgeMode::Mock,
            };
        }
        self.sink.emit(
            EVENT_CONNECTION,
            no_nulls(json!({ "state": state, "detail": detail })),
        );
    }

    fn publish_ready(&self, ready: Option<ReadyInfo>) {
        if let Some(info) = &ready {
            self.sink.emit(
                EVENT_READY,
                no_nulls(json!({
                    "serverVersion": info.server_version,
                    "protocolVersion": info.protocol_version,
                    "commands": info.commands,
                    "models": info.models,
                    "subagents": info.subagents,
                    "toolEvents": info.tool_events,
                    "media": info.media,
                })),
            );
        }
        self.public.write().unwrap().ready = ready;
    }

    /// Tear down the current live session (graceful when `graceful`: send
    /// the shutdown frame and reap within the 5 s budget; on link-loss the
    /// child is already dead and a plain drop suffices). Pumps are aborted and
    /// the correlation tables cleared either way; the graceful path's outcome
    /// is reported, so `shutdown_backend` can tell the UI that the child had to
    /// be killed (section 5.3).
    async fn drop_live(&mut self, graceful: bool) -> Result<(), String> {
        let mut outcome = Ok(());
        if let Some(session) = self.live.take() {
            if graceful && let Err(e) = session.pipeline.shutdown().await {
                chibi_client::diag::append_client_event(format!("bridge shutdown: {e}"));
                outcome = Err(e.to_string());
            }
            for pump in session.pumps {
                pump.abort();
            }
        }
        self.tables.clear();
        outcome
    }

    /// Fresh live connect (used by launch and by every reconnect, section
    /// 9.3). The resolved backend binary's parent directory is prepended
    /// to the child's PATH (§5.2) — also on reconnect, the fix the TUI's
    /// reconnect path lacked. Re-establishing the session is the whole point
    /// of this path: a fresh handshake, the freshly advertised command set
    /// (`publish_ready`) and a complete set of pumps subscribed to the NEW
    /// pipeline's broadcasts — including the global-error and disconnect
    /// broadcasts, whose subscriptions die with the old session.
    async fn connect_live(&mut self, connecting_state: &str) -> Result<ReadyInfo, String> {
        self.set_connection(connecting_state, None);
        let bin_dir = resolved_backend_bin().and_then(|p| p.parent().map(Path::to_path_buf));
        let pipeline = RequestPipeline::connect_with_bin_dir(
            &self.workspace_root,
            64,
            &self.extra_args,
            bin_dir.as_deref(),
        )
        .await;
        match pipeline {
            Ok(pipeline) => {
                let ready = ReadyInfo {
                    server_version: pipeline.server_version().map(str::to_owned),
                    protocol_version: 1,
                    commands: pipeline.commands().to_vec(),
                    models: pipeline.models_capability(),
                    subagents: true,
                    tool_events: true,
                    media: pipeline.media_capability(),
                };
                let cmd_tx = self.self_tx.clone();
                self.session_seq += 1;
                let pumps = spawn_live_pumps(
                    &pipeline,
                    Arc::clone(&self.sink),
                    Arc::clone(&self.tables),
                    cmd_tx,
                    self.session_seq,
                );
                self.live = Some(LiveSession { pipeline, pumps });
                // A live session clears the retry budget (section 9.3): the
                // next unexpected death starts counting from attempt 1 again.
                self.auto_retry_attempt = 0;
                self.publish_ready(Some(ready.clone()));
                self.set_connection(connection::CONNECTED, None);
                Ok(ready)
            }
            Err(e) => {
                let message = e.to_string();
                self.set_connection(connection::DISCONNECTED, Some(message.clone()));
                Err(message)
            }
        }
    }

    /// Drop any armed auto-retry: a shutdown or a manual reconnect must not
    /// leave a resurrection scheduled behind it. Bumping the generation makes
    /// a tick that is already queued in the command channel a no-op.
    fn cancel_auto_retry(&mut self) {
        self.generation += 1;
        self.auto_retry_attempt = 0;
        if let Some(timer) = self.retry_timer.take() {
            timer.abort();
        }
    }

    /// Bounded auto-retry after an unexpected death (section 9.3): arm the
    /// next attempt with exponential backoff and report it as a
    /// `backend://connection` event in state `reconnecting`, whose string
    /// `detail` carries the attempt number and the delay; once the budget is
    /// spent, settle on the terminal `disconnected` naming the last failure.
    /// `reason` is the latest failure (link loss or a failed attempt), so the
    /// event stream always explains why the bridge is trying again.
    fn auto_retry_or_exhaust(&mut self, reason: &str) {
        if self.mode != BridgeMode::Live || self.max_auto_retries == 0 {
            return;
        }
        let attempt = self.auto_retry_attempt + 1;
        if attempt > self.max_auto_retries {
            self.auto_retry_attempt = 0;
            self.set_connection(
                connection::DISCONNECTED,
                Some(format!(
                    "auto-retry exhausted after {} attempt(s): {reason}",
                    self.max_auto_retries
                )),
            );
            return;
        }
        self.generation += 1;
        let generation = self.generation;
        let delay = auto_retry_delay(attempt, self.retry_backoff);
        self.set_connection(
            connection::RECONNECTING,
            Some(format!(
                "auto-retry {attempt}/{} in {} ms: {reason}",
                self.max_auto_retries,
                delay.as_millis()
            )),
        );
        let tx = self.self_tx.clone();
        let timer = tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let _ = tx
                .send(BridgeCommand::AutoRetry {
                    attempt,
                    generation,
                })
                .await;
        });
        if let Some(previous) = self.retry_timer.replace(timer) {
            previous.abort();
        }
    }

    /// One scheduled auto-retry tick (section 9.3): a fresh connect; on
    /// failure either arm the next attempt or report exhaustion. A stale tick
    /// (the generation moved on, the mode changed, or a session is already
    /// up) is ignored.
    async fn handle_auto_retry(&mut self, attempt: u32, generation: u64) {
        if self.mode != BridgeMode::Live || generation != self.generation || self.live.is_some() {
            return;
        }
        self.auto_retry_attempt = attempt;
        if let Err(e) = self.connect_live(connection::RECONNECTING).await {
            self.auto_retry_or_exhaust(&e);
        }
    }

    /// Boot the mock session (section 3.5): canned queued/running/result
    /// events on the same event contract, no process, no filesystem.
    fn start_mock(&mut self) {
        self.set_connection(connection::CONNECTING, None);
        let (tx, rx) = mpsc::channel(64);
        let cancelled = Arc::new(Mutex::new(HashSet::new()));
        let pump = tokio::spawn(mock_pump(
            rx,
            Arc::clone(&self.sink),
            Arc::clone(&self.tables),
            Arc::clone(&cancelled),
        ));
        self.mock = Some(MockSession {
            backend: MockBackend::new(),
            tx,
            cancelled,
            pump,
        });
        self.publish_ready(Some(ReadyInfo {
            server_version: Some("chibi-desktop-mock".to_owned()),
            protocol_version: 1,
            commands: Vec::new(),
            // The mock session answers `list_models` from a canned catalog, so
            // it advertises the capability the live path reads from the ready
            // frame: the selector behaves identically in `--mock` mode.
            models: true,
            // Mirror the live path's opt-in so the subagent panel gate is
            // exercised in `--mock` mode too.
            subagents: true,
            // Mirror the live tool-event opt-in so the tool-call UI gate is
            // exercised in `--mock` mode too.
            tool_events: true,
            // The mock session answers `get_attachments` with an empty
            // history and emits no attachment events, so it advertises the
            // capability the live path reads from the ready frame: the
            // media-affordance gate behaves identically in `--mock` mode.
            media: true,
        }));
        self.set_connection(connection::CONNECTED, None);
    }

    fn drop_mock(&mut self, detail: &str) {
        if let Some(session) = self.mock.take() {
            session.pump.abort();
        }
        self.tables.clear();
        self.publish_ready(None);
        self.set_connection(connection::DISCONNECTED, Some(detail.to_owned()));
    }

    async fn handle_send(
        &mut self,
        spec: SendRequestSpec,
        deadline: Option<Duration>,
        reply: oneshot::Sender<Result<String, String>>,
    ) {
        let SendRequestSpec {
            prompt,
            thread_id,
            workspace_root,
            editor_context,
            model,
            attachments,
        } = spec;
        // Backend contract (8aa13ed): an empty prompt is only an error when no
        // attachments ride along, so an attachment-only turn is valid.
        let has_attachments = attachments
            .as_ref()
            .is_some_and(|entries| !entries.is_empty());
        if prompt.trim().is_empty() && !has_attachments {
            let _ = reply.send(Err("prompt must not be empty".to_owned()));
            return;
        }
        if thread_id.trim().is_empty() {
            let _ = reply.send(Err("threadId must not be empty".to_owned()));
            return;
        }
        if let Some(limit) = deadline
            && limit.is_zero()
        {
            let _ = reply.send(Err("deadline must be greater than zero".to_owned()));
            return;
        }
        // Per-request workspace root (section 3.3): a changed root needs a
        // fresh connection (the root lives in the pipeline's configuration
        // and travels inside every request frame from there).
        if let Some(root) = workspace_root
            .filter(|r| !r.trim().is_empty() && Path::new(r) != self.workspace_root.as_path())
        {
            self.workspace_root = PathBuf::from(root);
            if self.mode == BridgeMode::Live {
                let _ = self.drop_live(true).await;
                if self.connect_live(connection::RECONNECTING).await.is_err() {
                    let _ = reply.send(Err("backend not connected".to_owned()));
                    return;
                }
            }
        }
        let request_id = uuid::Uuid::new_v4().to_string();
        let registered = match self.mode {
            BridgeMode::Mock => match self.mock.as_mut() {
                Some(session) => {
                    self.tables.register(&request_id, &thread_id);
                    session
                        .backend
                        .submit_as(request_id.clone(), prompt, session.tx.clone());
                    true
                }
                None => false,
            },
            BridgeMode::Live => match self.live.as_ref() {
                Some(session) => {
                    let mut args =
                        RequestArgs::new(request_id.clone(), wire_thread_id(&thread_id), prompt);
                    if let Some(selected) = model {
                        args = args.model(selected);
                    }
                    for spec in attachments.into_iter().flatten() {
                        args = args.attachment(chibi_protocol::RequestAttachment::from(spec));
                    }
                    if let Some(ctx) = editor_context {
                        if let Some(file) = ctx.active_file {
                            args = args.active_file(file);
                        }
                        if let Some(language) = ctx.language_id {
                            args = args.language_id(language);
                        }
                        if let Some(cursor) = ctx.cursor_position {
                            args = args.cursor_position(chibi_protocol::CursorPosition {
                                line: cursor.line,
                                character: cursor.character,
                            });
                        }
                        if let Some(sel) = ctx.selection {
                            args = args.selection(chibi_protocol::Selection {
                                start_line: sel.start_line,
                                end_line: sel.end_line,
                                text: sel.text,
                            });
                        }
                    }
                    self.tables.register(&request_id, &thread_id);
                    match session.pipeline.send_request(args).await {
                        Ok(result_rx) => {
                            tokio::spawn(forward_terminal(TerminalGlue {
                                request_id: request_id.clone(),
                                thread_id,
                                result_rx,
                                deadline,
                                // Only an armed deadline ever cancels, so the
                                // clone is only kept when one is requested.
                                pipeline: deadline.map(|_| session.pipeline.clone()),
                                sink: Arc::clone(&self.sink),
                                tables: Arc::clone(&self.tables),
                            }));
                            true
                        }
                        Err(e) => {
                            self.tables.forget_request(&request_id);
                            let _ = reply.send(Err(e.to_string()));
                            return;
                        }
                    }
                }
                None => false,
            },
        };
        if !registered {
            let _ = reply.send(Err("backend not connected".to_owned()));
        } else {
            let _ = reply.send(Ok(request_id));
        }
    }

    async fn handle_cancel(
        &mut self,
        request_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    ) {
        let result = match self.mode {
            BridgeMode::Mock => match self.mock.as_ref() {
                Some(session) => {
                    let thread = self.tables.thread_of(&request_id);
                    if let Some(thread) = thread {
                        session.cancelled.lock().unwrap().insert(request_id.clone());
                        end_request(self.sink.as_ref(), &self.tables, &request_id);
                        self.sink.emit(
                            EVENT_ERROR,
                            json!({
                                "requestId": request_id,
                                "threadId": thread,
                                "code": "cancelled",
                                "message": "Request cancelled.",
                            }),
                        );
                        Ok(())
                    } else {
                        Err(format!("unknown request id: {request_id}"))
                    }
                }
                None => Err("backend not connected".to_owned()),
            },
            BridgeMode::Live => match self.live.as_ref() {
                Some(session) => session
                    .pipeline
                    .cancel(&request_id)
                    .await
                    .map_err(|e| e.to_string()),
                None => Err("backend not connected".to_owned()),
            },
        };
        let _ = reply.send(result);
    }

    async fn handle_get_cwd(
        &mut self,
        thread_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    ) {
        let result = match self.mode {
            BridgeMode::Mock => {
                // No backend to ask: answer with the mock workspace root on
                // the same event contract.
                self.sink.emit(
                    EVENT_CWD_UPDATE,
                    json!({
                        "threadId": thread_id,
                        "cwd": self.workspace_root.display().to_string(),
                    }),
                );
                Ok(())
            }
            BridgeMode::Live => match self.live.as_ref() {
                Some(session) => session
                    .pipeline
                    .get_cwd(wire_thread_id(&thread_id))
                    .await
                    .map_err(|e| e.to_string()),
                None => Err("backend not connected".to_owned()),
            },
        };
        let _ = reply.send(result);
    }

    /// `list_models` (model selector): capability-gated structured model
    /// catalog.
    ///
    /// Live: a session whose ready frame did not advertise
    /// `capabilities.models` is refused locally: the backend rejects message
    /// types it never advertised with an error frame, so sending the request
    /// anyway would only produce noise. Otherwise the `models` frame goes out
    /// and this waits, bounded by [`MODELS_ANSWER_TIMEOUT`], for the outcome
    /// correlated to the request id it minted: the `models_result` catalog or
    /// the backend's own `error` frame for that request. The catalog also
    /// reaches the UI as the `backend://models` event.
    ///
    /// Mock: no process exists, so the canned catalog is emitted on the same
    /// event contract and returned directly.
    async fn handle_list_models(
        &mut self,
        thread_id: Option<String>,
        reply: oneshot::Sender<Result<ModelsCatalog, String>>,
    ) {
        let result = match self.mode {
            BridgeMode::Mock => {
                let catalog = mock_models_catalog();
                self.sink.emit(EVENT_MODELS, models_payload(&catalog));
                Ok(catalog)
            }
            BridgeMode::Live => match self.live.as_ref() {
                Some(session) => {
                    if !session.pipeline.models_capability() {
                        Err(MODELS_UNSUPPORTED.to_owned())
                    } else {
                        // The pipeline registers the request's correlation
                        // entry BEFORE the frame goes out, so the outcome
                        // receiver it hands back is the one answer this call
                        // waits for: a `models_result` catalog OR the
                        // backend's own `error` frame for this request id.
                        let request_id = uuid::Uuid::new_v4().to_string();
                        // The wire thread id is derived from the frontend UUID,
                        // exactly like every other request-scoped frame.
                        let wire_thread_id = thread_id.as_deref().map(wire_thread_id);
                        match session
                            .pipeline
                            .request_models(request_id, wire_thread_id)
                            .await
                        {
                            Ok(outcome) => {
                                await_models_answer(outcome, MODELS_ANSWER_TIMEOUT).await
                            }
                            Err(e) => Err(e.to_string()),
                        }
                    }
                }
                None => Err("backend not connected".to_owned()),
            },
        };
        let _ = reply.send(result);
    }

    /// `get_attachments` (media history recovery): capability-gated.
    ///
    /// Live: a session whose ready frame did not advertise
    /// `capabilities.media` is refused locally (the backend answers unknown
    /// message types with an error frame). Otherwise the `get_attachments`
    /// frame goes out and this waits, bounded by [`ATTACHMENTS_ANSWER_TIMEOUT`],
    /// for the `attachments_result` correlated to the minted request id.
    ///
    /// Mock: no process exists, so the answer is an empty history (the mock
    /// session records no attachments).
    async fn handle_get_attachments(
        &mut self,
        thread_id: String,
        reply: oneshot::Sender<Result<Vec<AttachmentWire>, String>>,
    ) {
        let result = match self.mode {
            BridgeMode::Mock => Ok(Vec::new()),
            BridgeMode::Live => match self.live.as_ref() {
                Some(session) => {
                    if !session.pipeline.media_capability() {
                        Err(MEDIA_UNSUPPORTED.to_owned())
                    } else {
                        // Subscribe BEFORE sending (subscribe-before-send
                        // rule of the session pumps, same as list_models).
                        let mut rx = session.pipeline.subscribe_attachments_results();
                        let request_id = uuid::Uuid::new_v4().to_string();
                        match session
                            .pipeline
                            .request_attachments(request_id.clone(), wire_thread_id(&thread_id))
                            .await
                        {
                            Ok(()) => {
                                await_attachments_answer(
                                    &mut rx,
                                    &request_id,
                                    &thread_id,
                                    ATTACHMENTS_ANSWER_TIMEOUT,
                                )
                                .await
                            }
                            Err(e) => Err(e.to_string()),
                        }
                    }
                }
                None => Err("backend not connected".to_owned()),
            },
        };
        let _ = reply.send(result);
    }

    async fn handle_shutdown(&mut self, reply: oneshot::Sender<Result<(), String>>) {
        // A deliberate shutdown ends the story: no auto-retry may follow.
        self.cancel_auto_retry();
        let result = match self.mode {
            BridgeMode::Mock => {
                self.drop_mock("shutdown");
                Ok(())
            }
            BridgeMode::Live => {
                if self.live.is_none() {
                    Err("backend not connected".to_owned())
                } else {
                    let outcome = self.drop_live(true).await;
                    self.publish_ready(None);
                    self.set_connection(connection::DISCONNECTED, Some("shutdown".to_owned()));
                    outcome
                }
            }
        };
        let _ = reply.send(result);
    }

    async fn handle_reconnect(&mut self, reply: oneshot::Sender<Result<(), String>>) {
        // A manual reconnect supersedes any scheduled auto-retry: the user's
        // intent replaces the automatic one, and a stale timer must not open a
        // second backend behind this fresh session.
        self.cancel_auto_retry();
        let result = match self.mode {
            BridgeMode::Mock => {
                self.drop_mock("reconnect");
                self.start_mock();
                Ok(())
            }
            BridgeMode::Live => {
                // A reconnect tears the old connection down first; a shutdown
                // failure there is diagnostics-only, the fresh connect decides
                // the result.
                if let Err(e) = self.drop_live(true).await {
                    chibi_client::diag::append_client_event(format!(
                        "bridge reconnect: old session shutdown failed: {e}"
                    ));
                }
                match self.connect_live(connection::RECONNECTING).await {
                    Ok(_) => Ok(()),
                    Err(e) => Err(e),
                }
            }
        };
        let _ = reply.send(result);
    }

    /// Link-lost (section 9.4): the live reader died. Pending requests were
    /// already resolved as lost by the pipeline's broken-pipe path (their
    /// glue tasks emit `backend://error`); the bridge drops the dead session,
    /// flips the connection state machine to `disconnected`, and then tries a
    /// bounded auto-retry (section 9.3: a few attempts with exponential
    /// backoff, each one reported as a `reconnecting` connection event).
    ///
    /// The notice is only honored for the session it came from: a pump of a
    /// connection the bridge has already replaced must not tear down its
    /// successor.
    async fn handle_link_lost(&mut self, reason: String, session: u64) {
        if !link_lost_applies(session, self.session_seq, self.live.is_some()) {
            chibi_client::diag::append_client_event(format!(
                "bridge: ignoring link-lost notice from session {session}: {reason}"
            ));
            return;
        }
        // The child is already dead: no graceful reap, just teardown.
        let _ = self.drop_live(false).await;
        self.publish_ready(None);
        self.set_connection(connection::DISCONNECTED, Some(reason.clone()));
        self.auto_retry_or_exhaust(&reason);
    }
}

async fn run_actor(mut actor: Actor) {
    // First connect (mock boot or live spawn+handshake) before serving
    // commands, so a racing send_request never races the handshake.
    match actor.mode {
        BridgeMode::Live => {
            if let Err(e) = actor.connect_live(connection::CONNECTING).await {
                chibi_client::diag::append_client_event(format!("bridge connect failed: {e}"));
            }
        }
        BridgeMode::Mock => actor.start_mock(),
    }

    // Stall ticker (section 9.1): one watcher for all in-flight requests.
    let ticker = tokio::spawn(stall_ticker(
        Arc::clone(&actor.tables),
        Arc::clone(&actor.sink),
        actor.stall_timeout,
    ));

    while let Some(cmd) = actor.cmd_rx.recv().await {
        match cmd {
            BridgeCommand::Send {
                spec,
                deadline,
                reply,
            } => {
                actor.handle_send(*spec, deadline, reply).await;
            }
            BridgeCommand::Cancel { request_id, reply } => {
                actor.handle_cancel(request_id, reply).await;
            }
            BridgeCommand::GetCwd { thread_id, reply } => {
                actor.handle_get_cwd(thread_id, reply).await;
            }
            BridgeCommand::ListModels { thread_id, reply } => {
                actor.handle_list_models(thread_id, reply).await;
            }
            BridgeCommand::GetAttachments { thread_id, reply } => {
                actor.handle_get_attachments(thread_id, reply).await;
            }
            BridgeCommand::Shutdown { reply } => {
                actor.handle_shutdown(reply).await;
            }
            BridgeCommand::Reconnect { reply } => {
                actor.handle_reconnect(reply).await;
            }
            BridgeCommand::LinkLost { reason, session } => {
                actor.handle_link_lost(reason, session).await;
            }
            BridgeCommand::AutoRetry {
                attempt,
                generation,
            } => {
                actor.handle_auto_retry(attempt, generation).await;
            }
        }
    }
    actor.cancel_auto_retry();
    ticker.abort();
}

// ---------------------------------------------------------------------------
// Live session pumps
// ---------------------------------------------------------------------------

/// Spawn the session-scoped broadcast pumps. They subscribe before any
/// request can be sent (the pipeline handle exists, the bridge actor has
/// not returned from `connect_live` yet), making the TUI's
/// subscribe-before-send glue rule structural. Returns the pump handles so
/// a reconnect/shutdown can abort exactly the dead connection's pumps.
fn spawn_live_pumps(
    pipeline: &RequestPipeline,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
    cmd_tx: mpsc::Sender<BridgeCommand>,
    session: u64,
) -> Vec<JoinHandle<()>> {
    vec![
        status_pump(pipeline.subscribe_status(), sink.clone(), tables.clone()),
        delta_pump(pipeline.subscribe_deltas(), sink.clone(), tables.clone()),
        agent_pump(
            pipeline.subscribe_agent_events(),
            sink.clone(),
            tables.clone(),
        ),
        tool_pump(
            pipeline.subscribe_tool_events(),
            sink.clone(),
            tables.clone(),
        ),
        message_pump(
            pipeline.subscribe_background_messages(),
            sink.clone(),
            tables.clone(),
        ),
        cwd_pump(
            pipeline.subscribe_cwd_updates(),
            sink.clone(),
            tables.clone(),
        ),
        thread_renamed_pump(
            pipeline.subscribe_thread_renamed(),
            sink.clone(),
            tables.clone(),
        ),
        show_file_pump(pipeline.subscribe_show_file(), sink.clone(), tables.clone()),
        models_pump(pipeline.subscribe_models(), sink.clone()),
        attachment_pump(
            pipeline.subscribe_attachments(),
            sink.clone(),
            tables.clone(),
        ),
        global_error_pump(pipeline.subscribe_global_errors(), sink),
        disconnect_pump(pipeline.subscribe_disconnects(), cmd_tx, session),
    ]
}

/// Status frames carry only `request_id`; the bridge annotates the thread
/// UUID from its table (section 3.1). Unknown ids cannot be routed and are
/// skipped with a diagnostics trace.
fn status_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::StatusUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    let request_id = update.request_id.0.clone();
                    if tables.note_activity(&request_id) {
                        clear_stalled_advisory(sink.as_ref(), &tables);
                    }
                    let Some(thread_id) = tables.thread_of(&request_id) else {
                        chibi_client::diag::append_client_event(format!(
                            "status for unroutable request {request_id} dropped"
                        ));
                        continue;
                    };
                    sink.emit(
                        EVENT_STATUS,
                        json!({
                            "requestId": request_id,
                            "threadId": thread_id,
                            "state": update.state.as_str(),
                        }),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Delta frames carry the wire `thread_id`; the bridge normalizes it to the
/// thread UUID (section 3.2).
fn delta_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::DeltaUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    if tables.note_activity(&update.request_id) {
                        clear_stalled_advisory(sink.as_ref(), &tables);
                    }
                    let Some(thread_id) = tables
                        .thread_by_wire(update.thread_id)
                        .or_else(|| tables.thread_of(&update.request_id))
                    else {
                        chibi_client::diag::append_client_event(format!(
                            "delta for unroutable request {} dropped",
                            update.request_id
                        ));
                        continue;
                    };
                    sink.emit(
                        EVENT_DELTA,
                        json!({
                            "requestId": update.request_id,
                            "threadId": thread_id,
                            "text": update.text,
                        }),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Agent-event frames carry only `request_id` (section 8.1 feeds the
/// subagent panel). The backend's per-instance `id` (absent from older
/// backends) is forwarded as-is so the panel can tell two same-named
/// concurrent subagents apart.
fn agent_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::AgentEventUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    if tables.note_activity(&update.request_id) {
                        clear_stalled_advisory(sink.as_ref(), &tables);
                    }
                    let Some(thread_id) = tables.thread_of(&update.request_id) else {
                        chibi_client::diag::append_client_event(format!(
                            "agent_event for unroutable request {} dropped",
                            update.request_id
                        ));
                        continue;
                    };
                    sink.emit(
                        EVENT_AGENT_EVENT,
                        no_nulls(json!({
                            "requestId": update.request_id,
                            "threadId": thread_id,
                            "event": agent_kind_str(update.event),
                            "active": update.active,
                            "total": update.total,
                            "name": update.name,
                            "id": update.id,
                        })),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Tool-event frames carry only `request_id`; the bridge annotates the thread
/// UUID from its table (like `status_pump`). Unknown ids cannot be routed and
/// are skipped with a diagnostics trace. `args`/`ok`/`result_preview` travel
/// verbatim (the backend already capped `args`/`result_preview` at 2000
/// chars); `null` optionals are stripped by `no_nulls`, so a delegation
/// frame's `subagentName` is absent on the wire when the backend did not
/// label the call.
fn tool_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::ToolEventUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    if tables.note_activity(&update.request_id) {
                        clear_stalled_advisory(sink.as_ref(), &tables);
                    }
                    let Some(thread_id) = tables.thread_of(&update.request_id) else {
                        chibi_client::diag::append_client_event(format!(
                            "tool_event for unroutable request {} dropped",
                            update.request_id
                        ));
                        continue;
                    };
                    sink.emit(
                        EVENT_TOOL_EVENT,
                        no_nulls(json!({
                            "requestId": update.request_id,
                            "threadId": thread_id,
                            "phase": update.phase.as_str(),
                            "name": update.name,
                            "args": update.args,
                            "ok": update.ok,
                            "resultPreview": update.result_preview,
                            "subagentName": update.subagent_name,
                        })),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Background continuation answers are thread-scoped (no request id); a
/// wire id this session never minted (e.g. a scheduler delivery for an
/// earlier app run) is forwarded without a threadId so the UI can park it.
fn message_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::BackgroundMessageUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    let thread_id = tables.thread_by_wire(update.thread_id);
                    sink.emit(
                        EVENT_MESSAGE,
                        no_nulls(json!({
                            "threadId": thread_id,
                            "content": update.content,
                            "model": update.model,
                            "provider": update.provider,
                            "thoughts": update.thoughts,
                        })),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Effective-cwd updates are thread-scoped like background messages.
fn cwd_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::CwdUpdateUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    let thread_id = tables.thread_by_wire(update.thread_id);
                    sink.emit(
                        EVENT_CWD_UPDATE,
                        no_nulls(json!({
                            "threadId": thread_id,
                            "cwd": update.cwd,
                        })),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Agent-initiated renames arrive as `thread_renamed` frames keyed by the
/// backend's wire thread id, with no request to correlate. The submit-time
/// reverse table resolves the local thread UUID; an unresolvable wire id gets
/// a diagnostics trace and the frame is dropped — a `threadId: null` rename
/// would poison the frontend title override (design decision 1, a deliberate
/// deviation from `cwd_pump`'s null-forwarding).
fn thread_renamed_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::ThreadRenamedUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    let Some(thread_id) = tables.thread_by_wire(update.thread_id) else {
                        chibi_client::diag::append_client_event(format!(
                            "thread_renamed for unknown wire id {} dropped",
                            update.thread_id
                        ));
                        continue;
                    };
                    sink.emit(
                        EVENT_THREAD_RENAMED,
                        json!({
                            "threadId": thread_id,
                            "name": update.name,
                        }),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// The `show_file` tool arrives as a `show_file` frame keyed by the backend's
/// wire thread id, like a rename: there is no request to correlate, and the
/// payload only tells the client which file to display. The submit-time
/// reverse table resolves the local thread UUID; an unresolvable wire id gets
/// a diagnostics trace and the frame is dropped, exactly like a rename: the
/// event never reaches the webview without a thread to display it on. The
/// pump only routes: approving the path for the `viewfile://` protocol is the
/// frontend's job and is not touched here.
fn show_file_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::ShowFileUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    let Some(thread_id) = tables.thread_by_wire(update.thread_id) else {
                        chibi_client::diag::append_client_event(format!(
                            "show_file for unknown wire id {} dropped",
                            update.thread_id
                        ));
                        continue;
                    };
                    sink.emit(
                        EVENT_SHOW_FILE,
                        no_nulls(json!({
                            "threadId": thread_id,
                            "path": update.path,
                            "requestId": update.request_id,
                        })),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Structured model catalog answers (`models_result` frames) fan out to the
/// model selector's `backend://models` event. The payload is thread-agnostic
/// (the `active` flag describes the thread the request named), so no
/// correlation table is consulted.
fn models_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::ModelsResultUpdate>,
    sink: Arc<dyn EventSink>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    let catalog = ModelsCatalog::from(update);
                    sink.emit(EVENT_MODELS, models_payload(&catalog));
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Live-push media attachments (`attachment` frames): the desktop's
/// correlation rule mirrors the tool-event one for interactive turns and the
/// background-message one for scheduled/background turns.
///
/// * `request_id` present: the frame belongs to a running request; the
///   submit-time table annotates the thread UUID (unknown ids are dropped
///   with a diagnostics trace, exactly like `tool_event`).
/// * `request_id` null: the media came from a background or scheduled turn;
///   the frame correlates by the wire thread id alone. An unresolvable wire
///   id (stale thread, session that never minted it) is dropped with a
///   diagnostics trace: the media is recoverable through `get_attachments`,
///   so a `threadId: null` attachment that the webview cannot park is never
///   forwarded (the thread_renamed-pump policy, not message_pump's).
fn attachment_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::AttachmentUpdate>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(attachment) => {
                    let thread_id = match &attachment.request_id {
                        Some(request_id) => {
                            if tables.note_activity(request_id) {
                                clear_stalled_advisory(sink.as_ref(), &tables);
                            }
                            tables.thread_of(request_id)
                        }
                        None => tables.thread_by_wire(attachment.thread_id),
                    };
                    let Some(thread_id) = thread_id else {
                        chibi_client::diag::append_client_event(format!(
                            "attachment for unroutable {} on wire thread {} dropped",
                            attachment
                                .request_id
                                .as_deref()
                                .unwrap_or("background turn"),
                            attachment.thread_id
                        ));
                        continue;
                    };
                    let mut wire = AttachmentWire::from(attachment);
                    wire.thread_id = Some(thread_id);
                    sink.emit(
                        EVENT_ATTACHMENT,
                        no_nulls(serde_json::to_value(wire).expect("AttachmentWire serializes")),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Global backend errors (`request_id: null`, section 9.4) fan out to the
/// UI banner surface.
fn global_error_pump(
    mut rx: broadcast::Receiver<chibi_client::request_pipeline::GlobalErrorUpdate>,
    sink: Arc<dyn EventSink>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(update) => {
                    sink.emit(
                        EVENT_BACKEND_ERROR,
                        json!({
                            "code": error_code_str(&update.code),
                            "message": update.message,
                        }),
                    );
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    })
}

/// Link-lost watcher (section 9.4): forwards the pipeline's death signal
/// into the bridge actor, which flips the connection state machine to
/// `disconnected` (the state chibi-tui defined but never emitted). The
/// session identity travels with it, so the actor can tell a death notice
/// apart from one that a torn-down connection left in flight.
fn disconnect_pump(
    mut rx: broadcast::Receiver<String>,
    cmd_tx: mpsc::Sender<BridgeCommand>,
    session: u64,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        while let Ok(reason) = rx.recv().await {
            let _ = cmd_tx
                .send(BridgeCommand::LinkLost { reason, session })
                .await;
        }
    })
}

/// Whether a link-lost notice must be acted on: only for the session it came
/// from, and only while that session is the one the bridge holds. A pump of a
/// connection that a fresh connect (manual or auto-retry) already replaced is
/// stale by construction and must not tear its successor down.
fn link_lost_applies(notice_session: u64, current_session: u64, has_live_session: bool) -> bool {
    has_live_session && notice_session == current_session
}

// ---------------------------------------------------------------------------
// Per-request terminal glue
// ---------------------------------------------------------------------------

/// Everything one terminal-glue task needs: the request's final-outcome
/// receiver, its opt-in deadline (section 9.1) and the correlation state used
/// to annotate the single terminal event it emits.
struct TerminalGlue {
    request_id: String,
    thread_id: String,
    result_rx: oneshot::Receiver<Result<ServerMessage, BackendError>>,
    /// Per-request hard deadline; `None` (the default) waits indefinitely.
    deadline: Option<Duration>,
    /// The pipeline handle used to best-effort cancel a request whose deadline
    /// expired. Present only when a deadline is armed; dropped with this task.
    pipeline: Option<RequestPipeline>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
}

/// Await one request's final outcome and forward EXACTLY one terminal
/// event (`backend://result` or `backend://error`), then retire. Broken
/// transports resolve here as lost requests (section 9.2: the notice is
/// explicit, re-submit stays a user action). With an armed deadline
/// (section 9.1) the await is bounded: expiry becomes a
/// `deadline_exceeded` error and best-effort cancels the abandoned request.
async fn forward_terminal(glue: TerminalGlue) {
    let TerminalGlue {
        request_id,
        thread_id,
        result_rx,
        deadline,
        pipeline,
        sink,
        tables,
    } = glue;
    let outcome = chibi_client::await_terminal_with_deadline(
        pipeline.as_ref(),
        &request_id,
        result_rx,
        deadline,
    )
    .await;
    end_request(sink.as_ref(), &tables, &request_id);
    let payload = match outcome {
        Ok(ServerMessage::Result {
            content,
            model,
            provider,
            usage,
            thoughts,
            ..
        }) => (
            EVENT_RESULT,
            no_nulls(json!({
                "requestId": request_id,
                "threadId": thread_id,
                "content": content,
                "model": model,
                "provider": provider,
                "usage": usage.map(usage_json),
                "thoughts": thoughts,
            })),
        ),
        // Cannot happen (the pipeline resolves requests only with Result
        // or Error); kept loud rather than silent for protocol growth.
        Ok(other) => (
            EVENT_ERROR,
            json!({
                "requestId": request_id,
                "threadId": thread_id,
                "code": "client_error",
                "message": format!("unexpected terminal frame: {other:?}"),
            }),
        ),
        Err(BackendError::RequestFailed { code, message, .. }) => (
            EVENT_ERROR,
            json!({
                "requestId": request_id,
                "threadId": thread_id,
                "code": error_code_str(&code),
                "message": message,
            }),
        ),
        Err(BackendError::Broken(reason)) => (
            EVENT_ERROR,
            json!({
                "requestId": request_id,
                "threadId": thread_id,
                "code": "connection_lost",
                "message": reason,
            }),
        ),
        // Opt-in hard deadline expired (section 9.1): its own code, because
        // "stop waiting" is not a transport failure — the connection stays up
        // and the request was cancelled.
        Err(BackendError::DeadlineExceeded { timeout, .. }) => (
            EVENT_ERROR,
            json!({
                "requestId": request_id,
                "threadId": thread_id,
                "code": "deadline_exceeded",
                "message": format!(
                    "Request exceeded its hard deadline of {} ms.",
                    timeout.as_millis()
                ),
            }),
        ),
        Err(e) => (
            EVENT_ERROR,
            json!({
                "requestId": request_id,
                "threadId": thread_id,
                "code": "client_error",
                "message": e.to_string(),
            }),
        ),
    };
    sink.emit(payload.0, payload.1);
}

// ---------------------------------------------------------------------------
// Mock session pump
// ---------------------------------------------------------------------------

/// Translate the `MockBackend`'s event stream onto the same wire contract
/// the live pumps produce. Results for client-cancelled ids are swallowed
/// (the cancel already emitted the terminal error; mock latency means the
/// canned reply may still be in flight).
async fn mock_pump(
    mut rx: mpsc::Receiver<BackendEvent>,
    sink: Arc<dyn EventSink>,
    tables: Arc<Tables>,
    cancelled: Arc<Mutex<HashSet<String>>>,
) {
    while let Some(event) = rx.recv().await {
        match event {
            BackendEvent::Queued { request_id, .. } => {
                if tables.note_activity(&request_id) {
                    clear_stalled_advisory(sink.as_ref(), &tables);
                }
                let Some(thread_id) = tables.thread_of(&request_id) else {
                    continue;
                };
                sink.emit(
                    EVENT_STATUS,
                    json!({
                        "requestId": request_id,
                        "threadId": thread_id,
                        "state": StatusState::Queued.as_str(),
                    }),
                );
            }
            BackendEvent::Running { request_id, .. } => {
                if tables.note_activity(&request_id) {
                    clear_stalled_advisory(sink.as_ref(), &tables);
                }
                let Some(thread_id) = tables.thread_of(&request_id) else {
                    continue;
                };
                sink.emit(
                    EVENT_STATUS,
                    json!({
                        "requestId": request_id,
                        "threadId": thread_id,
                        "state": StatusState::Running.as_str(),
                    }),
                );
            }
            BackendEvent::Result {
                request_id,
                markdown,
                model,
                thoughts,
                ..
            } => {
                end_request(sink.as_ref(), &tables, &request_id);
                if cancelled.lock().unwrap().contains(&request_id) {
                    continue;
                }
                let Some(thread_id) = tables.thread_of(&request_id) else {
                    continue;
                };
                sink.emit(
                    EVENT_RESULT,
                    no_nulls(json!({
                        "requestId": request_id,
                        "threadId": thread_id,
                        "content": markdown,
                        "model": model,
                        "thoughts": thoughts,
                    })),
                );
            }
            // The mock never emits the remaining variants; tolerate any
            // future addition without crashing the dev session.
            other => {
                chibi_client::diag::append_client_event(format!(
                    "mock event not mapped: {other:?}"
                ));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Stall ticker (section 9.1)
// ---------------------------------------------------------------------------

/// Watch every in-flight request's activity clock. Once no
/// status/delta/agent_event frame arrived for `timeout` (default 30 s), emit
/// one `backend://connection` stalled advisory naming the request; the
/// advisory clears on the next activity. Warning only: silence is legal
/// during long tool calls, so no request is ever auto-cancelled here.
///
/// The advisory goes out while the activity lock is still held. Releasing it
/// first would let a resume slip in between the mark and the emit: the
/// resume would clear the flag and emit its clearing event, then this emit
/// would land last and leave the pill on `stalled` for good (the connection
/// store is last-event-wins).
async fn stall_ticker(tables: Arc<Tables>, sink: Arc<dyn EventSink>, timeout: Duration) {
    let tick = timeout
        .div_f64(4.0)
        .clamp(Duration::from_millis(100), Duration::from_secs(1));
    let mut interval = tokio::time::interval(tick);
    loop {
        interval.tick().await;
        let now = Instant::now();
        let mut guard = tables.activity.lock().unwrap();
        for (request_id, entry) in guard.iter_mut() {
            let idle = now.saturating_duration_since(entry.last_activity);
            if idle >= timeout && !entry.stalled {
                entry.stalled = true;
                let thread_id = tables.thread_of(request_id).unwrap_or_default();
                // `detail` stays a string for every connection state (a
                // frontend type may render it verbatim); the machine-readable
                // bits ride alongside as explicit fields.
                sink.emit(
                    EVENT_CONNECTION,
                    json!({
                        "state": connection::STALLED,
                        "detail": format!(
                            "no output for {:.1}s while the request was running",
                            idle.as_secs_f64()
                        ),
                        "requestId": request_id,
                        "threadId": thread_id,
                        "idleSeconds": idle.as_secs_f64(),
                    }),
                );
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Resolve the backend binary exactly like the pipeline's spawn argv
/// (§5.2 order: `CHIBI_BACKEND_BIN` → persisted `backend.json` → PATH
/// lookup). The bridge needs it only to derive the PATH-prepend directory.
fn resolved_backend_bin() -> Option<PathBuf> {
    if let Some(value) = std::env::var_os("CHIBI_BACKEND_BIN")
        && !value.is_empty()
    {
        return Some(PathBuf::from(value));
    }
    chibi_client::backend_store::load_backend_path()
}

/// Exponential backoff for auto-retry attempt `attempt` (1-based):
/// `base * 2^(attempt - 1)`, saturating so a huge attempt count can neither
/// overflow nor grow the wait without bound (section 9.3: bounded retry).
/// Pure, so the curve is unit-testable without a live backend.
fn auto_retry_delay(attempt: u32, base: Duration) -> Duration {
    let exponent = attempt.saturating_sub(1).min(16);
    base.saturating_mul(1u32 << exponent)
}

/// Serialize optional payload fields away: `null` values never reach the
/// webview; the frontend treats absent keys as "not present".
pub(crate) fn no_nulls(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.into_iter()
                .filter_map(|(k, v)| match no_nulls(v) {
                    Value::Null => None,
                    cleaned => Some((k, cleaned)),
                })
                .collect::<Map<String, Value>>(),
        ),
        Value::Array(items) => Value::Array(items.into_iter().map(no_nulls).collect()),
        other => other,
    }
}

fn usage_json(usage: Usage) -> Value {
    json!({
        "inputTokens": usage.input_tokens,
        "outputTokens": usage.output_tokens,
        "contextWindow": usage.context_window,
    })
}

fn agent_kind_str(kind: AgentEventKind) -> &'static str {
    kind.as_str()
}

/// Wire form of an [`ErrorCode`] (snake_case string, parsed opaquely by the
/// frontend per research gap #8: unknown codes must still display).
fn error_code_str(code: &ErrorCode) -> String {
    serde_json::to_value(code)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "unknown".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The masked-hash construction is byte-identical to chibi-tui's
    /// `live::wire_thread_id` (deterministic `DefaultHasher`, sign bit
    /// masked): pinned by a known answer so an accidental drift shows up.
    #[test]
    fn wire_thread_id_matches_tui_construction() {
        let uuid = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        use std::hash::{Hash, Hasher};
        uuid.hash(&mut hasher);
        let expected = (hasher.finish() & 0x7FFF_FFFF_FFFF_FFFF) as i64;
        assert_eq!(wire_thread_id(uuid), expected);
        // Same UUID → same wire id (stability is the whole point).
        assert_eq!(wire_thread_id(uuid), wire_thread_id(uuid));
        // Non-negative per the backend's `thread_id >= 0` validation.
        assert!(wire_thread_id(uuid) >= 0);
    }

    /// The command layer passes the flat `invoke("send_request", …)` object
    /// straight into this type, so its wire shape is the frontend contract:
    /// camelCase keys, thread id included, editor context optional.
    #[test]
    fn send_request_spec_accepts_the_flat_invoke_shape() {
        let spec: SendRequestSpec = serde_json::from_value(json!({
            "prompt": "Explain this.",
            "threadId": "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071",
            "workspaceRoot": "/tmp/project",
            "editorContext": {
                "activeFile": "src/main.rs",
                "languageId": "rust",
                "cursorPosition": { "line": 3, "character": 7 },
                "selection": { "startLine": 3, "endLine": 4, "text": "let x" }
            }
        }))
        .expect("flat invoke shape deserializes");
        assert_eq!(spec.thread_id, "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071");
        assert_eq!(spec.workspace_root.as_deref(), Some("/tmp/project"));
        let context = spec.editor_context.expect("editor context");
        assert_eq!(context.active_file.as_deref(), Some("src/main.rs"));
        assert_eq!(context.cursor_position.map(|c| c.line), Some(3));

        // The minimal shape is prompt + threadId: everything else is optional.
        let minimal: SendRequestSpec =
            serde_json::from_value(json!({ "prompt": "hi", "threadId": "t" }))
                .expect("minimal invoke shape deserializes");
        assert!(minimal.workspace_root.is_none());
        assert!(minimal.editor_context.is_none());
        assert!(
            minimal.model.is_none(),
            "no model selection means the thread's own model"
        );
        assert!(
            minimal.attachments.is_none(),
            "no attachments keeps the pre-media invoke shape"
        );
    }

    /// The composer's staged uploads ride the same flat invoke shape as an
    /// optional `attachments` list: camelCase per-entry keys, the
    /// `describeCopy` flag included, and the minimal shape omits the field.
    #[test]
    fn send_request_spec_accepts_attachments_with_the_describe_copy_flag() {
        let spec: SendRequestSpec = serde_json::from_value(json!({
            "prompt": "see the screenshot",
            "threadId": "t",
            "attachments": [
                {
                    "path": "/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/photo-abc.png",
                    "filename": "photo.png",
                    "mimeType": "image/png",
                    "size": 15_728_640
                },
                {
                    "path": "/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/photo-def.jpeg",
                    "filename": "photo.png",
                    "mimeType": "image/jpeg",
                    "size": 4_000_000,
                    "describeCopy": true
                }
            ]
        }))
        .expect("invoke shape with attachments deserializes");
        let entries = spec.attachments.expect("attachments");
        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries[0].path,
            "/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/photo-abc.png"
        );
        assert_eq!(entries[0].mime_type.as_deref(), Some("image/png"));
        assert_eq!(entries[0].size, Some(15_728_640));
        assert_eq!(entries[0].describe_copy, None);
        assert_eq!(entries[1].describe_copy, Some(true));

        // The registration maps onto the protocol's snake_case wire entry.
        let wire = chibi_protocol::RequestAttachment::from(entries[1].clone());
        let line = serde_json::to_string(&wire).expect("serializes");
        let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
        assert_eq!(value["describe_copy"], true);
        assert_eq!(value["mime_type"], "image/jpeg");
    }

    /// The model selector's value is part of the same flat invoke shape, and
    /// `null` (what the frontend sends when nothing is selected) reads as
    /// absent, so the request frame carries no `model` key at all.
    #[test]
    fn send_request_spec_carries_the_selected_model_or_none() {
        let selected: SendRequestSpec = serde_json::from_value(json!({
            "prompt": "hi",
            "threadId": "t",
            "model": "claude-example",
        }))
        .expect("a selected model deserializes");
        assert_eq!(selected.model.as_deref(), Some("claude-example"));

        let cleared: SendRequestSpec =
            serde_json::from_value(json!({ "prompt": "hi", "threadId": "t", "model": null }))
                .expect("an explicit null deserializes");
        assert_eq!(cleared.model, None);
    }

    /// The empty-prompt guard mirrors the backend's contract (8aa13ed): an
    /// attachment-only turn (empty prompt, non-empty `attachments`) is valid
    /// and reaches the pipeline, while an empty prompt with no attachments
    /// (or an empty list) is still rejected before any frame is built.
    #[tokio::test]
    async fn attachment_only_send_passes_the_guard_and_bare_empty_prompt_still_fails() {
        let sink = RecordingSink::new();
        let (mut actor, _public) = test_actor(BridgeMode::Mock, 0, Duration::from_millis(1), sink);
        actor.start_mock();

        // Empty prompt + one attachment: accepted, a wire request id answers.
        let spec: SendRequestSpec = serde_json::from_value(json!({
            "prompt": "",
            "threadId": "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071",
            "attachments": [
                {
                    "path": "/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/photo-abc.png",
                    "filename": "photo.png",
                    "mimeType": "image/png",
                    "size": 15_728_640
                }
            ]
        }))
        .expect("attachment-only spec deserializes");
        let (tx, rx) = tokio::sync::oneshot::channel();
        actor.handle_send(spec, None, tx).await;
        let request_id = rx
            .await
            .expect("a reply arrives")
            .expect("an attachment-only turn is accepted");
        assert!(
            uuid::Uuid::parse_str(&request_id).is_ok(),
            "the pipeline minted the request id, got {request_id}"
        );

        // Whitespace-only prompt + explicitly empty list: still rejected
        // client-side, before any session work.
        let spec: SendRequestSpec = serde_json::from_value(json!({
            "prompt": "   ",
            "threadId": "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071",
            "attachments": []
        }))
        .expect("empty-attachments spec deserializes");
        let (tx, rx) = tokio::sync::oneshot::channel();
        actor.handle_send(spec, None, tx).await;
        let error = rx
            .await
            .expect("a reply arrives")
            .expect_err("a bare empty prompt is rejected");
        assert_eq!(error, "prompt must not be empty");

        // No attachments field at all: same rejection.
        let spec: SendRequestSpec =
            serde_json::from_value(json!({ "prompt": "", "threadId": "t" }))
                .expect("fieldless spec deserializes");
        let (tx, rx) = tokio::sync::oneshot::channel();
        actor.handle_send(spec, None, tx).await;
        let error = rx
            .await
            .expect("a reply arrives")
            .expect_err("a fieldless empty prompt is rejected");
        assert_eq!(error, "prompt must not be empty");

        actor.drop_mock("test teardown");
    }

    /// The catalog crosses from the protocol's snake_case entries to the
    /// frontend's camelCase ones without losing a field, and the mock session's
    /// canned catalog keeps the shape the selector consumes: several entries,
    /// exactly one active, an image model among them.
    #[test]
    fn models_catalog_maps_the_wire_update_and_the_mock_is_shape_identical() {
        use chibi_client::request_pipeline::ModelsResultUpdate;
        use chibi_protocol::{DefaultModel, ModelEntry};

        let update = ModelsResultUpdate {
            request_id: "m1".to_owned(),
            models: vec![ModelEntry {
                name: "gpt-example".to_owned(),
                provider: "openai".to_owned(),
                display_name: "GPT Example".to_owned(),
                active: true,
                image_generation: false,
            }],
            default: Some(DefaultModel {
                provider: "openai".to_owned(),
                model: "gpt-example".to_owned(),
            }),
        };
        let catalog = ModelsCatalog::from(update);
        let payload = serde_json::to_value(&catalog).expect("catalog serializes");
        assert_eq!(payload["models"][0]["name"], "gpt-example");
        assert_eq!(payload["models"][0]["provider"], "openai");
        assert_eq!(
            payload["models"][0]["displayName"], "GPT Example",
            "the frontend reads camelCase"
        );
        assert_eq!(payload["models"][0]["active"], true);
        assert_eq!(payload["models"][0]["imageGeneration"], false);
        assert_eq!(payload["default"]["provider"], "openai");
        assert_eq!(payload["default"]["model"], "gpt-example");

        let mock = mock_models_catalog();
        assert_eq!(mock.models.len(), 2, "a small canned catalog");
        assert_eq!(
            mock.models.iter().filter(|entry| entry.active).count(),
            1,
            "exactly one mock entry is the active selection"
        );
        assert!(mock.default.is_some());

        // The event payload keeps the same key names (and drops an absent
        // `default` rather than sending `null`, like every other payload).
        let empty = ModelsCatalog {
            models: Vec::new(),
            default: None,
        };
        assert_eq!(models_payload(&empty), json!({ "models": [] }));
    }

    /// `list_models` waits for the outcome of the one `models` request it
    /// sent: the catalog is returned, the backend's own error frame for that
    /// request surfaces as the real error instead of a deadline, a backend
    /// that never answers resolves as a deadline, and a dropped outcome
    /// sender (session torn down mid-wait) is reported as a closed channel.
    #[tokio::test]
    async fn await_models_answer_returns_the_catalog_and_the_real_error() {
        use chibi_client::request_pipeline::ModelsResultUpdate;
        use chibi_protocol::ModelEntry;

        let entry = |name: &str| ModelEntry {
            name: name.to_owned(),
            provider: "openai".to_owned(),
            display_name: name.to_owned(),
            active: true,
            image_generation: false,
        };

        // The correlated catalog resolves the wait.
        let (tx, rx) = oneshot::channel();
        tx.send(Ok(ModelsResultUpdate {
            request_id: "mine".to_owned(),
            models: vec![entry("mine")],
            default: None,
        }))
        .unwrap();
        let catalog = await_models_answer(rx, Duration::from_secs(5))
            .await
            .expect("the correlated answer is returned");
        assert_eq!(catalog.models.len(), 1);
        assert_eq!(catalog.models[0].name, "mine");

        // The backend's real error frame for this request surfaces as-is.
        let (tx, rx) = oneshot::channel();
        tx.send(Err(BackendError::RequestFailed {
            request_id: Some("m1".to_owned()),
            code: ErrorCode::RequestFailed,
            message: "The model listing is not available right now.".to_owned(),
        }))
        .unwrap();
        let err = await_models_answer(rx, Duration::from_secs(5))
            .await
            .expect_err("the backend's own refusal is a failure, not a catalog");
        assert!(
            err.contains("model listing is not available"),
            "the real error reaches the caller, got {err}"
        );

        // A silent backend (outcome sender alive, nothing sent): the deadline
        // wins instead of hanging the command.
        let (_silent_tx, silent) = oneshot::channel();
        let started = std::time::Instant::now();
        let err = await_models_answer(silent, Duration::from_millis(30))
            .await
            .expect_err("an answerless backend must not hang the command");
        assert!(err.contains("timed out"), "got {err}");
        assert!(started.elapsed() < Duration::from_secs(5));

        // A dropped outcome sender (session torn down mid-wait) is reported
        // as a closed channel, not a hang.
        let (closed_tx, closed_rx) =
            oneshot::channel::<chibi_client::request_pipeline::ModelsOutcome>();
        drop(closed_tx);
        let err = await_models_answer(closed_rx, Duration::from_secs(5))
            .await
            .expect_err("a closed channel is a failure, not a hang");
        assert!(err.contains("closed"), "got {err}");
    }

    /// The ready payload carries the models capability, so a late window can
    /// gate the selector on `get_ready_info` without waiting for an event.
    /// The bridge-local `subagents`/`toolEvents` opt-ins ride along as the
    /// subagent panel's and tool-call UI's gates.
    #[tokio::test]
    async fn ready_payload_carries_the_models_capability() {
        let sink = RecordingSink::new();
        let (actor, _public) =
            test_actor(BridgeMode::Live, 0, Duration::from_millis(10), sink.clone());
        actor.publish_ready(Some(ReadyInfo {
            server_version: Some("1.0.0".to_owned()),
            protocol_version: 1,
            commands: vec!["/help".to_owned()],
            models: true,
            subagents: true,
            tool_events: true,
            media: true,
        }));
        let payload = sink.payloads(EVENT_READY).pop().expect("ready emitted");
        assert_eq!(payload["models"], json!(true));
        assert_eq!(payload["subagents"], json!(true));
        assert_eq!(payload["toolEvents"], json!(true));
        assert_eq!(payload["media"], json!(true));
        assert_eq!(payload["protocolVersion"], json!(1));

        actor.publish_ready(Some(ReadyInfo {
            server_version: None,
            protocol_version: 1,
            commands: Vec::new(),
            models: false,
            subagents: false,
            tool_events: false,
            media: false,
        }));
        let payload = sink.payloads(EVENT_READY).pop().expect("ready emitted");
        assert_eq!(
            payload["models"],
            json!(false),
            "an unadvertised capability is reported, not dropped"
        );
        assert_eq!(payload["subagents"], json!(false));
        assert_eq!(payload["toolEvents"], json!(false));
    }

    /// Section 9.3 backoff curve: attempt N waits `base * 2^(N-1)` — the
    /// delays grow exponentially, and the exponent is clamped so even an
    /// absurd attempt number stays a finite, non-overflowing wait.
    #[test]
    fn auto_retry_backoff_grows_exponentially_and_saturates() {
        let base = Duration::from_millis(500);
        assert_eq!(auto_retry_delay(1, base), Duration::from_millis(500));
        assert_eq!(auto_retry_delay(2, base), Duration::from_millis(1000));
        assert_eq!(auto_retry_delay(3, base), Duration::from_millis(2000));
        assert_eq!(auto_retry_delay(4, base), Duration::from_millis(4000));

        // Attempt 0 cannot happen (the counter starts at 1) but must not
        // underflow: it behaves like attempt 1.
        assert_eq!(auto_retry_delay(0, base), base);

        // Clamped exponent: a huge attempt count stays finite (no panic, no
        // u32 shift overflow) and never grows past the clamped factor.
        let clamped = base.saturating_mul(1u32 << 16);
        assert_eq!(auto_retry_delay(64, base), clamped);
        assert_eq!(auto_retry_delay(u32::MAX, base), clamped);
        assert!(clamped.as_secs() > 0);
    }

    /// Section 9.3 defaults: a few attempts with a sub-second base delay, so
    /// an adapter restart heals in seconds rather than hammering a crashing
    /// child. `0` is the documented "auto-retry off" value.
    #[test]
    fn bridge_config_defaults_bound_the_auto_retry() {
        let config = BridgeConfig::new(BridgeMode::Live, "/tmp/ws");
        assert_eq!(config.max_auto_retries, 3);
        assert_eq!(config.retry_backoff, Duration::from_millis(500));
        let tuned = config.with_auto_retry(0, Duration::from_millis(50));
        assert_eq!(tuned.max_auto_retries, 0, "0 disables auto-retry");
        assert_eq!(tuned.retry_backoff, Duration::from_millis(50));
    }

    /// An actor with no session, for the retry state machine and link-lost
    /// attribution tests: the connect paths themselves are exercised by the
    /// integration tests against the real fake backend.
    fn test_actor(
        mode: BridgeMode,
        max_auto_retries: u32,
        retry_backoff: Duration,
        sink: RecordingSink,
    ) -> (Actor, Arc<RwLock<PublicState>>) {
        let (cmd_tx, cmd_rx) = mpsc::channel(8);
        let public = Arc::new(RwLock::new(PublicState {
            connection: ConnectionState {
                state: connection::CONNECTING.to_owned(),
                detail: None,
                mock: mode == BridgeMode::Mock,
            },
            ready: None,
        }));
        let actor = Actor {
            mode,
            stall_timeout: BridgeConfig::DEFAULT_STALL_TIMEOUT,
            workspace_root: PathBuf::from("/tmp/ws"),
            extra_args: Vec::new(),
            max_auto_retries,
            retry_backoff,
            auto_retry_attempt: 0,
            generation: 0,
            session_seq: 0,
            retry_timer: None,
            sink: Arc::new(sink),
            public: Arc::clone(&public),
            tables: Arc::new(Tables::default()),
            live: None,
            mock: None,
            self_tx: cmd_tx,
            cmd_rx,
        };
        (actor, public)
    }

    /// A death notice is only honored for the session it came from: a notice
    /// that a torn-down connection left in flight (its pump had already sent
    /// it while a fresh connect was in progress) must never tear down the
    /// session that replaced it, and a notice with no live session is a no-op.
    #[test]
    fn link_lost_notice_only_applies_to_the_session_it_came_from() {
        assert!(link_lost_applies(7, 7, true), "the current session's death");
        assert!(
            !link_lost_applies(6, 7, true),
            "a notice from a replaced session is stale"
        );
        assert!(
            !link_lost_applies(7, 7, false),
            "no live session to tear down"
        );
        assert!(!link_lost_applies(6, 7, false));
    }

    /// Section 9.3, the state machine without a child process: every attempt
    /// is announced as a `reconnecting` connection event carrying a STRING
    /// detail (attempt number + exponentially growing delay), the budget is
    /// spent exactly once, and the attempt after it settles on `disconnected`
    /// naming the exhaustion.
    #[tokio::test]
    async fn auto_retry_spends_its_budget_then_reports_exhaustion() {
        let sink = RecordingSink::new();
        let (mut actor, public) =
            test_actor(BridgeMode::Live, 2, Duration::from_millis(50), sink.clone());

        // Attempts already spent: 0 → arm attempt 1, 1 → arm attempt 2,
        // 2 (the budget) → give up.
        for (spent, expected_fragment) in [
            (0u32, "auto-retry 1/2 in 50 ms"),
            (1u32, "auto-retry 2/2 in 100 ms"),
        ] {
            actor.auto_retry_attempt = spent;
            actor.auto_retry_or_exhaust("backend closed stdout (EOF)");
            let payload = sink
                .payloads(EVENT_CONNECTION)
                .pop()
                .expect("a retry announcement");
            assert_eq!(payload["state"], json!(connection::RECONNECTING));
            let detail = payload["detail"].as_str().expect("detail is a string");
            assert!(
                detail.starts_with(expected_fragment),
                "expected delay/attempt in {detail:?}"
            );
            assert!(detail.contains("backend closed stdout (EOF)"));
            assert_eq!(
                public.read().unwrap().connection.state,
                connection::RECONNECTING
            );
        }
        assert!(
            actor.retry_timer.is_some(),
            "each armed attempt owns exactly one timer"
        );

        actor.auto_retry_attempt = 2;
        actor.auto_retry_or_exhaust("spawn failed: handshake failed: EOF");
        let payload = sink
            .payloads(EVENT_CONNECTION)
            .pop()
            .expect("an exhaustion announcement");
        assert_eq!(payload["state"], json!(connection::DISCONNECTED));
        let detail = payload["detail"].as_str().expect("detail is a string");
        assert!(
            detail.contains("auto-retry exhausted after 2 attempt(s)"),
            "got {detail:?}"
        );
        assert!(detail.contains("handshake failed: EOF"), "got {detail:?}");
        assert_eq!(actor.auto_retry_attempt, 0, "the budget restarts clean");
        assert_eq!(
            actor.generation, 2,
            "each armed attempt bumps the generation"
        );

        // `0` disables the bounded retry entirely: the link-lost state stays
        // exactly as the caller reported it.
        let (mut disabled, disabled_public) = test_actor(
            BridgeMode::Live,
            0,
            Duration::from_millis(50),
            RecordingSink::new(),
        );
        disabled.set_connection(connection::DISCONNECTED, Some("dead".to_owned()));
        disabled.auto_retry_or_exhaust("backend closed stdout (EOF)");
        assert!(disabled.retry_timer.is_none(), "no timer may be armed");
        assert_eq!(
            disabled_public.read().unwrap().connection.state,
            connection::DISCONNECTED
        );
        assert_eq!(
            disabled_public.read().unwrap().connection.detail.as_deref(),
            Some("dead")
        );
    }

    /// Optional payload fields are omitted, never emitted as `null` — the
    /// rule applies to object keys, at any depth. Array elements stay verbatim
    /// (an intentional `null` inside a list is data, not an absent field).
    #[test]
    fn no_nulls_strips_optional_object_fields() {
        let payload = no_nulls(json!({
            "a": 1,
            "b": null,
            "c": { "d": null, "e": "x" },
            "f": [ { "g": null, "h": 2 }, null, 3 ],
        }));
        assert_eq!(
            payload,
            json!({ "a": 1, "c": { "e": "x" }, "f": [ { "h": 2 }, null, 3 ] })
        );
    }

    /// Error codes keep their snake_case wire form (the frontend parses
    /// them opaquely; `cancelled` renders as a clean "Cancelled").
    #[test]
    fn error_code_str_is_snake_case() {
        assert_eq!(error_code_str(&ErrorCode::Cancelled), "cancelled");
        assert_eq!(error_code_str(&ErrorCode::BackendError), "backend_error");
        assert_eq!(
            error_code_str(&ErrorCode::UnsupportedProtocolVersion),
            "unsupported_protocol_version"
        );
    }

    /// The rename pump routes a `thread_renamed` frame through the
    /// submit-time reverse wire table and emits the local thread UUID. The
    /// null-forwarding of `cwd_pump` is deliberately NOT mirrored: an unknown
    /// wire id is dropped with a diagnostics trace and no event at all.
    #[tokio::test]
    async fn thread_renamed_pump_resolves_known_ids_and_drops_unknown_ones() {
        use chibi_client::request_pipeline::ThreadRenamedUpdate;

        let (tx, _rx) = broadcast::channel::<ThreadRenamedUpdate>(8);
        let sink = RecordingSink::new();
        let tables = Arc::new(Tables::default());
        let known = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
        tables.register("r1", known);

        let handle = thread_renamed_pump(tx.subscribe(), Arc::new(sink.clone()), tables);

        tx.send(ThreadRenamedUpdate {
            thread_id: wire_thread_id(known),
            name: "Cycling notes".to_owned(),
        })
        .expect("known-id rename is delivered");
        tx.send(ThreadRenamedUpdate {
            thread_id: wire_thread_id("thread-the-bridge-never-saw"),
            name: "Ghost rename".to_owned(),
        })
        .expect("unknown-id rename is delivered");
        drop(tx);
        handle
            .await
            .expect("the pump exits when the channel closes");

        let events = sink.payloads(EVENT_THREAD_RENAMED);
        assert_eq!(
            events.len(),
            1,
            "only the resolvable rename is emitted: {events:?}"
        );
        assert_eq!(events[0]["threadId"], json!(known));
        assert_eq!(events[0]["name"], json!("Cycling notes"));
        assert!(
            events[0].get("threadId").is_some(),
            "threadId is always present, never null: {events:?}"
        );
    }

    /// The show-file pump routes a `show_file` frame through the submit-time
    /// reverse wire table and emits the local thread UUID with the path: the
    /// `requestId` rides along when the frame named one and is stripped by
    /// `no_nulls` otherwise. An unknown wire id is dropped with a diagnostics
    /// trace and no event at all: the pump never forwards a path without a
    /// thread to open it on.
    #[tokio::test]
    async fn show_file_pump_resolves_known_ids_and_drops_unknown_ones() {
        use chibi_client::request_pipeline::ShowFileUpdate;

        let (tx, _rx) = broadcast::channel::<ShowFileUpdate>(8);
        let sink = RecordingSink::new();
        let tables = Arc::new(Tables::default());
        let known = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
        tables.register("r1", known);

        let handle = show_file_pump(tx.subscribe(), Arc::new(sink.clone()), tables);

        tx.send(ShowFileUpdate {
            request_id: Some("r1".to_owned()),
            thread_id: wire_thread_id(known),
            path: "/Users/dev/notes.md".to_owned(),
        })
        .expect("known-id show_file is delivered");
        tx.send(ShowFileUpdate {
            request_id: None,
            thread_id: wire_thread_id(known),
            path: "/Users/dev/plot.png".to_owned(),
        })
        .expect("request-less show_file is delivered");
        tx.send(ShowFileUpdate {
            request_id: Some("r1".to_owned()),
            thread_id: wire_thread_id("thread-the-bridge-never-saw"),
            path: "/Users/dev/ghost.md".to_owned(),
        })
        .expect("unknown-id show_file is delivered");
        drop(tx);
        handle
            .await
            .expect("the pump exits when the channel closes");

        let events = sink.payloads(EVENT_SHOW_FILE);
        assert_eq!(
            events.len(),
            2,
            "only the resolvable frames are emitted: {events:?}"
        );
        assert_eq!(events[0]["threadId"], json!(known));
        assert_eq!(events[0]["path"], json!("/Users/dev/notes.md"));
        assert_eq!(events[0]["requestId"], json!("r1"));
        assert_eq!(events[1]["threadId"], json!(known));
        assert_eq!(events[1]["path"], json!("/Users/dev/plot.png"));
        assert!(
            events[1].get("requestId").is_none(),
            "a null requestId stays off the payload: {events:?}"
        );
    }

    /// The tool pump routes `tool_event` updates through the submit-time
    /// request table, emitting camelCase payloads (args on start, ok +
    /// resultPreview on end) and dropping a frame whose request is unroutable.
    #[tokio::test]
    async fn tool_pump_routes_known_ids_and_drops_unknown_ones() {
        use chibi_client::request_pipeline::ToolEventUpdate;
        use chibi_protocol::ToolEventPhase;

        let (tx, _rx) = broadcast::channel::<ToolEventUpdate>(8);
        let sink = RecordingSink::new();
        let tables = Arc::new(Tables::default());
        let known = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
        tables.register("r1", known);

        let handle = tool_pump(tx.subscribe(), Arc::new(sink.clone()), tables);

        tx.send(ToolEventUpdate {
            request_id: "r1".to_owned(),
            phase: ToolEventPhase::Start,
            name: "read_file".to_owned(),
            args: Some(json!({ "file_path": "/tmp/notes.md" })),
            ok: None,
            result_preview: None,
            subagent_name: Some("explore-transport".to_owned()),
        })
        .expect("routable start is delivered");
        tx.send(ToolEventUpdate {
            request_id: "r1".to_owned(),
            phase: ToolEventPhase::End,
            name: "read_file".to_owned(),
            args: None,
            ok: Some(true),
            result_preview: Some("# Notes".to_owned()),
            subagent_name: None,
        })
        .expect("routable end is delivered");
        tx.send(ToolEventUpdate {
            request_id: "bridge-never-saw-it".to_owned(),
            phase: ToolEventPhase::Start,
            name: "bash".to_owned(),
            args: None,
            ok: None,
            result_preview: None,
            subagent_name: None,
        })
        .expect("unroutable frame is consumed and dropped");
        drop(tx);
        handle
            .await
            .expect("the pump exits when the channel closes");

        let events = sink.payloads(EVENT_TOOL_EVENT);
        assert_eq!(
            events.len(),
            2,
            "the unroutable frame is dropped, never forwarded: {events:?}"
        );
        assert_eq!(events[0]["requestId"], json!("r1"));
        assert_eq!(events[0]["threadId"], json!(known));
        assert_eq!(events[0]["phase"], json!("start"));
        assert_eq!(events[0]["name"], json!("read_file"));
        assert_eq!(events[0]["args"]["file_path"], json!("/tmp/notes.md"));
        assert_eq!(
            events[0]["subagentName"],
            json!("explore-transport"),
            "the delegation label travels to the webview: {:?}",
            events[0]
        );
        assert!(
            events[0].get("ok").is_none()
                && events[0].get("resultPreview").is_none()
                && events[1].get("subagentName").is_none(),
            "null optionals stay off the payload: {events:?}"
        );
        assert_eq!(events[1]["phase"], json!("end"));
        assert_eq!(events[1]["ok"], json!(true));
        assert_eq!(events[1]["resultPreview"], json!("# Notes"));
        assert!(
            events[1].get("args").is_none(),
            "args are absent on the end frame: {events:?}"
        );
    }

    /// The attachment pump routes both correlation shapes: a request-scoped
    /// frame annotates the thread UUID from the request table (camelCase
    /// payload, `requestId` present), a background frame (`requestId` null)
    /// correlates by the wire thread id, and unroutable frames of either
    /// shape are dropped with a diagnostics trace (the media stays
    /// recoverable through `get_attachments`).
    #[tokio::test]
    async fn attachment_pump_routes_request_and_background_shapes() {
        use chibi_protocol::{Attachment, AttachmentKind, AttachmentSource};

        let (tx, _rx) = broadcast::channel::<chibi_client::request_pipeline::AttachmentUpdate>(8);
        let sink = RecordingSink::new();
        let tables = Arc::new(Tables::default());
        let known = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
        tables.register("r1", known);
        // The reverse table: a wire id the session minted at submit time.
        const WIRE_KNOWN: i64 = 424242;
        tables
            .wire
            .lock()
            .unwrap()
            .insert(WIRE_KNOWN, known.to_owned());

        let handle = attachment_pump(tx.subscribe(), Arc::new(sink.clone()), tables);

        let live = Attachment {
            request_id: Some("r1".to_owned()),
            thread_id: 1,
            message_id: None,
            role: None,
            kind: AttachmentKind::Image,
            mime_type: "image/png".to_owned(),
            filename: "cover.png".to_owned(),
            size: 123456,
            source: AttachmentSource::File,
            payload: "/data/media/1/1/u.png".to_owned(),
            caption: None,
        };
        let background = Attachment {
            request_id: None,
            thread_id: WIRE_KNOWN,
            message_id: None,
            role: None,
            kind: AttachmentKind::Audio,
            mime_type: "audio/mpeg".to_owned(),
            filename: "song.mp3".to_owned(),
            size: 654321,
            source: AttachmentSource::Url,
            payload: "https://example.com/song.mp3".to_owned(),
            caption: Some("Made for you".to_owned()),
        };
        let unroutable_live = Attachment {
            request_id: Some("bridge-never-saw-it".to_owned()),
            ..live.clone()
        };
        let unroutable_background = Attachment {
            thread_id: 999_999,
            ..background.clone()
        };

        tx.send(live).expect("routable live frame is delivered");
        tx.send(background)
            .expect("routable background frame is delivered");
        tx.send(unroutable_live)
            .expect("unroutable live frame is consumed");
        tx.send(unroutable_background)
            .expect("unroutable background frame is consumed");
        drop(tx);
        handle
            .await
            .expect("the pump exits when the channel closes");

        let events = sink.payloads(EVENT_ATTACHMENT);
        assert_eq!(
            events.len(),
            2,
            "unroutable frames are dropped, never forwarded: {events:?}"
        );
        assert_eq!(events[0]["requestId"], json!("r1"));
        assert_eq!(events[0]["threadId"], json!(known));
        assert_eq!(events[0]["kind"], json!("image"));
        assert_eq!(events[0]["mimeType"], json!("image/png"));
        assert_eq!(events[0]["payload"], json!("/data/media/1/1/u.png"));
        assert!(
            events[0].get("caption").is_none() && events[0].get("messageId").is_none(),
            "null optionals stay off the payload: {:?}",
            events[0]
        );
        // Background shape: correlated by the wire id, requestId omitted.
        assert_eq!(events[1].get("requestId"), None);
        assert_eq!(events[1]["threadId"], json!(known));
        assert_eq!(events[1]["kind"], json!("audio"));
        assert_eq!(events[1]["caption"], json!("Made for you"));
    }

    /// Tables whose published connection snapshot is the given state: the
    /// clearing events must report THIS, never a hardcoded `connected`.
    fn tables_in(state: &str, detail: Option<&str>) -> Arc<Tables> {
        Arc::new(Tables::new(Arc::new(RwLock::new(PublicState {
            connection: ConnectionState {
                state: state.to_owned(),
                detail: detail.map(str::to_owned),
                mock: false,
            },
            ready: None,
        }))))
    }

    /// Mark the request as already under a stalled advisory, the way the stall
    /// ticker leaves it after emitting one.
    fn mark_stalled(tables: &Tables, request_id: &str) {
        let mut guard = tables.activity.lock().unwrap();
        let entry = guard.get_mut(request_id).expect("registered request");
        entry.stalled = true;
    }

    /// The connection store is last-event-wins, so a stalled advisory must be
    /// cleared by a fresh `backend://connection` event once the request talks
    /// again. The clearing event repeats the real connection snapshot instead
    /// of a hardcoded `connected`: here the connection is reconnecting, and
    /// that is exactly what the UI must be told.
    #[tokio::test]
    async fn status_pump_clears_the_stalled_advisory_with_the_real_state() {
        let sink = RecordingSink::new();
        let tables = tables_in(connection::RECONNECTING, Some("auto-retry 1/2"));
        let thread = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
        tables.register("r1", thread);
        mark_stalled(&tables, "r1");

        let (tx, _rx) = broadcast::channel::<chibi_client::request_pipeline::StatusUpdate>(8);
        let handle = status_pump(tx.subscribe(), Arc::new(sink.clone()), tables);
        tx.send(chibi_client::request_pipeline::StatusUpdate {
            request_id: chibi_client::request_pipeline::StatusRequestId("r1".to_owned()),
            state: StatusState::Running,
        })
        .expect("status is delivered");
        drop(tx);
        handle
            .await
            .expect("the pump exits when the channel closes");

        let clearing = sink.payloads(EVENT_CONNECTION);
        assert_eq!(
            clearing.len(),
            1,
            "exactly one clearing event for one advisory: {clearing:?}"
        );
        assert_eq!(clearing[0]["state"], json!(connection::RECONNECTING));
        assert_eq!(clearing[0]["detail"], json!("auto-retry 1/2"));
        assert_eq!(
            sink.payloads(EVENT_STATUS).len(),
            1,
            "the status frame itself still goes out"
        );
    }

    /// A request that never tripped the stall advisory resumes silently: no
    /// clearing event, the status pill was never told `stalled`.
    #[tokio::test]
    async fn status_pump_stays_silent_when_no_advisory_was_emitted() {
        let sink = RecordingSink::new();
        let tables = tables_in(connection::CONNECTED, None);
        tables.register("r1", "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071");

        let (tx, _rx) = broadcast::channel::<chibi_client::request_pipeline::StatusUpdate>(8);
        let handle = status_pump(tx.subscribe(), Arc::new(sink.clone()), tables);
        tx.send(chibi_client::request_pipeline::StatusUpdate {
            request_id: chibi_client::request_pipeline::StatusRequestId("r1".to_owned()),
            state: StatusState::Running,
        })
        .expect("status is delivered");
        drop(tx);
        handle
            .await
            .expect("the pump exits when the channel closes");

        assert!(
            sink.payloads(EVENT_CONNECTION).is_empty(),
            "no advisory was ever emitted, so there is nothing to clear"
        );
    }

    /// Retiring a stalled request (its terminal frame arrived) clears the
    /// advisory too, carrying the real connection snapshot. A request that
    /// was never stalled retires without any connection event.
    #[test]
    fn end_request_clears_the_advisory_only_when_the_request_was_stalled() {
        let sink = RecordingSink::new();
        let tables = tables_in(connection::CONNECTED, None);
        tables.register("r1", "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071");
        mark_stalled(&tables, "r1");

        end_request(&sink, &tables, "r1");
        let clearing = sink.payloads(EVENT_CONNECTION);
        assert_eq!(clearing.len(), 1, "one clearing event: {clearing:?}");
        assert_eq!(clearing[0]["state"], json!(connection::CONNECTED));
        assert!(
            clearing[0].get("detail").is_none(),
            "a null detail stays off the payload: {:?}",
            clearing[0]
        );

        // The retired request is gone from the tracker; a second end is a no-op.
        end_request(&sink, &tables, "r1");
        // A never-stalled request retires silently.
        tables.register("r2", "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6072");
        end_request(&sink, &tables, "r2");
        assert_eq!(
            sink.payloads(EVENT_CONNECTION).len(),
            1,
            "only the stalled request produced a clearing event"
        );
        assert!(
            !tables.activity.lock().unwrap().contains_key("r2"),
            "the tracker entry is retired regardless"
        );
    }

    /// The agent pump forwards the backend's per-instance `id` and omits it
    /// when the backend predates it, so a legacy frame stays id-less.
    #[tokio::test]
    async fn agent_pump_forwards_per_instance_id() {
        use chibi_client::request_pipeline::AgentEventUpdate;
        use chibi_protocol::AgentEventKind;

        let (tx, _rx) = broadcast::channel::<AgentEventUpdate>(8);
        let sink = RecordingSink::new();
        let tables = Arc::new(Tables::default());
        let known = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071";
        tables.register("r1", known);

        let handle = agent_pump(tx.subscribe(), Arc::new(sink.clone()), tables);

        tx.send(AgentEventUpdate {
            request_id: "r1".to_owned(),
            event: AgentEventKind::Started,
            active: 1,
            total: 2,
            name: Some("gpt-example".to_owned()),
            id: Some("abc-123".to_owned()),
        })
        .expect("id-bearing event is delivered");
        tx.send(AgentEventUpdate {
            request_id: "r1".to_owned(),
            event: AgentEventKind::Finished,
            active: 0,
            total: 2,
            name: Some("gpt-example".to_owned()),
            id: None,
        })
        .expect("legacy id-less event is delivered");
        drop(tx);
        handle
            .await
            .expect("the pump exits when the channel closes");

        let events = sink.payloads(EVENT_AGENT_EVENT);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["id"], json!("abc-123"));
        assert!(
            events[1].get("id").is_none(),
            "an absent id must not be forwarded as null: {events:?}"
        );
    }
}
