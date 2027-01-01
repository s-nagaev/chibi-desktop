use chibi_protocol::{
    AgentEventKind, DefaultModel, ErrorCode, ModelEntry, StatusState, ToolEventPhase,
};

use crate::backend_client::BackendError;

// ---------------------------------------------------------------------------
// Public data types
// ---------------------------------------------------------------------------

/// Coarse lifecycle update delivered out-of-band (never blocks or consumes
/// the per-request result channel).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StatusUpdate {
    pub request_id: StatusRequestId,
    pub state: StatusState,
}

/// Newtype over `String`: request ids stay opaque to consumers of the status
/// stream.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct StatusRequestId(pub String);

impl std::fmt::Display for StatusUpdate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.request_id.0, self.state)
    }
}

/// Mid-turn subagent progress delivered out-of-band from an `agent_event`
/// frame (mirrors [`StatusUpdate`]). Never terminal: it must never resolve
/// or consume a request's final-outcome receiver. `name` is carried for
/// wire fidelity; current consumers do not display it. `id` is the
/// backend's unique per-instance subagent id (`None` from a backend that
/// predates it), the only way two same-named concurrent subagents stay
/// distinguishable downstream.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentEventUpdate {
    pub request_id: String,
    pub event: AgentEventKind,
    pub active: u64,
    pub total: u64,
    pub name: Option<String>,
    pub id: Option<String>,
}

/// Foreground tool-call lifecycle delivered out-of-band from a `tool_event`
/// frame (opt-in via `capabilities.tool_events` at handshake). Request-
/// scoped like [`AgentEventUpdate`]: it correlates to the request whose turn
/// is running, yet is NON-terminal, so it must never resolve or consume a
/// request's final-outcome receiver. `args` (start only), `ok` (end only) and
/// `result_preview` (end only) are carried verbatim; the backend already
/// capped `args`/`result_preview` at 2000 chars (`args` may be the explicit
/// `{"_truncated": true}` marker). `subagent_name` labels a delegation tool
/// call's subagent row for the UI; absent (`None`) on frames from a backend
/// that predates the field. `tool_call_id` is the stable per-call id shared
/// by the start and end frames (`None` from a backend that predates it);
/// `subagent_id` is `Some` only for calls issued inside a subagent instance
/// and `None` for parent-level calls.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolEventUpdate {
    pub request_id: String,
    pub phase: ToolEventPhase,
    pub name: String,
    pub args: Option<serde_json::Value>,
    pub ok: Option<bool>,
    pub result_preview: Option<String>,
    pub subagent_name: Option<String>,
    pub tool_call_id: Option<String>,
    pub subagent_id: Option<String>,
}

/// Out-of-band continuation answer delivered from a `message` frame (opt-in
/// via `capabilities.background_messages` at handshake). Session-scoped like
/// [`AgentEventUpdate`]: it correlates to NO request — the parent request
/// that spawned the background work ended with its own result frame, so
/// routing happens by wire `thread_id` on the consumer side.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackgroundMessageUpdate {
    pub thread_id: i64,
    pub content: String,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub thoughts: Option<String>,
}

/// Effective working directory of the agent state for a thread, delivered
/// from a `cwd_update` frame (opt-in via `capabilities.cwd_updates` at
/// handshake). Thread-scoped like [`BackgroundMessageUpdate`]: it
/// correlates to NO request — it is a pure frontend-state update.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CwdUpdateUpdate {
    pub thread_id: i64,
    pub cwd: String,
}

/// Agent-initiated thread rename, delivered from a `thread_renamed` frame
/// (opt-in via `capabilities.thread_renames` at handshake). Thread-scoped
/// like [`CwdUpdateUpdate`]: it correlates to NO request — it is a pure
/// frontend-state update, keyed by the backend's wire thread id and mapped
/// to a local thread by the consumer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThreadRenamedUpdate {
    pub thread_id: i64,
    pub name: String,
}

/// A `show_file` frame: the backend's `show_file` tool asked the client to
/// display an existing file (opt-in via `capabilities.file_viewer` at
/// handshake). Thread-scoped like [`ThreadRenamedUpdate`]: it carries no
/// request lifecycle, and `request_id` is the owning request when the tool
/// ran inside one (`None` for a thread with no request context). `path` is a
/// canonical absolute path the backend already verified is an existing
/// regular file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShowFileUpdate {
    pub request_id: Option<String>,
    pub thread_id: i64,
    pub path: String,
}

/// Answer to one `models` request, delivered from a `models_result` frame.
/// Correlated by `request_id` in a table of its own (never the chat-request
/// one): the catalog frame is not terminal for any chat request, yet the
/// caller that asked MUST hear about an `error` frame carrying its id too.
/// `models` is the structured catalog the backend also renders for the bare
/// `/model` command, `default` the account-level fallback (`None` when no
/// chat provider is configured).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelsResultUpdate {
    pub request_id: String,
    pub models: Vec<ModelEntry>,
    pub default: Option<DefaultModel>,
}

/// Outcome of one `models` request delivered through its dedicated oneshot
/// ([`RequestPipeline::request_models`]): the structured catalog, or the
/// backend's own error frame (`request_failed` when the listing is down),
/// or [`BackendError::Broken`] when the pipe died mid-wait.
pub type ModelsOutcome = Result<ModelsResultUpdate, BackendError>;

/// Live-push media attachment delivered from an `attachment` frame
/// (opt-in via `capabilities.media` at handshake). The full wire body is
/// carried as-is ([`chibi_protocol::Attachment`]): for an interactive turn
/// `request_id` names the running request (routed like `tool_event`), for a
/// scheduled/background turn it is `None` and the frame correlates by
/// `thread_id` alone. NON-terminal by construction: it must never touch any
/// request's lifecycle.
pub type AttachmentUpdate = chibi_protocol::Attachment;

/// Answer to one `get_attachments` request, delivered from an
/// `attachments_result` frame. Request-scoped by correlation only: the
/// `get_attachments` request registers NO pending entry (nothing about it is
/// terminal for a chat request), so the frame can never resolve or consume a
/// request's final-outcome receiver. One entry per persisted attachment of
/// the thread, each carrying the owning `message_id` and `role`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttachmentsResultUpdate {
    pub request_id: String,
    pub thread_id: i64,
    pub attachments: Vec<chibi_protocol::Attachment>,
}

/// Live streaming text chunk delivered out-of-band from a `delta` frame
/// (opt-in via `capabilities.streaming` at handshake). Request-scoped like
/// [`AgentEventUpdate`]: it correlates to the request that is still
/// running, yet is NON-terminal — it must never resolve or consume a
/// request's final-outcome receiver. `text` is the incremental chunk, not
/// the body accumulated so far; consumers append.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeltaUpdate {
    pub request_id: String,
    pub thread_id: i64,
    pub text: String,
}

/// Backend-level global error delivered from an `error` frame with
/// `request_id: null` (design-doc section 9.4). Correlates to NO request:
/// it fans out on a dedicated broadcast
/// ([`RequestPipeline::subscribe_global_errors`]) instead of being dropped,
/// so backend-level warnings (overload, deprecation, internal failures)
/// surface in the UI. Non-terminal by construction: it must never resolve
/// any request's lifecycle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GlobalErrorUpdate {
    pub code: ErrorCode,
    pub message: String,
    /// Present only on `code = unsupported_protocol_version`; carried for
    /// wire fidelity.
    pub server_protocol_version: Option<u64>,
}
