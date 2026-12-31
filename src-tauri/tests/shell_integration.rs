//! Integration tests for the Tauri shell (task 4) against the vendored
//! deterministic fake backend (`tests/fake_backend.py` at the workspace root).
//!
//! What is exercised where:
//!
//! * [`crate::bridge`] over a REAL child process: spawn + handshake, the full
//!   request lifecycle (status → deltas → result), cancel, graceful shutdown,
//!   reconnect, unexpected backend death, the stall advisory, and the payload
//!   mapping of every declared `backend://*` event;
//! * the mock bridge (`--mock` development mode);
//! * the command-layer logic (`AppState`): thread store round trip, app
//!   settings, backend dotenv settings (generate, save, validation, disk
//!   conflict) and the installer probe.
//!
//! Tests are serialized through one async mutex: they all point the
//! process-global `CHIBI_FAKE_BACKEND` seam at the same script, and serializing
//! keeps that single environment write away from every concurrent spawn.
//!
//! The test groups live in the `shell_integration/` subdirectory so they all
//! compile into this single test binary, which is what keeps the one `SERIAL`
//! mutex shared by every test.

#[path = "shell_integration/attachments.rs"]
mod attachments;
#[path = "shell_integration/commands.rs"]
mod commands;
#[path = "shell_integration/common.rs"]
mod common;
#[path = "shell_integration/live_resilience.rs"]
mod live_resilience;
#[path = "shell_integration/live_session.rs"]
mod live_session;
#[path = "shell_integration/models_and_mock.rs"]
mod models_and_mock;
