//! Stub of the `#[tauri::command]` surface (design-doc section 3.3).
//!
//! Later tasks replace these placeholders with the real command set:
//! thread management, streaming chat, settings. Kept trivial so the
//! invoke-handler wiring and `generate_handler!` plumbing compile.

/// Health check invoked from the frontend.
#[tauri::command]
pub fn ping() -> &'static str {
    "pong"
}

/// Returns the crate version for the frontend About/status surface.
#[tauri::command]
pub fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
