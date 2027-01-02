//! The `#[tauri::command]` surface (design-doc section 3.3): every frontend
//! interaction with the backend, its settings file, the installer and the
//! thread store goes through the functions in this module.
//!
//! Two rules shape it:
//!
//! * the frontend never touches a process or a file — commands are the only
//!   entry points, and the connection itself lives behind
//!   [`crate::bridge::Bridge`];
//! * the command bodies are thin: each one takes the app state, calls one
//!   [`AppState`] method (where the logic and its tests live) and maps the
//!   failure onto a machine-readable [`CmdError`]. Lanes 6 (chat), 7
//!   (settings) and 8 (onboarding) therefore consume this file and never edit
//!   it: the full v1 surface is declared here once.
//!
//! `initialize`, the handshake and the poll loops are not commands: the bridge
//! owns them, and their results reach the frontend as `backend://*` events.

mod attachments;
mod backend_update;
mod core;
mod external;
mod poster;
#[cfg(test)]
mod tests;
mod threads;
mod uploads;
mod view;
mod voice;
mod wire;

pub(crate) use attachments::uri_component;
pub use attachments::{
    attachment_asset_uri, backend_attachment_root, download_attachment, get_attachments,
    pick_save_path, pick_upload_files, resolve_attachment_filename,
};
pub use backend_update::check_backend_update;
pub use core::{
    backend_settings_check_conflict, backend_settings_read, backend_settings_reload,
    backend_settings_save, cancel_request, get_app_settings, get_backend_info,
    get_connection_state, get_cwd, get_ready_info, install_cancel, install_probe, install_start,
    install_status, list_models, reconnect, send_request, set_app_settings, shutdown_backend,
};
pub use external::{app_version, open_external};
pub use poster::capture_video_poster;
pub use threads::{
    collection_delete, collection_list, collection_load, collection_save, fork_thread,
    group_create, group_delete, group_list, group_rename, rename_thread, thread_delete,
    thread_list, thread_load, thread_save, thread_search,
};
pub use uploads::{
    EVENT_UPLOAD_PROGRESS, StagedUpload, discard_upload, save_describe_copy, stage_upload,
};
pub use view::{
    DEFAULT_VIEW_MAX_BYTES, VIEW_MAX_BYTES, approve_view_file, pick_save_view_file_path,
    read_text_file, save_view_file,
};
pub use voice::{
    CaptureStartWire, CaptureStopWire, DownloadStartWire, ModelStatusWire, TranscribeWire,
    voice_download_model, voice_model_status, voice_start_capture, voice_stop_capture,
    voice_transcribe,
};
pub use wire::{
    BackendInfo, BackendUpdateWire, ConflictReport, DownloadedAttachment, FileMetaWire,
    ForkThreadAck, KeyValueWire, SendRequestAck, SettingsEdit, SettingsSaveRequest,
    SettingsSnapshot, ViewFileRead,
};

// The `#[tauri::command]` macro emits a pair of helper items (`__cmd__*` and
// `__tauri_command_name_*`) next to each command; `generate_handler!` in
// `lib.rs` names them as `commands::__cmd__*`, so every submodule's helpers are
// re-exported here as well.
pub(crate) use attachments::*;
pub(crate) use backend_update::*;
pub(crate) use core::*;
pub(crate) use external::*;
pub(crate) use poster::*;
pub(crate) use threads::*;
pub(crate) use uploads::*;
pub(crate) use view::*;
pub(crate) use voice::*;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chibi_client::backend_install::{
    PACKAGE, PipxVenv, ProbeExec, SysProbe, classify_backend_source, pipx_venv, spec_origin,
    venv_binary, venv_dir_for,
};
use chibi_client::backend_settings::{
    self, FileMeta, SettingsDoc, SettingsError, ValueState, registry_get, validate_value,
};
use chibi_client::backend_store;
use serde::Serialize;
use tokio::sync::Mutex;

use crate::app_settings::{self, AppSettings};
use crate::bridge::{Bridge, SendRequestSpec};
use crate::collection_store::{self, CollectionMeta, StoredCollection};
use crate::install::InstallManager;
use crate::thread_store::{self, StoreError, StoredThread, ThreadHit, ThreadMeta};
use crate::voice_capture;
use crate::voice_transcribe::{self, TranscribeError};

