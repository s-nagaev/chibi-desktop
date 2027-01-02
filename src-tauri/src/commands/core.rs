//! Core backend commands: chat request lifecycle, connection state, model
//! catalog, app-level settings, the backend settings engine and the installer
//! ladder.

use tauri::State;

use crate::app_settings::AppSettings;
use crate::bridge::{
    ConnectionState, EditorContext, ModelsCatalog, ReadyInfo, RequestAttachmentSpec,
    SendRequestSpec,
};
use crate::install::{InstallPlan, rung_from_id};

use super::wire::{
    BackendInfo, ConflictReport, SendRequestAck, SettingsSaveRequest, SettingsSnapshot,
};
use super::{AppState, CmdError, codes};

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

/// Submit a prompt: `invoke("send_request", { prompt, threadId, workspaceRoot?,
/// editorContext?, model? })` (the flat shape of design-doc section 3.3). The
/// thread id is annotated onto every event the request produces. `model` is the
/// model selector's value (the id the `backend://models` catalog reports);
/// `null`/absent runs the thread's own model. The answer is `{ requestId }`;
/// the outcome arrives as `backend://result` / `backend://error`.
#[tauri::command(rename_all = "camelCase")]
pub async fn send_request(
    state: State<'_, AppState>,
    prompt: String,
    thread_id: String,
    workspace_root: Option<String>,
    editor_context: Option<EditorContext>,
    model: Option<String>,
    attachments: Option<Vec<RequestAttachmentSpec>>,
) -> Result<SendRequestAck, CmdError> {
    let spec = SendRequestSpec {
        prompt,
        thread_id,
        workspace_root,
        editor_context,
        model,
        attachments,
    };
    state
        .bridge
        .send_request(spec)
        .await
        .map(|request_id| SendRequestAck { request_id })
        .map_err(|e| CmdError::from_bridge(&state, e))
}

