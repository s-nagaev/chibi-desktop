use serde::{Deserialize, Serialize};

use super::attachments::RequestAttachment;
use super::capabilities::{ClientCapabilities, ClientInfo};
use super::events::{CursorPosition, Selection};
use super::version::ProtocolVersion;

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