use attachments::{copy_file, same_inode};
use threads::{build_snapshot, fork_prompt, rename_prompt};
use view::{allow_view_path, canonical_allowed_path, read_canonical_view_file};

/// Shared Tauri state: the connection bridge, the desktop data root and the
/// installer manager. Managed once at startup (`lib.rs`) and handed to every
/// command by Tauri.
pub struct AppState {
    /// The connection bridge (design-doc section 3): the only layer that
    /// touches the backend process. Shared with the installer manager, whose
    /// successful installs end in a backend reconnect.
    pub bridge: Arc<Bridge>,
    /// Desktop data root: app settings, thread snapshots and the persisted
    /// backend path all live under it (`CHIBI_DESKTOP_HOME` override honored).
    pub data_dir: PathBuf,
    /// Installer ladder attempt in flight, if any (section 5.4).
    pub installs: Mutex<InstallManager>,
    /// Backend dotenv file this app edits (`~/chibi-bot/settings`, section
    /// 5.5). Resolved once at startup so the path is injectable (tests never
    /// touch the real home directory).
    pub settings_file: PathBuf,
    /// Editing-session guard of the backend settings file, captured by the last
    /// `backend_settings_read` (section 5.5/6.4).
    ///
    /// The engine's guard is `(mtime, len)` with full `SystemTime` precision.
    /// It stays bridge-side on purpose: a millisecond-resolution round trip
    /// through JSON would make every save look like an external edit.
    settings_guard: Mutex<Option<FileMeta>>,
    /// Microphone capture spike (STT chain task 5): the single live session.
    /// Construction touches no audio API, so startup never prompts for TCC.
    pub voice: voice_capture::CaptureManager,
    /// Local whisper transcription (STT chain task 6): the loaded model
    /// cache (hot-swapped on `stt_model` change) and the download slot.
    pub whisper: std::sync::Arc<voice_transcribe::ModelCache>,
    /// Canonical paths the user approved for viewing in a file pane
    /// (`approve_view_file`). The only gate between the webview and an
    /// arbitrary file: `read_text_file` re-canonicalizes the requested path
    /// and requires membership here, so a swapped symlink resolves to an
    /// unapproved target and is refused.
    view_files: std::sync::Mutex<HashSet<PathBuf>>,
}

/// Machine-readable command failure. The frontend branches on `code`; `message`
/// is for the user.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CmdError {
    pub code: String,
    pub message: String,
}

/// `CmdError::code` values the frontend is expected to handle. Anything else is
/// an unexpected failure and can be surfaced verbatim.
pub mod codes {
    /// The bridge has no live connection (shut down, or the spawn failed).
    pub const NOT_CONNECTED: &str = "not_connected";
    /// The backend settings file changed on disk during the editing session.
    pub const CHANGED_ON_DISK: &str = "changed_on_disk";
    /// An edit carried a value the engine's registry rejects.
    pub const INVALID_VALUE: &str = "invalid_value";
    /// The requested thread snapshot does not exist.
    pub const NOT_FOUND: &str = "not_found";
    /// The thread id is not usable as a snapshot name.
    pub const INVALID_THREAD_ID: &str = "invalid_thread_id";
    /// Filesystem or serialization failure.
    pub const IO: &str = "io";
    /// Anything else: the message carries the detail.
    pub const FAILED: &str = "failed";
    /// A heavy-video poster capture could not run because the system ffmpeg
    /// is absent (deliberately not bundled). The UI answers with the
    /// placeholder and a soft install hint.
    pub const FFMPEG_MISSING: &str = "ffmpeg_missing";
}

impl CmdError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
        }
    }

    /// Bridge and installer failures: plain strings crossing the channel.
    fn failed(message: impl Into<String>) -> Self {
        Self::new(codes::FAILED, message)
    }
}

impl From<String> for CmdError {
    fn from(message: String) -> Self {
        Self::failed(message)
    }
}

impl CmdError {
    /// Classify a bridge failure. A call that fails while the bridge holds no
    /// connection is a `not_connected` (the UI offers to reconnect instead of
    /// showing a raw transport message); everything else is a plain failure
    /// whose message is already user-facing.
    pub fn from_bridge(state: &AppState, message: String) -> Self {
        if state.bridge.connection_state().state == crate::bridge::connection::DISCONNECTED {
            Self::new(codes::NOT_CONNECTED, message)
        } else {
            Self::failed(message)
        }
    }
}

