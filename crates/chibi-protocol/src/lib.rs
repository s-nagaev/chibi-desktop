//! chibi-protocol: client-server JSONL protocol types for the chibi backend.
//!
//! Verbatim move of chibi-tui's `src/protocol.rs` (design-doc section 2.1):
//! one JSON object per line, every message carrying a string `type` tag.
//! Client → server: [`ClientMessage`]; server → client: [`ServerMessage`].
//! Dependencies stay limited to `serde` and `serde_json` — no tokio, no
//! codecs; this crate is the pure serde layer of the wire protocol.
//!
//! Canonical fixtures live in the chibi repo
//! (`tests/fixtures/ide_protocol/`) and are copied byte-frozen into
//! `tests/fixtures/ide_protocol/`; `tests/fixture_drift.rs` guards the copy.

mod protocol;

pub use protocol::{
    AgentEventKind, Attachment, AttachmentKind, AttachmentSource, Capabilities, ClientCapabilities,
    ClientInfo, ClientMessage, CursorPosition, DefaultModel, ErrorCode, ModelEntry,
    ProtocolVersion, RequestAttachment, Selection, ServerInfo, ServerMessage, StatusState,
    ToolEventPhase, Usage,
};
