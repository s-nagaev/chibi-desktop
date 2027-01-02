use std::fmt;

use serde::{Deserialize, Serialize};

use super::attachments::Attachment;
use super::capabilities::{Capabilities, ServerInfo};
use super::events::{AgentEventKind, ToolEventPhase, Usage};
use super::version::ProtocolVersion;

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
    /// `result_preview`). Background tool runs and calls issued inside a
    /// subagent instance emit frames too: the latter are attributed to that
    /// instance through the non-null `subagent_id`.
    ///
    /// Both frames of one call carry the same `tool_call_id`, a non-empty
    /// string the backend mints when the start frame is produced and echoes
    /// verbatim on the matching end frame, so a client pairs start and end
    /// by id instead of by name.
    ///
    /// For a delegation tool call (`delegate_task`) the frame also carries
    /// the human-readable `subagent_name` label the model supplied (null
    /// when it did not). Optional: an older backend omits the field and an
    /// older client ignores it, so the frame stays forward/backward
    /// compatible.
    ///
    /// `subagent_id` is a string-or-null attribution marker: non-null only
    /// for tool calls issued inside a subagent instance (the id the
    /// delegation minted, matching the `agent_event` `id`), null for
    /// parent-level calls. Optional on this side for the same
    /// forward/backward compatibility reason.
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
        /// Stable identifier of this tool call, minted on the start frame and
        /// echoed verbatim on the matching end frame. Optional so a frame
        /// from an older backend (which omits it) still parses.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_call_id: Option<String>,
        /// Id of the subagent instance the call was issued inside; `None`
        /// for parent-level calls and for frames from an older backend.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagent_id: Option<String>,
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