impl From<StoreError> for CmdError {
    fn from(err: StoreError) -> Self {
        match err {
            StoreError::InvalidId(_) => Self::new(codes::INVALID_THREAD_ID, err.to_string()),
            StoreError::NotFound(_) => Self::new(codes::NOT_FOUND, err.to_string()),
            StoreError::InvalidGroupName(_) => Self::new(codes::INVALID_VALUE, err.to_string()),
            StoreError::Corrupt { .. } | StoreError::Io(_) => Self::new(codes::IO, err.to_string()),
        }
    }
}

impl From<SettingsError> for CmdError {
    fn from(err: SettingsError) -> Self {
        let code = match err {
            SettingsError::ChangedOnDisk => codes::CHANGED_ON_DISK,
            _ => codes::IO,
        };
        Self::new(code, err.to_string())
    }
}

impl From<std::io::Error> for CmdError {
    fn from(err: std::io::Error) -> Self {
        Self::new(codes::IO, err.to_string())
    }
}

impl From<voice_capture::CaptureError> for CmdError {
    fn from(err: voice_capture::CaptureError) -> Self {
        Self::new(err.code(), err.to_string())
    }
}

impl From<TranscribeError> for CmdError {
    fn from(err: TranscribeError) -> Self {
        Self::new(err.code(), err.to_string())
    }
}

/// Desktop generation policy (design-doc section 6.3), applied to a settings
/// file this app creates. `chibi_client`'s generator already forces filesystem
/// access, stdio MCP and infinite context; these add the remaining owner-fixed
/// defaults.
const DESKTOP_GENERATION_DEFAULTS: [(&str, &str); 3] = [
    ("ENABLE_MCP_SSE", "true"),
    ("ENABLE_MCP_REST", "true"),
    ("MAX_CONVERSATION_AGE_MINUTES", "99999"),
];

/// `MAX_CONVERSATION_AGE_MINUTES` has no editor row: every save re-pins it in
/// place (section 6.3). The pin only rewrites a line the file already has, so a
/// save never invents a key.
const PINNED_KEY: &str = "MAX_CONVERSATION_AGE_MINUTES";
const PINNED_VALUE: &str = "99999";

/// Budget of the origin probe behind `backend_info`: the settings screen waits
/// on this answer, so a slow or hanging `pipx` degrades to "cannot tell"
/// instead of holding the call.
const ORIGIN_PROBE_TIMEOUT: Duration = Duration::from_secs(4);

/// Wire projection of one origin answer (pure, so the four source states are
/// pinned without touching the host's pipx or its `backend.json`).
struct OriginFields {
    spec: Option<String>,
    spec_origin: String,
    spec_version: Option<String>,
    backend_source: String,
}

/// Project the origin probe onto the wire fields of [`BackendInfo`]:
/// `venv_spec`, `venv_spec_origin`, `venv_spec_version` and `backend_source`.
fn origin_fields(
    resolved_program: Option<&Path>,
    env_override: bool,
    app_venv_binary: &Path,
    venv: Option<&PipxVenv>,
) -> OriginFields {
    let spec = venv.map(|v| v.package_or_url.as_str());
    OriginFields {
        spec: spec.map(str::to_owned),
        spec_origin: spec_origin(spec, PACKAGE).id().to_owned(),
        spec_version: venv.and_then(|v| v.package_version.clone()),
        backend_source: classify_backend_source(
            resolved_program,
            env_override,
            venv.and_then(|v| v.advertised_binary.as_deref()),
            app_venv_binary,
        )
        .id()
        .to_owned(),
    }
}

impl AppState {
    pub fn new(
        bridge: Arc<Bridge>,
        data_dir: PathBuf,
        settings_file: PathBuf,
        installs: InstallManager,
    ) -> Self {
        Self {
            bridge,
            data_dir,
            installs: Mutex::new(installs),
            settings_file,
            settings_guard: Mutex::new(None),
            voice: voice_capture::CaptureManager::default(),
            whisper: std::sync::Arc::default(),
            view_files: std::sync::Mutex::new(HashSet::new()),
        }
    }

