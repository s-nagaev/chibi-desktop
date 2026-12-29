//! Serde types for Chibi IDE protocol v1 (`chibi stdio --tui`, JSONL frames).
//!
//! One JSON object per line; every message carries a string `type` tag
//! (serde internally-tagged enums, matching the canonical fixtures).
//!
//! Client → server: [`ClientMessage`] — `initialize` / `request` / `models` /
//! `get_cwd` / `cancel` / `shutdown`. Server → client: [`ServerMessage`] —
//! `ready` / `status` / `agent_event` / `delta` / `result` / `message` /
//! `cwd_update` / `thread_renamed` / `show_file` / `models_result` / `error`.
//!
//! Protocol-version enforcement is part of the type contract:
//! [`ProtocolVersion`] only deserializes from the literal `1`, so a handshake
//! with any other version fails parsing (the backend answers
//! `unsupported_protocol_version`; that session logic lives in the client,
//! not here). Unknown fields inside known message types are ignored
//! (forward-compatible additions). Session-state rules (handshake-first,
//! cancel-targets-in-flight) are client concerns and intentionally absent.
//!
//! Spec: `.project/ide_integration/architecture_specification.md` §4.
//! Fixtures: `tests/fixtures/ide_protocol/`.

use std::fmt;

use serde::de::{self, Deserializer};
use serde::{Deserialize, Serialize};

/// Protocol version negotiated during the handshake.
///
/// Deliberately a single-variant type: deserialization rejects anything but
/// `1` with a precise error message, which is how an `initialize` frame with
/// e.g. `protocol_version: 99` is turned away at the type level.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProtocolVersion;

impl ProtocolVersion {
    /// The one supported protocol version.
    pub const CURRENT: Self = Self;
}

impl Serialize for ProtocolVersion {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u64(1)
    }
}

impl<'de> Deserialize<'de> for ProtocolVersion {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl de::Visitor<'_> for Visitor {
            type Value = ProtocolVersion;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("protocol version 1")
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                if v == 1 {
                    Ok(ProtocolVersion)
                } else {
                    Err(E::custom(format_args!(
                        "unsupported protocol version: {v} (supported: 1)"
                    )))
                }
            }
            // JSON numbers may arrive as f64 even when integral.
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                if v == 1.0 {
                    Ok(ProtocolVersion)
                } else {
                    Err(E::custom(format_args!(
                        "unsupported protocol version: {v} (supported: 1)"
                    )))
                }
            }
        }
        deserializer.deserialize_u64(Visitor)
    }
}

/// Client identification sent with `initialize`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientInfo {
    pub name: String,
    pub version: String,
}

/// Server identification returned in `ready`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerInfo {
    pub name: String,
    pub version: String,
}

/// Backend capabilities advertised in `ready`.
///
/// `commands` is the slash-command set; `models` is the feature flag for the
/// structured `models`/`models_result` pair (a backend that does not advertise
/// it answers `unknown_message` to a `models` request). The flag parses
/// leniently (`default`): a `ready` frame from a backend that predates the
/// discovery pair simply yields `false`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Capabilities {
    pub commands: Vec<String>,
    /// Advertises support for `models` requests answered by `models_result`.
    #[serde(default)]
    pub models: bool,
    /// Advertises support for `attachment` frames and `get_attachments`
    /// requests (the media feature pair). `default` keeps a `ready` frame
    /// from a backend that predates the flag parsing as `false`, so a media
    /// client gates instead of sending frames a backend would reject. An
    /// unadvertised flag stays off the wire (`skip_serializing_if`), keeping
    /// the frozen fixture bytes byte-identical.
    #[serde(default, skip_serializing_if = "is_false")]
    pub media: bool,
}

/// Feature flags the client advertises during the handshake. The backend
/// gates each capability on an explicit `true`; absent fields mean "off".
///
/// Every flag parses leniently (`default`) and re-serializes only when
/// enabled (`skip_serializing_if`): canonical handshake frames carry just
/// the flags the editor opted into, and the frozen-bytes round-trip keeps
/// exactly that shape. The TUI always sends the full set as `true`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientCapabilities {
    #[serde(default, skip_serializing_if = "is_false")]
    pub thoughts: bool,
    /// Opts in to mid-turn `agent_event` frames (subagent progress).
    #[serde(default, skip_serializing_if = "is_false")]
    pub subagents: bool,
    /// Opts in to out-of-band `message` frames: continuation answers the
    /// backend produces after a background tool result arrives (the parent
    /// request's lifecycle is already over, so there is no request id).
    #[serde(default, skip_serializing_if = "is_false")]
    pub background_messages: bool,
    /// Opts in to `cwd_update` frames: the backend reports the effective
    /// working directory of the agent state per thread (including runtime
    /// changes made by the `set_working_dir` tool). Old backends ignore the
    /// unknown flag, so the field is safe to always send.
    #[serde(default, skip_serializing_if = "is_false")]
    pub cwd_updates: bool,
    /// Opts in to `delta` frames: the backend streams partial LLM text while
    /// a request is still running (the terminal `result` frame stays
    /// authoritative and overwrites the accumulated deltas). `default` keeps
    /// initialize frames that never carried the flag parsing; old backends
    /// ignore the unknown flag, so the field is safe to always send.
    #[serde(default, skip_serializing_if = "is_false")]
    pub streaming: bool,
    /// Opts in to `thread_renamed` frames: the backend reports an
    /// agent-initiated thread title change (the `rename_thread` tool). Like
    /// `cwd_update` it is non-terminal and thread-scoped. Old backends
    /// ignore the unknown flag, so the field is safe to always send.
    #[serde(default, skip_serializing_if = "is_false")]
    pub thread_renames: bool,
    /// Opts in to `tool_event` frames: the backend reports each foreground
    /// tool call's start/end around the request's turn (`start` carries the
    /// tool name and its arguments, `end` an ok flag and a result preview).
    /// The opt-in is independent of `subagents` (the owning request is
    /// resolved from the transport's own active-request bookkeeping), so a
    /// client that declares `tool_events` without `subagents` still receives
    /// its frames. Old backends ignore the unknown flag, so the field is
    /// safe to always send.
    #[serde(default, skip_serializing_if = "is_false")]
    pub tool_events: bool,
    /// Opts in to the media pair: out-of-band `attachment` frames (live push
    /// for interactive turns, `request_id: null` for scheduled/background
    /// turns) and the `get_attachments`/`attachments_result` history
    /// command. Old backends ignore the unknown flag, so the field is safe
    /// to always send.
    #[serde(default, skip_serializing_if = "is_false")]
    pub media: bool,
    /// Opts in to `show_file` frames: the backend reports that the `show_file`
    /// tool asked the client to display an existing file. The flag is also
    /// what makes the backend offer that tool at all. Old backends ignore the
    /// unknown flag, so the field is safe to always send.
    #[serde(default, skip_serializing_if = "is_false")]
    pub file_viewer: bool,
}

/// `skip_serializing_if` predicate: a capability flag that stays "off" is
/// omitted from the wire frame instead of being spelled out as `false`.
fn is_false(flag: &bool) -> bool {
    !*flag
}

/// Kind of a mid-turn `agent_event` frame: a subagent spawn began or ended
/// within the request's turn.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentEventKind {
    Started,
    Finished,
}

impl AgentEventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Started => "started",
            Self::Finished => "finished",
        }
    }
}

/// Phase of a `tool_event` frame: a foreground tool call began (`start`) or
/// ended (`end`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolEventPhase {
    Start,
    End,
}

impl ToolEventPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::End => "end",
        }
    }
}

/// Token accounting for the turn that produced a `result` frame.
/// `context_window` is absent/null when the backend cannot know it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub context_window: Option<u64>,
}

/// Zero-based half-open line range of the editor selection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Selection {
    pub start_line: u64,
    pub end_line: u64,
    pub text: String,
}

/// Zero-based cursor position inside the active file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CursorPosition {
    pub line: u64,
    pub character: u64,
}

/// Presentation kind of an attachment (`attachment.kind`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentKind {
    Image,
    Video,
    Audio,
    File,
}

/// Where an attachment's bytes live (`attachment.source`): `file` payloads
/// name an absolute path in the backend attachment storage the client reads
/// itself; `url` payloads name a remote URL the media came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentSource {
    File,
    Url,
}

