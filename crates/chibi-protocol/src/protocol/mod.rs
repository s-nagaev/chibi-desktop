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

mod attachments;
mod capabilities;
mod client;
mod events;
mod server;
mod version;

#[cfg(test)]
mod tests;

pub use attachments::{Attachment, AttachmentKind, AttachmentSource, RequestAttachment};
pub use capabilities::{Capabilities, ClientCapabilities, ClientInfo, ServerInfo};
pub use client::ClientMessage;
pub use events::{AgentEventKind, CursorPosition, Selection, ToolEventPhase, Usage};
pub use server::{DefaultModel, ErrorCode, ModelEntry, ServerMessage, StatusState};
pub use version::ProtocolVersion;