    /// Backend dotenv file path this app edits (`~/chibi-bot/settings`; the
    /// backend hardcodes the location, there is no XDG equivalent).
    pub fn resolve_settings_path() -> Result<PathBuf, CmdError> {
        Ok(backend_settings::settings_path()?)
    }

    /// Path of the backend dotenv file this state edits.
    pub fn backend_settings_path(&self) -> &Path {
        &self.settings_file
    }

    // -- app-level settings (section 6.1) -----------------------------------

    /// Current app settings; a missing or corrupt file reads as defaults.
    pub fn app_settings(&self) -> AppSettings {
        app_settings::load(&self.data_dir)
    }

    /// Persist app settings and return the stored (normalized) document.
    pub fn save_app_settings(&self, settings: &AppSettings) -> Result<AppSettings, CmdError> {
        let stored = app_settings::save(&self.data_dir, settings)?;
        // Section 6.1: the app-level `backendBin` key is the editable form of
        // the persisted backend path, so it goes through the same store the
        // spawn resolution reads (section 5.2 step 2). `None` leaves the store
        // untouched: clearing the field must not forget a verified install.
        if let Some(bin) = &stored.backend_bin {
            backend_store::save_backend_path(Path::new(bin));
        }
        Ok(stored)
    }

    /// Effective backend binary resolution plus where the running binary and
    /// the pipx venv come from, for the settings status row.
    ///
    /// The origin probe (`pipx list --json`) is time-bounded: a failure or a
    /// timeout leaves the origin `unknown` ("cannot tell"), never a guess that
    /// the venv is a registry install.
    pub async fn backend_info(&self) -> BackendInfo {
        self.backend_info_within(
            &SysProbe {
                timeout: ORIGIN_PROBE_TIMEOUT,
            },
            ORIGIN_PROBE_TIMEOUT,
        )
        .await
    }

    /// [`AppState::backend_info`] with an injected probe executor and an
    /// explicit budget (test seams: the origin lands on the wire without
    /// shelling out to the host's pipx, and a probe that never answers cannot
    /// hang the call).
    pub async fn backend_info_within(&self, exec: &dyn ProbeExec, budget: Duration) -> BackendInfo {
        let env_override = std::env::var("CHIBI_BACKEND_BIN")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
        let persisted = backend_store::load_backend_path();
        let resolved = env_override
            .clone()
            .map(PathBuf::from)
            .or_else(|| persisted.clone());
        let ready = self.bridge.ready_info();
        // One pipx read under the budget: no answer at all (failure, timeout,
        // no `chibi-bot` venv) leaves the origin unknown.
        let venv = tokio::time::timeout(budget, pipx_venv(exec, PACKAGE))
            .await
            .ok()
            .flatten();
        let fields = origin_fields(
            resolved.as_deref(),
            env_override.is_some(),
            &self.app_venv_binary(),
            venv.as_ref(),
        );
        BackendInfo {
            env_override,
            persisted_path: persisted.map(|p| p.display().to_string()),
            resolved_program: resolved.map(|p| p.display().to_string()),
            venv_spec: fields.spec,
            venv_spec_origin: fields.spec_origin,
            venv_spec_version: fields.spec_version,
            backend_source: fields.backend_source,
            mock: self.bridge.is_mock(),
            protocol_version: ready.as_ref().map(|r| r.protocol_version),
            server_version: ready.and_then(|r| r.server_version),
        }
    }

    /// Console script of the app-owned venv rung:
    /// `<data_root>/venv/bin/chibi`.
    fn app_venv_binary(&self) -> PathBuf {
        venv_binary(&venv_dir_for(&self.data_dir))
    }

    // -- backend dotenv settings (section 6.2) ------------------------------

    /// Read the backend settings file, generating it first when missing
    /// (section 5.5), and capture the editing-session guard.
    pub async fn settings_read(&self) -> Result<SettingsSnapshot, CmdError> {
        let path = self.backend_settings_path().to_path_buf();
        let existed = path.exists();
        let mut applied_defaults = Vec::new();
        if !existed {
            let base = path
                .parent()
                .map(Path::to_path_buf)
                .ok_or_else(|| CmdError::new(codes::IO, "settings path has no parent"))?;
            backend_settings::ensure_chibi_bot_dirs(&base)?;
            let text = backend_settings::generate_settings_text(&base);
            let mut doc = SettingsDoc::parse(&text);
            for (key, value) in DESKTOP_GENERATION_DEFAULTS {
                doc.set_key(key, value, None, None);
                applied_defaults.push(key.to_owned());
            }
            backend_settings::save_settings(&doc, &path, None)?;
        }
        self.settings_snapshot_from(&path, existed, applied_defaults)
            .await
    }