/// One media attachment: the body of an `attachment` frame and one entry of
/// an `attachments_result` listing.
///
/// The bytes never travel on the wire; `payload` is an absolute path in the
/// backend storage (`source: file`) or a remote URL (`source: url`). All
/// correlation fields parse leniently: a live push carries `request_id` and
/// `thread_id`, a history entry carries `message_id`/`role` and rides on the
/// `attachments_result` frame's own `thread_id`, and the unknown-extra
/// tolerance lets either shape parse the other's absent fields as `None`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct Attachment {
    /// Owning request id for an interactive turn; `null`/absent for
    /// scheduled and background turns (correlation then happens by thread).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Wire thread id the media was produced on. Always present on live
    /// pushes; history entries leave it to the top-level frame (absent
    /// parses as `0`, a value no consumer reads on that path).
    #[serde(default)]
    pub thread_id: i64,
    /// Backend message id the attachment metadata is persisted on. `null` in
    /// v1 live pushes (the assistant message is persisted after the turn
    /// completes); present on history entries. The backend emits an integer
    /// (`Message.id: int`), so the wire type is a number.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<u64>,
    /// Role of the owning message (history entries only, e.g. `assistant`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// Presentation kind: image, video, audio or file.
    pub kind: AttachmentKind,
    /// MIME type of the media.
    pub mime_type: String,
    /// Original filename (metadata only; the on-disk name is a backend uuid).
    pub filename: String,
    /// File size in bytes (`0` for `url` sources the backend did not fetch).
    pub size: u64,
    /// Whether `payload` is a local storage path or a remote URL.
    pub source: AttachmentSource,
    /// The path-or-url the bytes can be loaded from.
    pub payload: String,
    /// Optional display caption supplied with the media.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
}

/// One user-upload registration inside a `request` frame (desktop media
/// capability): the absolute path of the file the desktop copied into the
/// uploads directory, plus display metadata. The backend treats the path as
/// untrusted input (canonicalize, prefix assert, symlink rejection, uuid
/// rename); the original filename survives as metadata only.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct RequestAttachment {
    /// Absolute path of the uploaded file inside the backend uploads dir.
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
    /// Marks this entry as the downscaled describe-copy of a larger image
    /// (media vision feature): the desktop also uploads a ≤10 MB jpeg copy
    /// next to an oversized original, flagged with this field, so the
    /// backend's vision path describes the copy while the original keeps
    /// preview/lightbox. Omitted (absent = false) on ordinary uploads; a
    /// backend that predates the flag ignores the unknown per-item field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub describe_copy: Option<bool>,
}

/// Messages the IDE writes to the backend's stdin.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    /// Handshake; must be the first client message.
    Initialize {
        protocol_version: ProtocolVersion,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client: Option<ClientInfo>,
        /// Feature flags ({"thoughts": true, "subagents": true}). Old
        /// backends tolerate unknown handshake fields; a missing field
        /// parses as `None`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        capabilities: Option<ClientCapabilities>,
    },
    /// Start LLM work for a prompt with editor context.
    Request {
        request_id: String,
        thread_id: i64,
        prompt: String,
        workspace_root: String,
        /// Editor context is part of every request: absent on parse
        /// (lenient), serialized as explicit `null` when empty, per spec §4.2.
        #[serde(default)]
        active_file: Option<String>,
        #[serde(default)]
        selection: Option<Selection>,
        #[serde(default)]
        cursor_position: Option<CursorPosition>,
        #[serde(default)]
        language_id: Option<String>,
        /// Optional per-request model override. The value uses the id space
        /// the `models_result` listing reports (`name` within a `provider`).
        /// Absent on parse and omitted on serialize when `None`, so a request
        /// frame without a selection stays exactly as it was.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        /// User uploads registered for this turn (opt-in via
        /// `capabilities.media`). Omitted on serialize when empty so a
        /// request without attachments stays byte-identical to the pre-media
        /// wire shape; the backend validates every path on receipt.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attachments: Option<Vec<RequestAttachment>>,
    },
    /// Structured model catalog request, answered by one `models_result`
    /// frame. Advertised by `ready.capabilities.models` (a backend that does
    /// not carry the flag answers `unknown_message`). `request_id` is
    /// mandatory: the answer is correlated to it and a frame without one is
    /// rejected as `malformed_request`. `thread_id` is optional and picks
    /// which thread the answer's `active` flag is computed for; when absent
    /// the backend uses thread `0`.
    Models {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<i64>,
    },
    /// Lightweight catch-up: ask the backend to re-emit the effective
    /// working directory of a thread as a `cwd_update` frame (opt-in via
    /// `capabilities.cwd_updates`; the backend answers `unknown_message`
    /// otherwise, which the reader tolerates). Lets a client resync without
    /// the backend tracking re-emission state.
    GetCwd { thread_id: i64 },
    /// History recovery for the media feature (opt-in via
    /// `capabilities.media`): ask the backend for one thread's persisted
    /// attachment metadata, answered by one `attachments_result` frame.
    /// This is the single recovery path for history: live `attachment`
    /// pushes are best-effort only, and background/scheduled media has no
    /// terminal frame to drain at all. `request_id` is mandatory: the answer
    /// is correlated to it. Advertised by `ready.capabilities.media` (a
    /// backend without the flag answers `unknown_message`).
    GetAttachments { request_id: String, thread_id: i64 },
    /// Cancel one in-flight request, targeted by id.
    Cancel { request_id: String },
    /// Graceful termination.
    Shutdown {},
}

/// Coarse request lifecycle state (`status` messages carry no content).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StatusState {
    Queued,
    Running,
}

impl StatusState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
        }
    }
}

impl fmt::Display for StatusState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One entry of a `models_result` catalog. Field names travel as
/// `snake_case` on the wire, matching the backend's listing schema.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelEntry {
    /// Model id within its provider (the value a `request.model` carries).
    pub name: String,
    pub provider: String,
    /// Human-readable label without the active-selection marker.
    pub display_name: String,
    /// `true` for the model currently selected on the answering thread.
    pub active: bool,
    /// Whether the model can serve image generation.
    pub image_generation: bool,
}

/// Account-level default chat selection reported by `models_result`.
/// It is the fallback a fresh thread would run on, never a thread override.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DefaultModel {
    pub provider: String,
    pub model: String,
}

