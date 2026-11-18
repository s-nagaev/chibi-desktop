//! chibi-client: transport, lifecycle and settings engine for the chibi
//! backend connection.
//!
//! Moved and adapted from chibi-tui (design-doc section 2.2): the
//! request pipeline (actor model, correlation, targeted cancel, broadcast
//! fan-out, broken-pipe latch, reconnect), the backend process client
//! (spawn / handshake / JSONL pipes), the installer ladder engine, the
//! lossless dotenv settings engine, the diagnostics ring buffer, and the
//! [`MockBackend`] demo source. All frame/message types come from
//! [`chibi_protocol`]; nothing in this crate imports TUI-side code.
//!
//! The diagnostics seam ([`diag_sink::DiagSink`]) keeps the transport
//! log-agnostic: lifecycle events flow through an injected sink instead of
//! a hard dependency on the ring buffer.

pub mod backend;
pub mod backend_client;
pub mod backend_install;
pub mod backend_settings;
pub mod backend_store;
pub mod diag;
pub mod diag_sink;
pub mod request_pipeline;
pub mod request_spec;

// Public re-exports: the process lifecycle surface of the real client.
pub use crate::backend_client::{BackendClient, BackendError, CLIENT_NAME};

// Public re-exports: request correlation surface of the real client.
pub use crate::request_pipeline::{
    AgentEventUpdate, BackgroundMessageUpdate, CwdUpdateUpdate, DeltaUpdate, GlobalErrorUpdate,
    RequestArgs, RequestPipeline, StatusUpdate, ThreadRenamedUpdate,
    await_terminal_with_deadline,
};

// Public re-exports: backend event stream (live + mock sources).
pub use crate::backend::{Backend, BackendEvent, MockBackend};

// Public re-exports: request specification (client-owned `Submitted` shape).
pub use crate::request_spec::RequestSpec;

// Public re-exports: injected diagnostics seam.
pub use crate::diag_sink::{DiagLogSink, DiagSink};

// Public re-exports: installer ladder surface (incl. the client-owned
// TargetOs, moved from chibi-tui's setup_screen, design-doc section 2.2).
pub use crate::backend_install::TargetOs;

// Public re-exports: backend settings engine (settings screen core).
pub use crate::backend_settings::{
    FileMeta, Group, KeyDef, Kind, Line, REGISTRY, SettingsDoc, SettingsError, VENDORED_TEMPLATE,
    ValueState, ensure_chibi_bot_dirs, generate_settings_text, load_settings, registry_get,
    save_settings, settings_base_dir, settings_path, stat_settings, validate_doc, validate_value,
    write_generated_settings,
};

// Public re-exports: persisted backend binary path (installer handoff).
pub use crate::backend_store::{load_backend_path, resolve_root, save_backend_path};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_name_matches_product() {
        assert_eq!(CLIENT_NAME, "chibi-desktop");
    }
}