    /// Re-read the file without regenerating it ("Reload from disk").
    pub async fn settings_reload(&self) -> Result<SettingsSnapshot, CmdError> {
        let path = self.backend_settings_path().to_path_buf();
        self.settings_snapshot_from(&path, true, Vec::new()).await
    }

    async fn settings_snapshot_from(
        &self,
        path: &Path,
        existed_before: bool,
        applied_defaults: Vec<String>,
    ) -> Result<SettingsSnapshot, CmdError> {
        let (doc, meta) = backend_settings::load_settings(path)?;
        *self.settings_guard.lock().await = Some(meta);
        Ok(build_snapshot(
            path,
            existed_before,
            meta,
            &doc,
            applied_defaults,
        ))
    }

    /// Apply edits to the settings file through the lossless engine and
    /// re-read the result. The engine's `(mtime, len)` guard refuses the write
    /// when the file changed on disk since the last read, unless the request
    /// carries `force: true`.
    pub async fn settings_save(
        &self,
        request: &SettingsSaveRequest,
    ) -> Result<SettingsSnapshot, CmdError> {
        let path = self.backend_settings_path().to_path_buf();
        if !path.exists() {
            // Nothing to edit: generate it first, then apply the edits on top.
            self.settings_read().await?;
        }
        let (mut doc, _) = backend_settings::load_settings(&path)?;

        let mut invalid: Vec<String> = Vec::new();
        for edit in &request.edits {
            let key = edit.key.trim();
            if key.is_empty() {
                continue;
            }
            match &edit.value {
                None => doc.clear(key),
                Some(value) => match registry_get(key) {
                    Some(def) => match validate_value(&def.kind, value) {
                        Ok(()) => doc.set(def, value),
                        Err(reason) => invalid.push(format!("{key}: {reason}")),
                    },
                    None => doc.set_key(key, value, None, None),
                },
            }
        }
        if !invalid.is_empty() {
            return Err(CmdError::new(
                codes::INVALID_VALUE,
                format!("invalid value(s): {}", invalid.join("; ")),
            ));
        }

        // Section 6.3: the editor never shows this row, so the written file
        // keeps it pinned.
        if !matches!(doc.get(PINNED_KEY), ValueState::Absent) {
            doc.set_key(PINNED_KEY, PINNED_VALUE, None, None);
        }

        let guard = if request.force {
            None
        } else {
            *self.settings_guard.lock().await
        };
        let meta = backend_settings::save_settings(&doc, &path, guard)?;
        *self.settings_guard.lock().await = Some(meta);
        Ok(build_snapshot(&path, true, meta, &doc, Vec::new()))
    }

    /// Disk-conflict check against the editing-session guard (section 5.5).
    pub async fn settings_check_conflict(&self) -> Result<ConflictReport, CmdError> {
        let path = self.backend_settings_path().to_path_buf();
        let current = backend_settings::stat_settings(&path)?;
        let changed = match (*self.settings_guard.lock().await, current) {
            (Some(expected), Some(current)) => current != expected,
            // No session yet: nothing to protect against. The file vanishing
            // mid-session is a change like any other.
            (None, _) => false,
            (Some(_), None) => true,
        };
        Ok(ConflictReport {
            changed,
            meta: current.map(FileMetaWire::from),
        })
    }

    // -- thread store (section 2.4) -----------------------------------------

    pub fn thread_list(&self) -> Result<Vec<ThreadMeta>, CmdError> {
        Ok(thread_store::list(&self.data_dir)?)
    }

    pub fn thread_load(&self, thread_id: &str) -> Result<StoredThread, CmdError> {
        Ok(thread_store::load(&self.data_dir, thread_id)?)
    }

    pub fn thread_save(&self, thread: &StoredThread) -> Result<ThreadMeta, CmdError> {
        Ok(thread_store::save(&self.data_dir, thread)?)
    }

    pub fn thread_delete(&self, thread_id: &str) -> Result<bool, CmdError> {
        Ok(thread_store::delete(&self.data_dir, thread_id)?)
    }