/// Messages the backend writes to stdout.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    /// Handshake accepted; the negotiated version is echoed back.
    Ready {
        protocol_version: ProtocolVersion,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        server: Option<ServerInfo>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        capabilities: Option<Capabilities>,
    },
    /// Coarse lifecycle update for a request (`queued`/`running` only).
    Status {
        request_id: String,
        state: StatusState,
    },
    /// Mid-turn subagent progress for a request (opt-in via
    /// `capabilities.subagents` at handshake). NON-terminal: it must never
    /// end the request lifecycle — it flows through the reader like any
    /// server message and only updates frontend state. `name` is optional
    /// and currently unused by consumers; unknown extra fields are ignored.
    AgentEvent {
        request_id: String,
        event: AgentEventKind,
        #[serde(default)]
        active: u64,
        #[serde(default)]
        total: u64,
        #[serde(default)]
        name: Option<String>,
        /// Unique per-instance subagent id (the backend mints a fresh value
        /// per spawned instance). Optional: an older backend omits it and an
        /// older client ignores the unknown field, so the frame stays
        /// forward/backward compatible. Two same-named subagents running
        /// concurrently stay distinguishable only through this id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
    },
    /// Foreground tool-call lifecycle for a request (opt-in via
    /// `capabilities.tool_events` at handshake). NON-terminal: like
    /// `status`/`agent_event` it flows through the reader as a pure
    /// frontend-state update and must never end the request lifecycle.
    ///
    /// `phase` is `start` (carrying `name` and the model-supplied `args`) or
    /// `end` (carrying `name`, a boolean `ok`, and an optional
    /// `result_preview`). Background tool runs and interface-less
    /// (sub-agent-internal) calls emit no frame at all.
    ///
    /// For a delegation tool call (`delegate_task`) the frame also carries
    /// the human-readable `subagent_name` label the model supplied (null
    /// when it did not). Optional: an older backend omits the field and an
    /// older client ignores it, so the frame stays forward/backward
    /// compatible.
    ///
    /// The backend bounds both payloads at 2000 characters: an oversized
    /// `args` mapping is replaced by `{"_truncated": true}` and an oversized
    /// `result_preview` is sliced to its first 2000 characters. This type
    /// carries either value verbatim and performs no re-validation, so a
    /// payload of any size (or with unknown fields) still parses.
    ToolEvent {
        request_id: String,
        phase: ToolEventPhase,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        args: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ok: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result_preview: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagent_name: Option<String>,
    },
    /// Live text chunk for a request whose turn is still running (opt-in via
    /// `capabilities.streaming` at handshake). NON-terminal: like
    /// `status`/`agent_event` it must never end the request lifecycle — the
    /// final `result` frame carries the authoritative full text and
    /// overwrites whatever the deltas accumulated. `text` is the incremental
    /// chunk, not the body accumulated so far; consumers append.
    Delta {
        request_id: String,
        thread_id: i64,
        text: String,
    },
    /// Final successful answer; terminal for its `request_id`.
    Result {
        request_id: String,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        /// Token accounting for the turn; missing → `None`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
        /// Raw LLM reasoning for the turn (≤64KB backend-capped);
        /// missing → `None`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thoughts: Option<String>,
    },
    /// Out-of-band continuation answer for a background tool task (opt-in via
    /// `capabilities.background_messages` at handshake). It carries no request
    /// id: the parent request that spawned the background work has already
    /// ended with its own `result` frame, so this frame routes by `thread_id`
    /// alone and must never touch any request lifecycle. `model`/`provider`
    /// label the reply when the continuation model is known; `thoughts`
    /// carries the continuation turn's reasoning when the backend captured
    /// it (both optional, absent → `None`).
    Message {
        thread_id: i64,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thoughts: Option<String>,
    },
    /// Effective working directory of the agent state for a thread (opt-in
    /// via `capabilities.cwd_updates` at handshake). NON-terminal,
    /// thread-scoped, pure frontend-state update: like `status`/`agent_event`
    /// it must never affect a request lifecycle. `cwd` is the value the
    /// backend's `get_effective_working_dir` chain resolves to (thread
    /// override → user default → application default, expanduser-normalized).
    CwdUpdate { thread_id: i64, cwd: String },
    /// Agent-initiated thread rename (opt-in via `capabilities.thread_renames`
    /// at handshake). NON-terminal, thread-scoped, pure frontend-state
    /// update: like `cwd_update`/`message` it carries no request id and must
    /// never affect a request lifecycle. `name` is the new thread title.
    ThreadRenamed { thread_id: i64, name: String },
    /// The `show_file` tool asked the client to display an existing file
    /// (opt-in via `capabilities.file_viewer` at handshake). NON-terminal,
    /// thread-scoped, pure frontend-state update: like `cwd_update` /
    /// `thread_renamed` it carries no request lifecycle. `request_id` is the
    /// owning request when the tool ran inside one and `null` otherwise (the
    /// same key-always-written shape as `error`); `path` is a canonical
    /// absolute path the backend already verified is an existing regular
    /// file. Like `attachment`, the payload may carry `null` in `request_id`,
    /// so the `Option` field is spelled out on the wire rather than skipped.
    ShowFile {
        #[serde(default)]
        request_id: Option<String>,
        thread_id: i64,
        path: String,
    },
    /// Answer to one `models` request: the structured model catalog.
    /// `models` is the same listing, in the same order, that the bare
    /// `/model` command renders as text, with the active-selection marker
    /// turned into the `active` flag. `default` is the account-level fallback
    /// (never the thread override) and is `null` when no chat provider is
    /// configured; the key is always written, and a frame that omits it still
    /// parses (→ `None`).
    ModelsResult {
        request_id: String,
        models: Vec<ModelEntry>,
        #[serde(default)]
        default: Option<DefaultModel>,
    },
    /// Live-push media attachment for a thread (opt-in via
    /// `capabilities.media` at handshake). NON-terminal, thread-scoped like
    /// `tool_event`: it must never end a request's lifecycle. For an
    /// interactive turn the body carries the owning `request_id` (the
    /// correlation rule is the tool-event one); for scheduled and background
    /// turns the `request_id` is `null` and the frame correlates by
    /// `thread_id` alone. The backend drains these before the terminal
    /// `result` frame, exactly like `tool_event`. The full body shape is
    /// [`Attachment`]; history entries of the same shape arrive on
    /// [`ServerMessage::AttachmentsResult`].
    Attachment {
        #[serde(flatten)]
        attachment: Attachment,
    },
    /// Answer to one `get_attachments` request: one flat entry per persisted
    /// attachment of the thread, each carrying the owning `message_id` and
    /// `role` (the live-push fields `request_id`/`thread_id` ride on this
    /// frame instead). Correlated by `request_id` like `models_result`; the
    /// frame never resolves or consumes a request's lifecycle.
    AttachmentsResult {
        request_id: String,
        thread_id: i64,
        #[serde(default)]
        attachments: Vec<Attachment>,
    },
    /// Failure for a request or a global failure (`request_id: null`).
    Error {
        /// `None` serializes as explicit `request_id: null` (global error),
        /// matching the fixtures; `default` keeps parsing lenient.
        #[serde(default)]
        request_id: Option<String>,
        code: ErrorCode,
        /// Present only on `code = unsupported_protocol_version`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        server_protocol_version: Option<u64>,
        message: String,
    },
}