/// Cancel one in-flight request (unknown ids fail fast, no wire round trip).
#[tauri::command(rename_all = "camelCase")]
pub async fn cancel_request(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<(), CmdError> {
    state
        .bridge
        .cancel_request(&request_id)
        .await
        .map_err(|e| CmdError::from_bridge(&state, e))
}

/// Ask the backend to re-emit a thread's effective working directory. The
/// answer arrives as `backend://cwd_update`, never as this call's value.
#[tauri::command(rename_all = "camelCase")]
pub async fn get_cwd(state: State<'_, AppState>, thread_id: String) -> Result<(), CmdError> {
    state
        .bridge
        .get_cwd(&thread_id)
        .await
        .map_err(|e| CmdError::from_bridge(&state, e))
}

/// Structured model catalog of the connected backend (the model selector's
/// data source): `{ models: [...], default: {...} | null }`, also emitted as a
/// `backend://models` event. `threadId` picks the thread whose `active` flag
/// the listing describes; omit it for the backend's default thread.
///
/// Capability-gated: a backend whose `ready` frame did not advertise
/// `capabilities.models` produces a plain failure instead of a `models` frame
/// on the wire (see `get_ready_info().models`, which the UI checks first).
#[tauri::command(rename_all = "camelCase")]
pub async fn list_models(
    state: State<'_, AppState>,
    thread_id: Option<String>,
) -> Result<ModelsCatalog, CmdError> {
    state
        .bridge
        .list_models(thread_id.as_deref())
        .await
        .map_err(|e| CmdError::from_bridge(&state, e))
}

/// Graceful backend shutdown (5 s budget inside the pipeline, SIGKILL on
/// overrun). No protocol ack exists: completion is the child's EOF plus the
/// `backend://connection{state:"disconnected"}` event.
#[tauri::command]
pub async fn shutdown_backend(state: State<'_, AppState>) -> Result<(), CmdError> {
    state
        .bridge
        .shutdown_backend()
        .await
        .map_err(|e| CmdError::from_bridge(&state, e))
}

/// App-level fresh connect (section 9.3): teardown, respawn with the section
/// 5.2 binary resolution (PATH prepend preserved), re-handshake, fresh pumps.
#[tauri::command]
pub async fn reconnect(state: State<'_, AppState>) -> Result<(), CmdError> {
    state
        .bridge
        .reconnect()
        .await
        .map_err(|e| CmdError::from_bridge(&state, e))
}

/// Last connection state machine value (a late-loading window reads it instead
/// of waiting for the next event).
#[tauri::command]
pub fn get_connection_state(state: State<'_, AppState>) -> ConnectionState {
    state.bridge.connection_state()
}

/// Handshake result of the current connection, or `None` while not connected
/// (advertised slash commands, server version).
#[tauri::command]
pub fn get_ready_info(state: State<'_, AppState>) -> Option<ReadyInfo> {
    state.bridge.ready_info()
}

/// Effective backend binary resolution, live connection summary, and where the
/// resolved binary and the pipx venv come from. The origin probe behind it is
/// time-bounded: a failure reads as "cannot tell", never as a registry
/// install. It never rejects; `Result` is the shape Tauri requires of an async
/// command that borrows its state.
#[tauri::command]
pub async fn get_backend_info(state: State<'_, AppState>) -> Result<BackendInfo, CmdError> {
    Ok(state.backend_info().await)
}

/// App-level settings (theme, font size, font family, backend binary override,
/// window preferences).
#[tauri::command]
pub fn get_app_settings(state: State<'_, AppState>) -> AppSettings {
    state.app_settings()
}

/// Persist app-level settings; returns the stored (normalized) document.
#[tauri::command]
pub fn set_app_settings(
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<AppSettings, CmdError> {
    state.save_app_settings(&settings)
}

/// Read `~/chibi-bot/settings` (generating it on first run) and open a new
/// editing session.
#[tauri::command]
pub async fn backend_settings_read(
    state: State<'_, AppState>,
) -> Result<SettingsSnapshot, CmdError> {
    state.settings_read().await
}

/// Re-read the settings file without regenerating it ("Reload from disk").
#[tauri::command]
pub async fn backend_settings_reload(
    state: State<'_, AppState>,
) -> Result<SettingsSnapshot, CmdError> {
    state.settings_reload().await
}

/// Apply edits through the lossless engine; refuses with
/// `code: "changed_on_disk"` when the file changed during the editing session.
#[tauri::command]
pub async fn backend_settings_save(
    state: State<'_, AppState>,
    request: SettingsSaveRequest,
) -> Result<SettingsSnapshot, CmdError> {
    state.settings_save(&request).await
}

/// Disk-conflict check for the settings banner.
#[tauri::command]
pub async fn backend_settings_check_conflict(
    state: State<'_, AppState>,
) -> Result<ConflictReport, CmdError> {
    state.settings_check_conflict().await
}

/// Probe the environment for the installer ladder: interpreters, `pipx`,
/// PEP 668 marker, applicable rungs. Also emits a `probe` phase progress event.
#[tauri::command]
pub async fn install_probe(state: State<'_, AppState>) -> Result<InstallPlan, CmdError> {
    Ok(state.installs.lock().await.probe().await)
}

/// Start an install attempt (`rung` = one of the ids from `install_probe`, or
/// omitted for the recommended rung; `mode` = `install` (default when
/// omitted), `upgrade` or `reinstall`). Progress and the outcome arrive as
/// `backend://install_progress` events; a successful attempt ends with a
/// backend reconnect so the new version shows up in `BackendInfo`.
#[tauri::command]
pub async fn install_start(
    state: State<'_, AppState>,
    rung: Option<String>,
    mode: Option<String>,
) -> Result<String, CmdError> {
    let rung =
        match rung.as_deref() {
            Some(id) => Some(rung_from_id(id).ok_or_else(|| {
                CmdError::new(codes::INVALID_VALUE, format!("unknown rung: {id}"))
            })?),
            None => None,
        };
    let mode = match mode.as_deref() {
        None => chibi_client::backend_install::InstallMode::Install,
        Some(id) => chibi_client::backend_install::InstallMode::from_id(id)
            .ok_or_else(|| CmdError::new(codes::INVALID_VALUE, format!("unknown mode: {id}")))?,
    };
    state
        .installs
        .lock()
        .await
        .start(rung, mode)
        .await
        .map_err(CmdError::from)
}

/// Rung of the install attempt currently in flight, or `None`: lets a
/// re-mounted wizard restore its "installing…" state without waiting for the
/// next progress event.
#[tauri::command]
pub async fn install_status(state: State<'_, AppState>) -> Result<Option<String>, CmdError> {
    Ok(state
        .installs
        .lock()
        .await
        .running_rung()
        .map(|rung| crate::install::rung_id(rung).to_owned()))
}

/// Cancel the running install attempt; `false` when none is running.
#[tauri::command]
pub async fn install_cancel(state: State<'_, AppState>) -> Result<bool, CmdError> {
    Ok(state.installs.lock().await.cancel())
}