    /// Case-insensitive search over the stored thread titles and message
    /// bodies (roadmap item 2), newest first and capped by
    /// [`thread_store::SEARCH_LIMIT`]. Strictly local: nothing reaches the
    /// backend.
    pub fn thread_search(&self, query: &str) -> Result<Vec<ThreadHit>, CmdError> {
        Ok(thread_store::search(&self.data_dir, query)?)
    }

    /// Persisted folder group names (roadmap item 9 follow-up), canonical
    /// order. Strictly local: the list lives beside the thread snapshots and
    /// never reaches the backend.
    pub fn group_list(&self) -> Result<Vec<String>, CmdError> {
        Ok(thread_store::list_groups(&self.data_dir)?)
    }

    /// Create one persisted group; answers the new canonical list. A blank
    /// name is refused, an existing one (case-insensitive) is not duplicated.
    pub fn group_create(&self, name: &str) -> Result<Vec<String>, CmdError> {
        Ok(thread_store::create_group(&self.data_dir, name)?)
    }

    /// Rename one persisted group and re-file its threads; answers the new
    /// canonical list. Blank names are refused; a target that already exists
    /// (case-insensitive) merges the two groups.
    pub fn group_rename(&self, from: &str, to: &str) -> Result<Vec<String>, CmdError> {
        Ok(thread_store::rename_group(&self.data_dir, from, to)?)
    }

    /// Delete one persisted group and ungroup its threads (no chat is
    /// deleted); answers the new canonical list.
    pub fn group_delete(&self, name: &str) -> Result<Vec<String>, CmdError> {
        Ok(thread_store::delete_group(&self.data_dir, name)?)
    }

    // -- collection store (desktop-client-only forwarded-message canvases) --

    /// Sidebar list of collection snapshots, newest first. Strictly local: a
    /// collection is a desktop-client-only entity, nothing reaches the bridge.
    pub fn collection_list(&self) -> Result<Vec<CollectionMeta>, CmdError> {
        Ok(collection_store::list(&self.data_dir)?)
    }

    /// Full snapshot of one collection (forwarded entries included).
    pub fn collection_load(&self, collection_id: &str) -> Result<StoredCollection, CmdError> {
        Ok(collection_store::load(&self.data_dir, collection_id)?)
    }

    /// Persist one collection snapshot atomically; answers its sidebar
    /// projection.
    pub fn collection_save(
        &self,
        collection: &StoredCollection,
    ) -> Result<CollectionMeta, CmdError> {
        Ok(collection_store::save(&self.data_dir, collection)?)
    }

    /// Delete one collection snapshot; `false` when it was already gone.
    pub fn collection_delete(&self, collection_id: &str) -> Result<bool, CmdError> {
        Ok(collection_store::delete(&self.data_dir, collection_id)?)
    }

    // -- file panes: allowlisted view-file access (splitview_file_access) ----

    /// Approve one path for viewing: canonicalize it (a missing path is
    /// `not_found`) and register the canonical form in the allowlist.
    pub fn approve_view_file(&self, path: &Path) -> Result<PathBuf, CmdError> {
        let mut allowlist = self
            .view_files
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        allow_view_path(&mut allowlist, path)
    }

    /// The allowlist gate for one file-pane request: re-canonicalize the
    /// incoming path and require membership in the approved set. A path that
    /// vanished is `not_found`; a path that now resolves elsewhere (a swapped
    /// symlink) or was never approved is `invalid_value`. The canonical form is
    /// what the caller reads or serves. Both `read_text_file` and the
    /// `viewfile://` protocol go through this method, so the allowlist never
    /// leaves this type.
    pub(crate) fn resolve_view_file(&self, path: &Path) -> Result<PathBuf, CmdError> {
        let allowlist = self
            .view_files
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        canonical_allowed_path(&allowlist, path)
    }

    /// Read one approved file for a text viewer. The incoming path is
    /// re-canonicalized at read time and must still be in the allowlist: a
    /// symlink swapped in after approval resolves to its unapproved target
    /// and is refused with `invalid_value`.
    pub fn read_text_file(
        &self,
        path: &Path,
        max_bytes: Option<u32>,
    ) -> Result<ViewFileRead, CmdError> {
        let canonical = self.resolve_view_file(path)?;
        read_canonical_view_file(&canonical, max_bytes)
    }