/// Machine-readable error codes defined by protocol v1, plus the
/// frontend-facing codes the real backend emits for slash-command failures
/// (`invalid_request`, `backend_error`, `rate_limited`). Those three are not
/// in the frozen v1 set, but the backend already sends them on the wire, so
/// they must parse: an unparseable frame is dropped by the reader and the
/// request would never reach a terminal event.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    UnsupportedProtocolVersion,
    NotInitialized,
    MalformedRequest,
    UnknownMessage,
    UnknownRequest,
    Cancelled,
    RequestFailed,
    /// Backend command or validation failure (frontend-facing form of the
    /// internal `invalid_argument`).
    InvalidRequest,
    /// Provider-side failure surfaced by the shared exception handler.
    BackendError,
    /// Provider rate limiting (the frame may carry a retry hint).
    RateLimited,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// the frontend-facing codes the real backend emits
    /// for slash-command failures must parse, or the reader drops the frame
    /// and the request never terminates.
    #[test]
    fn frontend_facing_error_codes_parse() {
        let frame =
            r#"{"type":"error","request_id":"r1","code":"invalid_request","message":"bad args"}"#;
        match serde_json::from_str::<ServerMessage>(frame).expect("invalid_request parses") {
            ServerMessage::Error { code, message, .. } => {
                assert_eq!(code, ErrorCode::InvalidRequest);
                assert_eq!(message, "bad args");
            }
            other => panic!("expected Error, got {other:?}"),
        }

        for (wire, expected) in [
            ("backend_error", ErrorCode::BackendError),
            ("rate_limited", ErrorCode::RateLimited),
        ] {
            let frame =
                format!(r#"{{"type":"error","request_id":"r1","code":"{wire}","message":"m"}}"#);
            match serde_json::from_str::<ServerMessage>(&frame).expect("code parses") {
                ServerMessage::Error { code, .. } => assert_eq!(code, expected),
                other => panic!("expected Error, got {other:?}"),
            }
        }
    }

    /// The frozen v1 codes keep parsing exactly as before.
    #[test]
    fn protocol_v1_error_codes_still_parse() {
        let frame =
            r#"{"type":"error","request_id":"r1","code":"request_failed","message":"boom"}"#;
        match serde_json::from_str::<ServerMessage>(frame).expect("request_failed parses") {
            ServerMessage::Error { code, .. } => assert_eq!(code, ErrorCode::RequestFailed),
            other => panic!("expected Error, got {other:?}"),
        }
    }

    /// Result frame: every field present parses with exact values.
    #[test]
    fn result_usage_thoughts_full_parse() {
        let frame = r#"{
            "type": "result",
            "request_id": "r1",
            "content": "answer",
            "usage": {"input_tokens": 120, "output_tokens": 45, "context_window": 200000},
            "thoughts": "step by step..."
        }"#;
        match serde_json::from_str::<ServerMessage>(frame).expect("full result parses") {
            ServerMessage::Result {
                usage, thoughts, ..
            } => {
                assert_eq!(
                    usage,
                    Some(Usage {
                        input_tokens: 120,
                        output_tokens: 45,
                        context_window: Some(200000),
                    })
                );
                assert_eq!(thoughts.as_deref(), Some("step by step..."));
            }
            other => panic!("expected Result, got {other:?}"),
        }
    }

    /// Result frame: partial shapes. `context_window` may be null and
    /// `thoughts` may be present without `usage` (and vice versa).
    #[test]
    fn result_usage_thoughts_partial_parse() {
        let null_window = r#"{
            "type": "result",
            "request_id": "r1",
            "content": "a",
            "usage": {"input_tokens": 1, "output_tokens": 2, "context_window": null}
        }"#;
        match serde_json::from_str::<ServerMessage>(null_window).expect("null window parses") {
            ServerMessage::Result {
                usage, thoughts, ..
            } => {
                assert_eq!(
                    usage,
                    Some(Usage {
                        input_tokens: 1,
                        output_tokens: 2,
                        context_window: None,
                    })
                );
                assert_eq!(thoughts, None);
            }
            other => panic!("expected Result, got {other:?}"),
        }

        let thoughts_only = r#"{
            "type": "result",
            "request_id": "r1",
            "content": "a",
            "thoughts": "hm"
        }"#;
        match serde_json::from_str::<ServerMessage>(thoughts_only).expect("thoughts-only parses") {
            ServerMessage::Result {
                usage, thoughts, ..
            } => {
                assert_eq!(usage, None);
                assert_eq!(thoughts.as_deref(), Some("hm"));
            }
            other => panic!("expected Result, got {other:?}"),
        }
    }

    /// Result frame: absent usage/thoughts keep parsing (old backend).
    #[test]
    fn result_usage_thoughts_absent_parse() {
        let frame =
            r#"{"type":"result","request_id":"r1","content":"a","model":"m","provider":"p"}"#;
        match serde_json::from_str::<ServerMessage>(frame).expect("absent fields parse") {
            ServerMessage::Result {
                usage, thoughts, ..
            } => {
                assert_eq!(usage, None);
                assert_eq!(thoughts, None);
            }
            other => panic!("expected Result, got {other:?}"),
        }
    }

    /// Result frame: unknown extra fields are ignored.
    #[test]
    fn result_extra_unknown_fields_ignored() {
        let frame = r#"{
            "type": "result",
            "request_id": "r1",
            "content": "a",
            "usage": {"input_tokens": 3, "output_tokens": 4, "context_window": 8},
            "thoughts": "t",
            "future_thing": {"nested": [1, 2, 3]}
        }"#;
        match serde_json::from_str::<ServerMessage>(frame).expect("extra fields ignored") {
            ServerMessage::Result {
                usage, thoughts, ..
            } => {
                assert_eq!(
                    usage,
                    Some(Usage {
                        input_tokens: 3,
                        output_tokens: 4,
                        context_window: Some(8),
                    })
                );
                assert_eq!(thoughts.as_deref(), Some("t"));
            }
            other => panic!("expected Result, got {other:?}"),
        }
    }

    /// Handshake: the client's initialize frame carries
    /// `capabilities: {"thoughts": true, "subagents": true,
    /// "background_messages": true, "cwd_updates": true, "streaming": true,
    /// "thread_renames": true, "tool_events": true, "media": true,
    /// "file_viewer": true}` on the wire, protocol_version 1.
    #[test]
    fn initialize_serializes_client_capabilities() {
        let msg = ClientMessage::Initialize {
            protocol_version: ProtocolVersion::CURRENT,
            client: Some(ClientInfo {
                name: "chibi-tui".into(),
                version: "0.1.0".into(),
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
        };
        let line = serde_json::to_string(&msg).expect("initialize serializes");
        let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
        assert_eq!(value["protocol_version"], 1);
        assert_eq!(value["capabilities"]["thoughts"], true);
        assert_eq!(value["capabilities"]["subagents"], true);
        assert_eq!(value["capabilities"]["background_messages"], true);
        assert_eq!(value["capabilities"]["cwd_updates"], true);
        assert_eq!(value["capabilities"]["streaming"], true);
        assert_eq!(value["capabilities"]["thread_renames"], true);
        assert_eq!(value["capabilities"]["tool_events"], true);
        assert_eq!(value["capabilities"]["file_viewer"], true);

        // Deserializing it back keeps the capabilities (round-trip sanity).
        match serde_json::from_str::<ClientMessage>(&line).expect("round-trips") {
            ClientMessage::Initialize { capabilities, .. } => {
                assert_eq!(
                    capabilities,
                    Some(ClientCapabilities {
                        thoughts: true,
                        subagents: true,
                        background_messages: true,
                        cwd_updates: true,
                        streaming: true,
                        thread_renames: true,
                        tool_events: true,
                        media: true,
                        file_viewer: true,
                    })
                );
            }
            other => panic!("expected Initialize, got {other:?}"),
        }
    }

    /// A multi-line prompt travels the JSONL wire with its newlines intact:
    /// serialized as escaped `\\n` inside the one physical frame line (a raw
    /// newline would break the line framing the backend reads stdin with)
    /// and parsed back verbatim. Pins the prompt-corruption class of bugs:
    /// a draft shown as two lines must never reach the backend glued into
    /// one word-merged line.
    #[test]
    fn request_prompt_newlines_serialize_escaped_and_round_trip() {
        let msg = ClientMessage::Request {
            request_id: "req-multi-line".into(),
            thread_id: 7,
            prompt: "line one\nline two".into(),
            workspace_root: "/tmp".into(),
            active_file: None,
            selection: None,
            cursor_position: None,
            language_id: None,
            model: None,
            attachments: None,
        };
        let line = serde_json::to_string(&msg).expect("request serializes");
        assert!(
            !line.contains('\n'),
            "the wire frame must stay ONE physical line: {line}"
        );
        assert!(
            line.contains("line one\\nline two"),
            "the newline must travel as an escaped sequence, never dropped: {line}"
        );
        match serde_json::from_str::<ClientMessage>(&line).expect("frame parses") {
            ClientMessage::Request { prompt, .. } => {
                assert_eq!(
                    prompt, "line one\nline two",
                    "the backend parses back the same multi-line prompt"
                );
            }
            other => panic!("expected Request, got {other:?}"),
        }
    }

    /// The out-of-band continuation frame parses leniently: only    /// The out-of-band continuation frame parses leniently: only
    /// `thread_id` and `content` are required, optional fields default to
    /// `None`, and serialization round-trips with `message` as the type tag.
    #[test]
    fn background_message_frame_parses_and_round_trips() {
        let full = r#"{"type":"message","thread_id":7,"content":"done","model":"m","provider":"p","thoughts":"t"}"#;
        match serde_json::from_str::<ServerMessage>(full).expect("full message frame parses") {
            ServerMessage::Message {
                thread_id,
                content,
                model,
                provider,
                thoughts,
            } => {
                assert_eq!(thread_id, 7);
                assert_eq!(content, "done");
                assert_eq!(model.as_deref(), Some("m"));
                assert_eq!(provider.as_deref(), Some("p"));
                assert_eq!(thoughts.as_deref(), Some("t"));
            }
            other => panic!("expected Message, got {other:?}"),
        }

        let bare = r#"{"type":"message","thread_id":9,"content":"hi"}"#;
        match serde_json::from_str::<ServerMessage>(bare).expect("bare message frame parses") {
            ServerMessage::Message {
                thread_id,
                content,
                model,
                provider,
                thoughts,
            } => {
                assert_eq!(thread_id, 9);
                assert_eq!(content, "hi");
                assert_eq!(model, None);
                assert_eq!(provider, None);
                assert_eq!(thoughts, None);
            }
            other => panic!("expected Message, got {other:?}"),
        }

        let msg = ServerMessage::Message {
            thread_id: 11,
            content: "answer".into(),
            model: None,
            provider: Some("openai".into()),
            thoughts: None,
        };
        let line = serde_json::to_string(&msg).expect("message serializes");
        let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
        assert_eq!(value["type"], "message");
        assert_eq!(value["thread_id"], 11);
        assert_eq!(value["provider"], "openai");
        assert!(
            value.get("model").is_none(),
            "None optionals stay off the wire"
        );
        assert!(
            value.get("thoughts").is_none(),
            "None optionals stay off the wire"
        );
    }

    /// An old fixture initialize without capabilities still parses.
    #[test]
    fn initialize_without_capabilities_parses() {
        let frame = r#"{"type":"initialize","protocol_version":1}"#;
        match serde_json::from_str::<ClientMessage>(frame).expect("legacy initialize parses") {
            ClientMessage::Initialize { capabilities, .. } => assert_eq!(capabilities, None),
            other => panic!("expected Initialize, got {other:?}"),
        }
    }

    /// agent_event frame: every field present parses with exact values.
    #[test]
    fn agent_event_full_parse() {
        let frame = r#"{
            "type": "agent_event",
            "request_id": "r1",
            "event": "started",
            "active": 2,
            "total": 5,
            "name": "researcher"
        }"#;
        match serde_json::from_str::<ServerMessage>(frame).expect("full agent_event parses") {
            ServerMessage::AgentEvent {
                request_id,
                event,
                active,
                total,
                name,
                id,
            } => {
                assert_eq!(request_id, "r1");
                assert_eq!(event, AgentEventKind::Started);
                assert_eq!(active, 2);
                assert_eq!(total, 5);
                assert_eq!(name.as_deref(), Some("researcher"));
                assert_eq!(id, None, "a v1 backend without per-instance ids");
            }
            other => panic!("expected AgentEvent, got {other:?}"),
        }
    }

    /// agent_event frame: minimal shape without `name` (optional field).
    #[test]
    fn agent_event_minimal_parse() {
        let frame =
            r#"{"type":"agent_event","request_id":"r1","event":"finished","active":0,"total":3}"#;
        match serde_json::from_str::<ServerMessage>(frame).expect("minimal agent_event parses") {
            ServerMessage::AgentEvent {
                request_id,
                event,
                active,
                total,
                name,
                id,
            } => {
                assert_eq!(request_id, "r1");
                assert_eq!(event, AgentEventKind::Finished);
                assert_eq!(active, 0);
                assert_eq!(total, 3);
                assert_eq!(name, None);
                assert_eq!(id, None);
            }
            other => panic!("expected AgentEvent, got {other:?}"),
        }
    }

    /// agent_event frame: missing optional/optional-ish fields default
    /// tolerantly (`active`/`total` to 0, `name` to None).
    #[test]
    fn agent_event_defaults_tolerant_parse() {
        let frame = r#"{"type":"agent_event","request_id":"r1","event":"started"}"#;
        match serde_json::from_str::<ServerMessage>(frame).expect("tolerant agent_event parses") {
            ServerMessage::AgentEvent {
                event,
                active,
                total,
                name,
                ..
            } => {
                assert_eq!(event, AgentEventKind::Started);
                assert_eq!(active, 0);
                assert_eq!(total, 0);
                assert_eq!(name, None);
            }
            other => panic!("expected AgentEvent, got {other:?}"),
        }
    }

    /// agent_event frame: unknown extra fields are ignored (forward
    /// compatibility), known fields keep their values.
    #[test]
    fn agent_event_extra_unknown_fields_ignored() {
        let frame = r#"{
            "type": "agent_event",
            "request_id": "r1",
            "event": "finished",
            "active": 1,
            "total": 2,
            "name": null,
            "future_thing": {"nested": [1, 2, 3]}
        }"#;
        match serde_json::from_str::<ServerMessage>(frame).expect("extra fields ignored") {
            ServerMessage::AgentEvent {
                event,
                active,
                total,
                name,
                ..
            } => {
                assert_eq!(event, AgentEventKind::Finished);
                assert_eq!(active, 1);
                assert_eq!(total, 2);
                assert_eq!(name, None);
            }
            other => panic!("expected AgentEvent, got {other:?}"),
        }
    }

    /// agent_event frame: a bad `event` value fails the parse — strict enum
    /// policy, matching every other wire enum in this module. The reader's
    /// diag-warning path (task-1 hardening) catches the dropped line.
    #[test]
    fn agent_event_bad_event_value_fails_parse() {
        let frame = r#"{"type":"agent_event","request_id":"r1","event":"exploded"}"#;
        assert!(
            serde_json::from_str::<ServerMessage>(frame).is_err(),
            "unknown event kind must not parse"
        );
    }

    /// agent_event frames survive a serde round-trip with values intact.
    #[test]
    fn agent_event_round_trips() {
        let frame = r#"{"type":"agent_event","request_id":"r1","event":"started","active":2,"total":5,"name":"scout"}"#;
        let msg: ServerMessage = serde_json::from_str(frame).expect("parses");
        let line = serde_json::to_string(&msg).expect("serializes");
        match serde_json::from_str::<ServerMessage>(&line).expect("round-trips") {
            ServerMessage::AgentEvent {
                request_id,
                event,
                active,
                total,
                name,
                id,
            } => {
                assert_eq!(request_id, "r1");
                assert_eq!(event, AgentEventKind::Started);
                assert_eq!(active, 2);
                assert_eq!(total, 5);
                assert_eq!(name.as_deref(), Some("scout"));
                assert_eq!(id, None);
            }
            other => panic!("expected AgentEvent, got {other:?}"),
        }
    }

    /// `tool_event` frame: the `start` shape carries `name` and `args`; the
    /// `end` shape carries `name`, `ok` and an optional `result_preview`.
    /// Both round-trip byte-compatibly (absent optionals stay off the wire).
    #[test]
    fn tool_event_start_and_end_parse_and_round_trip() {
        let start = r#"{"type":"tool_event","request_id":"r1","phase":"start","name":"read_file","args":{"file_path":"/tmp/notes.md"}}"#;
        let msg: ServerMessage = serde_json::from_str(start).expect("start parses");
        match &msg {
            ServerMessage::ToolEvent {
                request_id,
                phase,
                name,
                args,
                ok,
                result_preview,
                subagent_name,
            } => {
                assert_eq!(request_id, "r1");
                assert_eq!(*phase, ToolEventPhase::Start);
                assert_eq!(name, "read_file");
                assert_eq!(args.as_ref().unwrap()["file_path"], "/tmp/notes.md");
                assert_eq!(*ok, None);
                assert_eq!(*result_preview, None);
                assert_eq!(*subagent_name, None, "a non-delegation call is unlabeled");
            }
            other => panic!("expected ToolEvent, got {other:?}"),
        }
        assert_eq!(
            serde_json::to_value(&msg).unwrap(),
            serde_json::from_str::<serde_json::Value>(start).unwrap(),
            "the start frame re-serializes without inventing ok/result_preview"
        );

        let end = r##"{"type":"tool_event","request_id":"r1","phase":"end","name":"read_file","ok":true,"result_preview":"# Notes"}"##;
        let msg: ServerMessage = serde_json::from_str(end).expect("end parses");
        match &msg {
            ServerMessage::ToolEvent {
                phase,
                name,
                args,
                ok,
                result_preview,
                ..
            } => {
                assert_eq!(*phase, ToolEventPhase::End);
                assert_eq!(name, "read_file");
                assert_eq!(*ok, Some(true));
                assert_eq!(result_preview.as_deref(), Some("# Notes"));
                assert_eq!(*args, None);
            }
            other => panic!("expected ToolEvent, got {other:?}"),
        }
        assert_eq!(
            serde_json::to_value(&msg).unwrap(),
            serde_json::from_str::<serde_json::Value>(end).unwrap(),
            "the end frame re-serializes without inventing args"
        );
    }

    /// `tool_event` frame: an `end` without `result_preview` (the backend
    /// omits it when there is nothing to preview) and a `start` with an empty
    /// args mapping both parse tolerantly.
    #[test]
    fn tool_event_tolerates_absent_preview_and_empty_args() {
        let end =
            r#"{"type":"tool_event","request_id":"r2","phase":"end","name":"bash","ok":false}"#;
        match serde_json::from_str::<ServerMessage>(end).expect("preview-less end parses") {
            ServerMessage::ToolEvent {
                phase,
                ok,
                result_preview,
                args,
                ..
            } => {
                assert_eq!(phase, ToolEventPhase::End);
                assert_eq!(ok, Some(false));
                assert_eq!(result_preview, None);
                assert_eq!(args, None);
            }
            other => panic!("expected ToolEvent, got {other:?}"),
        }

        let start =
            r#"{"type":"tool_event","request_id":"r2","phase":"start","name":"bash","args":{}}"#;
        match serde_json::from_str::<ServerMessage>(start).expect("empty-args start parses") {
            ServerMessage::ToolEvent { args, ok, .. } => {
                assert_eq!(args, Some(serde_json::json!({})));
                assert_eq!(ok, None);
            }
            other => panic!("expected ToolEvent, got {other:?}"),
        }
    }

    /// The tolerance contract: a `tool_event` carrying fields this client does
    /// not know (a forward protocol addition) still parses and keeps every
    /// known value.
    #[test]
    fn tool_event_extra_unknown_fields_ignored() {
        let frame = r#"{
            "type": "tool_event",
            "request_id": "r1",
            "phase": "end",
            "name": "read_file",
            "ok": true,
            "result_preview": "preview",
            "future_thing": {"nested": [1, 2, 3]},
            "duration_ms": 42
        }"#;
        match serde_json::from_str::<ServerMessage>(frame).expect("extra fields ignored") {
            ServerMessage::ToolEvent {
                request_id,
                phase,
                name,
                ok,
                result_preview,
                ..
            } => {
                assert_eq!(request_id, "r1");
                assert_eq!(phase, ToolEventPhase::End);
                assert_eq!(name, "read_file");
                assert_eq!(ok, Some(true));
                assert_eq!(result_preview.as_deref(), Some("preview"));
            }
            other => panic!("expected ToolEvent, got {other:?}"),
        }
    }

    /// The backend's 2000-char caps travel verbatim: an oversize `args`
    /// mapping arrives as the explicit `{"_truncated": true}` marker and a
    /// 2000-char `result_preview` is carried unmodified (the client performs
    /// no re-validation or re-capping).
    #[test]
    fn tool_event_backend_caps_are_carried_verbatim() {
        let start = r#"{"type":"tool_event","request_id":"r1","phase":"start","name":"bash","args":{"_truncated":true}}"#;
        match serde_json::from_str::<ServerMessage>(start).expect("truncated args parse") {
            ServerMessage::ToolEvent { args, .. } => {
                assert_eq!(args, Some(serde_json::json!({ "_truncated": true })));
            }
            other => panic!("expected ToolEvent, got {other:?}"),
        }

        let preview = "x".repeat(2000);
        let line = serde_json::json!({
            "type": "tool_event",
            "request_id": "r1",
            "phase": "end",
            "name": "bash",
            "ok": true,
            "result_preview": preview,
        })
        .to_string();
        match serde_json::from_str::<ServerMessage>(&line).expect("full-size preview parses") {
            ServerMessage::ToolEvent { result_preview, .. } => {
                assert_eq!(result_preview.as_deref(), Some(preview.as_str()));
                assert_eq!(result_preview.unwrap().chars().count(), 2000);
            }
            other => panic!("expected ToolEvent, got {other:?}"),
        }
    }

    /// `tool_event.subagent_name` (a delegation call's human-readable row
    /// label) parses when present and stays off the wire when absent, so an
    /// old backend frame and a new client (and the reverse) stay compatible.
    #[test]
    fn tool_event_subagent_name_is_optional_and_round_trips() {
        let with = r#"{"type":"tool_event","request_id":"r1","phase":"start","name":"delegate_task","args":{},"subagent_name":"explore-transport"}"#;
        let msg: ServerMessage = serde_json::from_str(with).expect("subagent_name parses");
        match &msg {
            ServerMessage::ToolEvent { subagent_name, .. } => {
                assert_eq!(subagent_name.as_deref(), Some("explore-transport"));
            }
            other => panic!("expected ToolEvent, got {other:?}"),
        }
        assert_eq!(
            serde_json::to_value(&msg).unwrap(),
            serde_json::from_str::<serde_json::Value>(with).unwrap()
        );

        let without = r#"{"type":"tool_event","request_id":"r1","phase":"end","name":"delegate_task","ok":true}"#;
        let msg: ServerMessage = serde_json::from_str(without).expect("legacy frame parses");
        let back = serde_json::to_value(&msg).unwrap();
        assert!(
            back.get("subagent_name").is_none(),
            "an absent subagent_name must not be invented on the wire: {back}"
        );
    }
    /// `request_id`, `phase` and `name` are required on `tool_event`: a frame
    /// missing any of them fails at the type level, and an unknown `phase`
    /// value is rejected (strict enum policy, like every other wire enum).
    #[test]
    fn tool_event_missing_required_fields_and_bad_phase_fail_parse() {
        for frame in [
            r#"{"type":"tool_event","phase":"start","name":"bash"}"#,
            r#"{"type":"tool_event","request_id":"r1","name":"bash"}"#,
            r#"{"type":"tool_event","request_id":"r1","phase":"start"}"#,
            r#"{"type":"tool_event","request_id":"r1","phase":"exploded","name":"bash"}"#,
        ] {
            assert!(
                serde_json::from_str::<ServerMessage>(frame).is_err(),
                "must not parse: {frame}"
            );
        }
    }

    /// `agent_event` with a per-instance `id` parses and carries the id
    /// through a round-trip; without it the field stays off the wire.
    #[test]
    fn agent_event_id_parses_and_round_trips() {
        let with_id = r#"{"type":"agent_event","request_id":"r1","event":"started","active":1,"total":1,"name":"gpt-example","id":"5f0d6c1e4b8a4c2f8e7d3a1b9c0d2e4f"}"#;
        let msg: ServerMessage = serde_json::from_str(with_id).expect("id-bearing frame parses");
        match &msg {
            ServerMessage::AgentEvent { id, .. } => {
                assert_eq!(id.as_deref(), Some("5f0d6c1e4b8a4c2f8e7d3a1b9c0d2e4f"));
            }
            other => panic!("expected AgentEvent, got {other:?}"),
        }
        assert_eq!(
            serde_json::to_value(&msg).unwrap(),
            serde_json::from_str::<serde_json::Value>(with_id).unwrap()
        );

        let without_id = r#"{"type":"agent_event","request_id":"r1","event":"finished","active":0,"total":1,"name":"gpt-example"}"#;
        let msg: ServerMessage = serde_json::from_str(without_id).expect("legacy frame parses");
        let back = serde_json::to_value(&msg).unwrap();
        assert!(
            back.get("id").is_none(),
            "an absent id must not be invented on the wire: {back}"
        );
    }

    /// The `delta` frame parses exactly (request-scoped, non-terminal) and
    /// round-trips with `delta` as the type tag.
    #[test]
    fn delta_frame_parses_and_round_trips() {
        let frame = r#"{"type":"delta","request_id":"r1","thread_id":42,"text":"hel"}"#;
        let msg: ServerMessage = serde_json::from_str(frame).expect("delta parses");
        assert_eq!(
            msg,
            ServerMessage::Delta {
                request_id: "r1".into(),
                thread_id: 42,
                text: "hel".into(),
            }
        );
        let line = serde_json::to_string(&msg).expect("serializes");
        assert_eq!(
            line,
            r#"{"type":"delta","request_id":"r1","thread_id":42,"text":"hel"}"#
        );
    }

    /// delta frame: unknown extra fields are ignored (forward compatibility),
    /// known fields keep their values.
    #[test]
    fn delta_extra_unknown_fields_ignored() {
        let frame = r#"{
            "type": "delta",
            "request_id": "r1",
            "thread_id": 42,
            "text": "chunk",
            "future_thing": {"nested": [1, 2, 3]}
        }"#;
        match serde_json::from_str::<ServerMessage>(frame).expect("extra fields ignored") {
            ServerMessage::Delta {
                request_id,
                thread_id,
                text,
            } => {
                assert_eq!(request_id, "r1");
                assert_eq!(thread_id, 42);
                assert_eq!(text, "chunk");
            }
            other => panic!("expected Delta, got {other:?}"),
        }
    }

    /// delta frame: `request_id`/`thread_id`/`text` are all required — a
    /// frame missing any of them fails the parse (the reader drops it and
    /// traces it), never silently mapping to an empty/default value.
    #[test]
    fn delta_missing_required_fields_fail_parse() {
        for frame in [
            r#"{"type":"delta","thread_id":42,"text":"x"}"#,
            r#"{"type":"delta","request_id":"r1","text":"x"}"#,
            r#"{"type":"delta","request_id":"r1","thread_id":42}"#,
            r#"{"type":"delta"}"#,
        ] {
            assert!(
                serde_json::from_str::<ServerMessage>(frame).is_err(),
                "missing-field delta must not parse: {frame}"
            );
        }
    }

    /// An old-style capabilities object without `streaming` still parses:
    /// `#[serde(default)]` maps the absent flag to `false` instead of
    /// failing the handshake parse (backward compatibility with frames
    /// written before the flag existed).
    #[test]
    fn initialize_capabilities_without_streaming_parse_with_default_false() {
        let frame = r#"{"type":"initialize","protocol_version":1,"capabilities":{"thoughts":true,"subagents":true,"background_messages":true,"cwd_updates":true}}"#;
        match serde_json::from_str::<ClientMessage>(frame).expect("old capabilities parse") {
            ClientMessage::Initialize { capabilities, .. } => {
                let caps = capabilities.expect("capabilities present");
                assert!(!caps.streaming, "absent flag defaults to false");
            }
            other => panic!("expected Initialize, got {other:?}"),
        }
    }

    /// Canonical handshake frames carry only the flags the client opted
    /// into: absent flags parse as `false` AND are omitted again on
    /// re-serialization, so a partial capability object round-trips to the
    /// exact same bytes (the canonical fixtures' contract).
    #[test]
    fn partial_capability_object_round_trips_without_inventing_flags() {
        let frame =
            r#"{"type":"initialize","protocol_version":1,"capabilities":{"streaming":true}}"#;
        let msg: ClientMessage = serde_json::from_str(frame).expect("partial caps parse");
        match &msg {
            ClientMessage::Initialize { capabilities, .. } => {
                let caps = capabilities.expect("capabilities present");
                assert!(caps.streaming, "declared flag parses true");
                assert!(!caps.thoughts && !caps.subagents, "absent flags mean off");
                assert!(
                    !caps.background_messages && !caps.cwd_updates,
                    "absent flags mean off"
                );
                assert!(
                    !caps.thread_renames && !caps.tool_events,
                    "absent flags mean off"
                );
                assert!(!caps.media && !caps.file_viewer, "absent flags mean off");
            }
            other => panic!("expected Initialize, got {other:?}"),
        }
        let back = serde_json::to_string(&msg).expect("re-serializes");
        assert_eq!(back, frame, "disabled flags must not appear on the wire");
    }

    /// The `cwd_update` frame parses exactly (thread-scoped, non-terminal)
    /// and round-trips with `cwd_update` as the type tag.
    #[test]
    fn cwd_update_frame_parses_and_round_trips() {
        let frame = r#"{"type":"cwd_update","thread_id":42,"cwd":"/Users/dev/chibi"}"#;
        let msg: ServerMessage = serde_json::from_str(frame).expect("cwd_update parses");
        assert_eq!(
            msg,
            ServerMessage::CwdUpdate {
                thread_id: 42,
                cwd: "/Users/dev/chibi".into(),
            }
        );
        let line = serde_json::to_string(&msg).expect("serializes");
        assert_eq!(
            line,
            r#"{"type":"cwd_update","thread_id":42,"cwd":"/Users/dev/chibi"}"#
        );
    }

    /// The `show_file` frame parses with both shapes of `request_id` (an
    /// owning request id and the explicit `null` the backend writes when no
    /// request context exists) and round-trips byte-for-byte, keeping the
    /// `request_id: null` key on the wire. The `file_viewer` capability is a
    /// handshake opt-in like the other flags: absent parses as `false` and
    /// stays off the wire, declared `true` survives.
    #[test]
    fn show_file_frame_parses_and_round_trips() {
        let with_request = r#"{"type":"show_file","request_id":"01HXY9KSHOWFILE","thread_id":7,"path":"/Users/dev/notes.md"}"#;
        let msg: ServerMessage =
            serde_json::from_str(with_request).expect("show_file frame parses");
        assert_eq!(
            msg,
            ServerMessage::ShowFile {
                request_id: Some("01HXY9KSHOWFILE".into()),
                thread_id: 7,
                path: "/Users/dev/notes.md".into(),
            }
        );
        assert_eq!(
            serde_json::to_string(&msg).expect("serializes"),
            with_request
        );

        let background =
            r#"{"type":"show_file","request_id":null,"thread_id":7,"path":"/Users/dev/notes.md"}"#;
        let msg: ServerMessage = serde_json::from_str(background).expect("request_id null parses");
        assert_eq!(
            msg,
            ServerMessage::ShowFile {
                request_id: None,
                thread_id: 7,
                path: "/Users/dev/notes.md".into(),
            }
        );
        assert_eq!(
            serde_json::to_string(&msg).expect("serializes"),
            background,
            "the null request_id key stays on the wire"
        );

        let frame =
            r#"{"type":"initialize","protocol_version":1,"capabilities":{"file_viewer":true}}"#;
        let init: ClientMessage = serde_json::from_str(frame).expect("file_viewer parses");
        match &init {
            ClientMessage::Initialize { capabilities, .. } => {
                let caps = capabilities.expect("capabilities present");
                assert!(caps.file_viewer, "the file_viewer flag parses");
                assert!(
                    !caps.media && !caps.tool_events && !caps.thread_renames,
                    "absent flags mean off"
                );
            }
            other => panic!("expected Initialize, got {other:?}"),
        }
        assert_eq!(
            serde_json::to_string(&init).expect("re-serializes"),
            frame,
            "only the declared flag rides the wire"
        );

        let absent =
            r#"{"type":"initialize","protocol_version":1,"capabilities":{"thoughts":true}}"#;
        match serde_json::from_str::<ClientMessage>(absent).expect("parses") {
            ClientMessage::Initialize { capabilities, .. } => {
                let caps = capabilities.expect("capabilities present");
                assert!(!caps.file_viewer, "absent file_viewer means off");
            }
            other => panic!("expected Initialize, got {other:?}"),
        }
    }

    /// The `get_cwd` catch-up frame serializes the exact wire shape and
    /// round-trips; unknown extra fields are tolerated on parse.
    #[test]
    fn get_cwd_frame_serializes_and_parses() {
        let msg = ClientMessage::GetCwd { thread_id: 42 };
        let line = serde_json::to_string(&msg).expect("get_cwd serializes");
        assert_eq!(line, r#"{"type":"get_cwd","thread_id":42}"#);
        let with_extra = r#"{"type":"get_cwd","thread_id":7,"future_field":1}"#;
        match serde_json::from_str::<ClientMessage>(with_extra).expect("parses") {
            ClientMessage::GetCwd { thread_id } => assert_eq!(thread_id, 7),
            other => panic!("expected GetCwd, got {other:?}"),
        }
    }

    /// The `models` request frame carries a mandatory `request_id` and an
    /// optional `thread_id`: it is omitted from the wire when absent, parses
    /// back to `None`, and the mandatory field is enforced by the type.
    #[test]
    fn models_request_frame_serializes_and_parses() {
        let bare = ClientMessage::Models {
            request_id: "m1".into(),
            thread_id: None,
        };
        let line = serde_json::to_string(&bare).expect("models serializes");
        assert_eq!(line, r#"{"type":"models","request_id":"m1"}"#);
        assert_eq!(
            serde_json::from_str::<ClientMessage>(&line).expect("parses"),
            bare
        );

        let threaded = ClientMessage::Models {
            request_id: "m2".into(),
            thread_id: Some(7),
        };
        let line = serde_json::to_string(&threaded).expect("models serializes");
        assert_eq!(line, r#"{"type":"models","request_id":"m2","thread_id":7}"#);
        assert_eq!(
            serde_json::from_str::<ClientMessage>(&line).expect("parses"),
            threaded
        );

        // `request_id` is required: a frame without it fails at the type
        // level (the backend answers `malformed_request`).
        assert!(serde_json::from_str::<ClientMessage>(r#"{"type":"models"}"#).is_err());
    }

    /// The `models_result` frame parses exactly and round-trips with
    /// `models_result` as the type tag: listing entries keep every field and
    /// the account default keeps its provider/model pair.
    #[test]
    fn models_result_frame_parses_and_round_trips() {
        let frame = r#"{"type":"models_result","request_id":"m1","models":[{"name":"gpt-example","provider":"openai","display_name":"GPT-Example","active":true,"image_generation":false}],"default":{"provider":"openai","model":"gpt-example"}}"#;
        let msg: ServerMessage = serde_json::from_str(frame).expect("models_result parses");
        assert_eq!(
            msg,
            ServerMessage::ModelsResult {
                request_id: "m1".into(),
                models: vec![ModelEntry {
                    name: "gpt-example".into(),
                    provider: "openai".into(),
                    display_name: "GPT-Example".into(),
                    active: true,
                    image_generation: false,
                }],
                default: Some(DefaultModel {
                    provider: "openai".into(),
                    model: "gpt-example".into(),
                }),
            }
        );
        let line = serde_json::to_string(&msg).expect("serializes");
        assert_eq!(line, frame);
    }

    /// `models_result.default` is `null` when no chat provider is configured;
    /// the explicit `null` and an omitted key both parse to `None`.
    #[test]
    fn models_result_default_null_and_absent_parse() {
        for frame in [
            r#"{"type":"models_result","request_id":"m1","models":[],"default":null}"#,
            r#"{"type":"models_result","request_id":"m1","models":[]}"#,
        ] {
            match serde_json::from_str::<ServerMessage>(frame).expect("parses") {
                ServerMessage::ModelsResult {
                    models, default, ..
                } => {
                    assert!(models.is_empty());
                    assert_eq!(default, None);
                }
                other => panic!("expected ModelsResult, got {other:?}"),
            }
        }
    }

    /// `ready.capabilities.models` is a lenient flag: absent means `false`
    /// (old backend), `true` parses as advertised.
    #[test]
    fn capabilities_models_flag_is_lenient() {
        let legacy =
            r#"{"type":"ready","protocol_version":1,"capabilities":{"commands":["/model"]}}"#;
        match serde_json::from_str::<ServerMessage>(legacy).expect("legacy ready parses") {
            ServerMessage::Ready { capabilities, .. } => {
                assert!(!capabilities.expect("caps present").models);
            }
            other => panic!("expected Ready, got {other:?}"),
        }

        let modern = r#"{"type":"ready","protocol_version":1,"capabilities":{"commands":["/model"],"models":true}}"#;
        match serde_json::from_str::<ServerMessage>(modern).expect("modern ready parses") {
            ServerMessage::Ready { capabilities, .. } => {
                assert!(capabilities.expect("caps present").models);
            }
            other => panic!("expected Ready, got {other:?}"),
        }
    }

    /// The live `attachment` frame parses in both correlation shapes: the
    /// request-scoped interactive push (with an owning `request_id`) and the
    /// scheduled/background push (`request_id: null`, routed by thread).
    #[test]
    fn attachment_frame_parses_live_and_background_shapes() {
        let live = r#"{
            "type": "attachment",
            "request_id": "r1",
            "thread_id": 42,
            "message_id": null,
            "kind": "image",
            "mime_type": "image/png",
            "filename": "cover.png",
            "size": 123456,
            "source": "file",
            "payload": "/home/u/chibi-bot/data/media/1/42/uuid.png",
            "caption": null
        }"#;
        match serde_json::from_str::<ServerMessage>(live).expect("live attachment parses") {
            ServerMessage::Attachment { attachment } => {
                assert_eq!(attachment.request_id.as_deref(), Some("r1"));
                assert_eq!(attachment.thread_id, 42);
                assert_eq!(attachment.message_id, None);
                assert_eq!(attachment.kind, AttachmentKind::Image);
                assert_eq!(attachment.mime_type, "image/png");
                assert_eq!(attachment.filename, "cover.png");
                assert_eq!(attachment.size, 123456);
                assert_eq!(attachment.source, AttachmentSource::File);
                assert_eq!(attachment.caption, None);
            }
            other => panic!("expected Attachment, got {other:?}"),
        }

        let background = r#"{
            "type": "attachment",
            "request_id": null,
            "thread_id": 7,
            "message_id": null,
            "kind": "audio",
            "mime_type": "audio/mpeg",
            "filename": "song.mp3",
            "size": 1,
            "source": "url",
            "payload": "https://example.com/song.mp3",
            "caption": "Made for you"
        }"#;
        match serde_json::from_str::<ServerMessage>(background).expect("background parses") {
            ServerMessage::Attachment { attachment } => {
                assert_eq!(attachment.request_id, None);
                assert_eq!(attachment.thread_id, 7);
                assert_eq!(attachment.kind, AttachmentKind::Audio);
                assert_eq!(attachment.source, AttachmentSource::Url);
                assert_eq!(attachment.caption.as_deref(), Some("Made for you"));
            }
            other => panic!("expected Attachment, got {other:?}"),
        }
    }

    /// The `attachments_result` history shape parses: entries carry the
    /// owning `message_id`/`role` as the backend emits them (integer
    /// `Message.id`), no `request_id`, and unknown extras are tolerated
    /// (the backend may grow fields without breaking the client).
    #[test]
    fn attachments_result_history_entries_parse() {
        let frame = r#"{
            "type": "attachments_result",
            "request_id": "ga1",
            "thread_id": 42,
            "attachments": [
                {
                    "message_id": 101,
                    "role": "assistant",
                    "kind": "image",
                    "mime_type": "image/jpeg",
                    "filename": "art.jpg",
                    "size": 2048,
                    "source": "file",
                    "payload": "/data/media/1/42/uuid.jpg",
                    "caption": null,
                    "some_future_field": {"nested": true}
                },
                {
                    "message_id": 102,
                    "role": "user",
                    "kind": "file",
                    "mime_type": "application/pdf",
                    "filename": "report.pdf",
                    "size": 4096,
                    "source": "file",
                    "payload": "/data/uploads/1/42/uuid",
                    "caption": "the report"
                }
            ]
        }"#;
        match serde_json::from_str::<ServerMessage>(frame).expect("attachments_result parses") {
            ServerMessage::AttachmentsResult {
                request_id,
                thread_id,
                attachments,
            } => {
                assert_eq!(request_id, "ga1");
                assert_eq!(thread_id, 42);
                assert_eq!(attachments.len(), 2);
                assert_eq!(attachments[0].message_id, Some(101));
                assert_eq!(attachments[0].role.as_deref(), Some("assistant"));
                assert_eq!(attachments[0].kind, AttachmentKind::Image);
                assert_eq!(attachments[1].message_id, Some(102));
                assert_eq!(attachments[1].kind, AttachmentKind::File);
                assert_eq!(attachments[1].caption.as_deref(), Some("the report"));
            }
            other => panic!("expected AttachmentsResult, got {other:?}"),
        }
    }

    /// Regression (review iteration 1): the backend emits `message_id` as an
    /// integer (`Message.id: int`, asserted numeric in the backend's own
    /// `test_get_attachments_returns_thread_history`), so the desktop must
    /// parse the exact `attachments_result` payload the real backend writes.
    #[test]
    fn attachments_result_parses_backend_integer_message_ids() {
        let frame = r#"{
            "type": "attachments_result",
            "request_id": "r1",
            "thread_id": 42,
            "attachments": [
                {
                    "message_id": 1,
                    "role": "user",
                    "kind": "image",
                    "mime_type": "image/png",
                    "filename": "photo.png",
                    "size": 10,
                    "source": "file",
                    "payload": "/data/uploads/a/b.png",
                    "caption": null
                }
            ]
        }"#;
        match serde_json::from_str::<ServerMessage>(frame)
            .expect("backend attachments_result with integer message_id parses")
        {
            ServerMessage::AttachmentsResult {
                request_id,
                thread_id,
                attachments,
            } => {
                assert_eq!(request_id, "r1");
                assert_eq!(thread_id, 42);
                assert_eq!(attachments.len(), 1);
                assert_eq!(attachments[0].message_id, Some(1));
                assert_eq!(attachments[0].role.as_deref(), Some("user"));
                assert_eq!(attachments[0].kind, AttachmentKind::Image);
                assert_eq!(attachments[0].mime_type, "image/png");
                assert_eq!(attachments[0].filename, "photo.png");
                assert_eq!(attachments[0].size, 10);
                assert_eq!(attachments[0].source, AttachmentSource::File);
                assert_eq!(attachments[0].payload, "/data/uploads/a/b.png");
                assert_eq!(attachments[0].caption, None);
            }
            other => panic!("expected AttachmentsResult, got {other:?}"),
        }
    }

    /// The `get_attachments` client frame serializes with the exact wire
    /// field names, and the media capability round-trips: a client that
    /// declares it spells `media: true`, a legacy frame without the flag
    /// parses as off, and the backend's `ready` advertisement parses.
    #[test]
    fn get_attachments_frame_and_media_capability_round_trip() {
        let frame = ClientMessage::GetAttachments {
            request_id: "ga1".to_owned(),
            thread_id: 42,
        };
        let line = serde_json::to_string(&frame).expect("serializes");
        let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
        assert_eq!(value["type"], "get_attachments");
        assert_eq!(value["request_id"], "ga1");
        assert_eq!(value["thread_id"], 42);

        let declaring =
            r#"{"type":"initialize","protocol_version":1,"capabilities":{"media":true}}"#;
        match serde_json::from_str::<ClientMessage>(declaring).expect("parses") {
            ClientMessage::Initialize {
                capabilities: Some(caps),
                ..
            } => assert!(caps.media),
            other => panic!("expected Initialize, got {other:?}"),
        }
        // The frozen-bytes rule: a flag that stays off stays off the wire.
        let legacy = r#"{"type":"initialize","protocol_version":1,"capabilities":{}}"#;
        match serde_json::from_str::<ClientMessage>(legacy).expect("parses") {
            ClientMessage::Initialize {
                capabilities: Some(caps),
                ..
            } => {
                assert!(!caps.media);
                let line = serde_json::to_string(&ClientMessage::Initialize {
                    protocol_version: ProtocolVersion::CURRENT,
                    client: None,
                    capabilities: Some(caps),
                })
                .expect("serializes");
                let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
                assert!(
                    value["capabilities"].get("media").is_none(),
                    "an off media flag is omitted, not spelled false"
                );
            }
            other => panic!("expected Initialize, got {other:?}"),
        }
        let advertised = r#"{"type":"ready","protocol_version":1,"capabilities":{"commands":[],"models":true,"media":true}}"#;
        match serde_json::from_str::<ServerMessage>(advertised).expect("parses") {
            ServerMessage::Ready { capabilities, .. } => {
                let caps = capabilities.expect("caps present");
                assert!(caps.media);
                assert!(caps.models);
            }
            other => panic!("expected Ready, got {other:?}"),
        }
    }

    /// `request.attachments` is omitted when empty and carries the upload
    /// registrations when present (field names per the protocol contract).
    #[test]
    fn request_attachments_field_round_trips() {
        let without = r#"{"type":"request","request_id":"r1","thread_id":1,"prompt":"p","workspace_root":"/w"}"#;
        match serde_json::from_str::<ClientMessage>(without).expect("parses") {
            ClientMessage::Request { attachments, .. } => assert_eq!(attachments, None),
            other => panic!("expected Request, got {other:?}"),
        }

        let msg = ClientMessage::Request {
            request_id: "r1".to_owned(),
            thread_id: 1,
            prompt: "p".to_owned(),
            workspace_root: "/w".to_owned(),
            active_file: None,
            selection: None,
            cursor_position: None,
            language_id: None,
            model: None,
            attachments: Some(vec![RequestAttachment {
                path: "/data/uploads/1/1/uuid".to_owned(),
                filename: Some("x.pdf".to_owned()),
                mime_type: Some("application/pdf".to_owned()),
                size: Some(123),
                describe_copy: None,
            }]),
        };
        let line = serde_json::to_string(&msg).expect("serializes");
        let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
        assert_eq!(value["attachments"][0]["path"], "/data/uploads/1/1/uuid");
        assert_eq!(value["attachments"][0]["filename"], "x.pdf");
        assert_eq!(value["attachments"][0]["mime_type"], "application/pdf");
        assert_eq!(value["attachments"][0]["size"], 123);
        assert!(
            value["attachments"][0].get("describe_copy").is_none(),
            "an absent describe_copy flag must stay off the wire"
        );
    }

    /// A request attachment may carry the `describe_copy` flag (media vision
    /// feature): it serializes as a snake_case boolean and parses back, while
    /// an ordinary upload without the flag stays byte-identical.
    #[test]
    fn request_attachment_describe_copy_flag_round_trips() {
        let msg = ClientMessage::Request {
            request_id: "r1".to_owned(),
            thread_id: 1,
            prompt: "p".to_owned(),
            workspace_root: "/w".to_owned(),
            active_file: None,
            selection: None,
            cursor_position: None,
            language_id: None,
            model: None,
            attachments: Some(vec![RequestAttachment {
                path: "/data/uploads/1/1/uuid.jpeg".to_owned(),
                filename: Some("photo.png".to_owned()),
                mime_type: Some("image/jpeg".to_owned()),
                size: Some(4_000_000),
                describe_copy: Some(true),
            }]),
        };
        let line = serde_json::to_string(&msg).expect("serializes");
        let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
        assert_eq!(value["attachments"][0]["describe_copy"], true);
        match serde_json::from_str::<ClientMessage>(&line).expect("parses back") {
            ClientMessage::Request { attachments, .. } => {
                let entry = &attachments.expect("attachments")[0];
                assert_eq!(entry.describe_copy, Some(true));
                assert_eq!(entry.path, "/data/uploads/1/1/uuid.jpeg");
            }
            other => panic!("expected Request, got {other:?}"),
        }
    }

    /// `request.model` is optional: it stays off the wire when absent and
    /// tolerates an explicit `null` on parse (both mean "no override").
    #[test]
    fn request_model_field_is_optional() {
        let without = r#"{"type":"request","request_id":"r1","thread_id":1,"prompt":"p","workspace_root":"/w"}"#;
        let with_null = r#"{"type":"request","request_id":"r1","thread_id":1,"prompt":"p","workspace_root":"/w","model":null}"#;
        for frame in [without, with_null] {
            match serde_json::from_str::<ClientMessage>(frame).expect("parses") {
                ClientMessage::Request { model, .. } => assert_eq!(model, None),
                other => panic!("expected Request, got {other:?}"),
            }
        }

        let mut msg: ClientMessage = serde_json::from_str(without).expect("parses");
        if let ClientMessage::Request { model, .. } = &mut msg {
            *model = Some("gpt-example".into());
        }
        let line = serde_json::to_string(&msg).expect("serializes");
        let value: serde_json::Value = serde_json::from_str(&line).expect("valid json");
        assert_eq!(value["model"], "gpt-example");
    }
}