    /// The destination check behind `save_view_file`: refuse a copy whose
    /// destination resolves to the same file as the approved source (a save
    /// over itself is a no-op at best and truncates the file at worst) or
    /// onto a directory. Same-file detection covers the canonical path, a
    /// not-yet-existing name inside a symlinked parent, and a hard link to
    /// the source at a different path (same device and inode).
    pub(crate) fn resolve_save_destination(
        source: &Path,
        destination: &Path,
    ) -> Result<PathBuf, CmdError> {
        if destination.is_dir() {
            return Err(CmdError::new(
                codes::INVALID_VALUE,
                "destination is a directory, not a file path",
            ));
        }
        // The destination usually does not exist yet, so it is also compared
        // through its canonicalized parent (which resolves any symlinked
        // folder) against the canonical source.
        let canonical_source = source
            .canonicalize()
            .map_err(|e| CmdError::new(codes::NOT_FOUND, format!("file not found: {e}")))?;
        let same = match destination.canonicalize() {
            Ok(canonical_destination) => canonical_destination == canonical_source,
            Err(_) => match (destination.parent(), destination.file_name()) {
                (Some(parent), Some(name)) => parent
                    .canonicalize()
                    .map(|canonical_parent| canonical_parent.join(name) == canonical_source)
                    .unwrap_or(false),
                _ => false,
            },
        } || same_inode(&canonical_source, destination);
        if same {
            return Err(CmdError::new(
                codes::INVALID_VALUE,
                "source and destination are the same file",
            ));
        }
        Ok(destination.to_path_buf())
    }

    /// Copy one approved file-pane file to a user-chosen destination. The
    /// source passes the same allowlist gate as `read_text_file` and the
    /// `viewfile://` protocol (`resolve_view_file`), so an unapproved path
    /// is refused with `invalid_value` and a vanished one with `not_found`.
    /// The destination is never allowlisted: the user picked it in the save
    /// dialog, and copying to a file the user chose is the point of the
    /// action.
    pub async fn save_view_file(
        &self,
        source: &Path,
        destination: &Path,
    ) -> Result<DownloadedAttachment, CmdError> {
        let canonical_source = self.resolve_view_file(source)?;
        let destination = Self::resolve_save_destination(&canonical_source, destination)?;
        let saved = copy_file(&canonical_source, &destination, "file", "save").await?;
        Ok(DownloadedAttachment {
            saved_path: saved.display().to_string(),
        })
    }

    /// Clone a source thread's backend history into a fresh thread: the
    /// backend's `/new_thread_with_current_context` hidden command, sent as an
    /// ordinary request on the destination thread's identity. The bridge
    /// mints the request id and registers the destination mapping, so every
    /// event the fork produces is already annotated with the new thread.
    pub async fn fork_thread(
        &self,
        source_thread_id: &str,
        new_thread_id: &str,
        name: Option<&str>,
    ) -> Result<ForkThreadAck, CmdError> {
        let prompt = fork_prompt(source_thread_id, name)?;
        let request_id = self
            .bridge
            .send_request(SendRequestSpec {
                prompt,
                thread_id: new_thread_id.to_owned(),
                workspace_root: None,
                editor_context: None,
                model: None,
                attachments: None,
            })
            .await
            .map_err(|e| CmdError::from_bridge(self, e))?;
        Ok(ForkThreadAck {
            request_id,
            thread_id: new_thread_id.to_owned(),
        })
    }

    /// Persist a user thread rename to the backend: the hidden
    /// `/rename_thread <name>` command, sent as an ordinary request on the
    /// renamed thread's own identity. Fire-and-forget on the frontend side:
    /// the terminal frame only echoes the new name, the local rename has
    /// already landed and stays authoritative.
    pub async fn rename_thread(
        &self,
        thread_id: &str,
        name: &str,
    ) -> Result<SendRequestAck, CmdError> {
        let prompt = rename_prompt(name)?;
        let request_id = self
            .bridge
            .send_request(SendRequestSpec {
                prompt,
                thread_id: thread_id.to_owned(),
                workspace_root: None,
                editor_context: None,
                model: None,
                attachments: None,
            })
            .await
            .map_err(|e| CmdError::from_bridge(self, e))?;
        Ok(SendRequestAck { request_id })
    }
}
