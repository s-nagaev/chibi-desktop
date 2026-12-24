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

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Instant;

use chibi_client::backend_settings::{
    self, FileMeta, SettingsDoc, SettingsError, ValueState, registry_get, validate_value,
};
use chibi_client::backend_store;
use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::sync::Mutex;

use crate::app_settings::{self, AppSettings};
use crate::bridge::{
    AttachmentWire, Bridge, ConnectionState, EditorContext, ModelsCatalog, ReadyInfo,
    RequestAttachmentSpec, SendRequestSpec, wire_thread_id,
};
use crate::collection_store::{self, CollectionMeta, StoredCollection};
use crate::install::{InstallManager, InstallPlan, rung_from_id};
use crate::thread_store::{self, StoreError, StoredThread, ThreadHit, ThreadMeta};
use crate::voice_capture;
use crate::voice_transcribe::{self, TranscribeError};

/// Shared Tauri state: the connection bridge, the desktop data root and the
/// installer manager. Managed once at startup (`lib.rs`) and handed to every
/// command by Tauri.
pub struct AppState {
    /// The connection bridge (design-doc section 3): the only layer that
    /// touches the backend process.
    pub bridge: Bridge,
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
    /// (`pick_view_files` / `approve_view_file`). The only gate between the
    /// webview and an arbitrary file: `read_text_file` re-canonicalizes the
    /// requested path and requires membership here, so a swapped symlink
    /// resolves to an unapproved target and is refused.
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

// ---------------------------------------------------------------------------
// Settings payloads
// ---------------------------------------------------------------------------

/// File fingerprint for display (`mtimeMs`); the save guard itself never
/// round-trips through the frontend (see [`AppState::settings_guard`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMetaWire {
    pub mtime_ms: u64,
    pub len: u64,
}

impl From<FileMeta> for FileMetaWire {
    fn from(meta: FileMeta) -> Self {
        let mtime_ms = meta
            .mtime
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        Self {
            mtime_ms,
            len: meta.len,
        }
    }
}

/// State of one key as the lossless engine sees it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyValueWire {
    /// `active` (`KEY=…`), `commented` (`# KEY=…`) or `absent`.
    pub state: String,
    /// Decoded value for `active`; the parsed value of a commented line when it
    /// had one; `None` for `absent` and for an unparseable comment.
    pub value: Option<String>,
    /// Whether the client's registry knows this key (unknown keys stay visible
    /// as read-only rows and are preserved verbatim on save).
    pub known: bool,
}

impl KeyValueWire {
    fn from_state(state: ValueState, known: bool) -> Self {
        match state {
            ValueState::Active { value } => Self {
                state: "active".to_owned(),
                value: Some(value),
                known,
            },
            ValueState::Commented { value } => Self {
                state: "commented".to_owned(),
                value,
                known,
            },
            ValueState::Absent => Self {
                state: "absent".to_owned(),
                value: None,
                known,
            },
        }
    }
}

/// Whole-file view of the backend settings file (task 7's editor paints from
/// this): every key found in the file, its state, and what the file lacks.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSnapshot {
    pub path: String,
    /// `false` when this call generated the file (first run, section 5.5).
    pub existed: bool,
    pub meta: Option<FileMetaWire>,
    /// Every key present in the file, in file order.
    pub values: Vec<(String, KeyValueWire)>,
    /// Keys in the file the client registry does not know.
    pub unknown_keys: Vec<String>,
    /// Registry keys with no line at all in the file.
    pub missing_keys: Vec<String>,
    /// Section 6.3 generation defaults applied to a freshly created file.
    pub applied_defaults: Vec<String>,
}

/// One edit of a settings save request. `value: None` comments the key out
/// (the engine never writes `KEY=`, which would read as *empty but set*).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsEdit {
    pub key: String,
    #[serde(default)]
    pub value: Option<String>,
}

/// Save request: the edits, and whether the on-disk guard may be overridden.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SettingsSaveRequest {
    pub edits: Vec<SettingsEdit>,
    /// `true` = "Keep my changes": write even when the file changed on disk
    /// since it was read.
    pub force: bool,
}

/// Answer of the disk-conflict check (section 5.5/6.4): the banner reads
/// `changed`, and "Reload from disk" re-reads.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictReport {
    /// `true` when the file's fingerprint no longer matches the editing
    /// session's guard.
    pub changed: bool,
    /// Current fingerprint on disk (`None` when the file is gone).
    pub meta: Option<FileMetaWire>,
}

/// Answer of `send_request`: the minted wire request id, so the UI can offer a
/// targeted cancel for exactly this request (section 3.3).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendRequestAck {
    pub request_id: String,
}

/// Answer of `fork_thread`: the minted request id plus the destination thread
/// id the UI opened. The fork's outcome arrives as `backend://result` /
/// `backend://error` on the destination thread's identity.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkThreadAck {
    pub request_id: String,
    pub thread_id: String,
}

/// Effective backend binary resolution (settings screen status row): the
/// section 5.2 order, reported rather than inferred by the UI.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendInfo {
    /// `CHIBI_BACKEND_BIN`, when set and non-empty.
    pub env_override: Option<String>,
    /// Path persisted by the installer (`backend.json`).
    pub persisted_path: Option<String>,
    /// What the next spawn will actually use (`None` = plain `chibi` from
    /// `PATH`).
    pub resolved_program: Option<String>,
    /// The bridge drives `MockBackend` (`--mock`).
    pub mock: bool,
    /// Protocol version of the live handshake, when connected.
    pub protocol_version: Option<u64>,
    /// Advertised server version, when the backend reported one.
    pub server_version: Option<String>,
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

impl AppState {
    pub fn new(
        bridge: Bridge,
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

    /// Effective backend binary resolution, for the settings status row.
    pub fn backend_info(&self) -> BackendInfo {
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
        BackendInfo {
            env_override,
            persisted_path: persisted.map(|p| p.display().to_string()),
            resolved_program: resolved.map(|p| p.display().to_string()),
            mock: self.bridge.is_mock(),
            protocol_version: ready.as_ref().map(|r| r.protocol_version),
            server_version: ready.and_then(|r| r.server_version),
        }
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

/// Build the backend's hidden fork command line:
/// `/new_thread_with_current_context <source_wire_id> [name]`. The source
/// thread id travels on the wire as its masked-hash id (`wire_thread_id`), the
/// same conversion every request frame uses; the destination's id comes from
/// the request frame's own `thread_id` field. An empty source id is rejected
/// here: a fork without a source would only produce a backend-side
/// `invalid_argument` round trip.
fn fork_prompt(source_thread_id: &str, name: Option<&str>) -> Result<String, String> {
    let source = source_thread_id.trim();
    if source.is_empty() {
        return Err("source thread id must not be empty".to_owned());
    }
    let mut prompt = format!(
        "/new_thread_with_current_context {}",
        crate::bridge::wire_thread_id(source)
    );
    if let Some(name) = name.map(str::trim).filter(|n| !n.is_empty()) {
        prompt.push(' ');
        prompt.push_str(name);
    }
    Ok(prompt)
}

/// Build the backend's hidden rename command line: `/rename_thread <name>`.
/// An empty name or one containing a newline is rejected here: the backend
/// refuses both with an `invalid_argument` round trip.
fn rename_prompt(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("thread name must not be empty".to_owned());
    }
    if name.contains('\n') {
        return Err("thread name must be a single line".to_owned());
    }
    Ok(format!("/rename_thread {name}"))
}

/// Project a parsed document onto the wire snapshot.
fn build_snapshot(
    path: &Path,
    existed: bool,
    meta: FileMeta,
    doc: &SettingsDoc,
    applied_defaults: Vec<String>,
) -> SettingsSnapshot {
    let file_keys = doc.file_keys();
    let mut values = Vec::new();
    let mut unknown_keys = Vec::new();
    for key in file_keys.iter().copied() {
        let known = registry_get(key).is_some();
        if !known {
            unknown_keys.push(key.to_owned());
        }
        values.push((
            key.to_owned(),
            KeyValueWire::from_state(doc.get(key), known),
        ));
    }
    let missing_keys = backend_settings::REGISTRY
        .iter()
        .filter(|def| !file_keys.contains(&def.key))
        .map(|def| def.key.to_owned())
        .collect();
    SettingsSnapshot {
        path: path.display().to_string(),
        existed,
        meta: Some(FileMetaWire::from(meta)),
        values,
        unknown_keys,
        missing_keys,
        applied_defaults,
    }
}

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

/// Fork a thread's context into a new thread: the backend's
/// `/new_thread_with_current_context` hidden command. `invoke("fork_thread",
/// { sourceThreadId, newThreadId, name? })` sends the command as an ordinary
/// request on the destination thread's identity (the backend clones the
/// source's history into the bucket that id hashes to). The answer is
/// `{ requestId, threadId }`; the outcome arrives as `backend://result` /
/// `backend://error` correlated to the request id, on the destination
/// thread's identity.
#[tauri::command(rename_all = "camelCase")]
pub async fn fork_thread(
    state: State<'_, AppState>,
    source_thread_id: String,
    new_thread_id: String,
    name: Option<String>,
) -> Result<ForkThreadAck, CmdError> {
    if new_thread_id.trim().is_empty() {
        return Err(CmdError::new(
            codes::INVALID_VALUE,
            "new thread id must not be empty",
        ));
    }
    state
        .fork_thread(&source_thread_id, &new_thread_id, name.as_deref())
        .await
}

/// Persist a user thread rename to the backend (the hidden `/rename_thread`
/// command). `invoke("rename_thread", { threadId, name })` sends the command
/// as an ordinary request on the renamed thread's own identity; the answer is
/// `{ requestId }` and the outcome arrives as `backend://result` /
/// `backend://error` correlated to it. The terminal frame only echoes the
/// name: the local rename already landed, so the frontend fire-and-forgets.
#[tauri::command(rename_all = "camelCase")]
pub async fn rename_thread(
    state: State<'_, AppState>,
    thread_id: String,
    name: String,
) -> Result<SendRequestAck, CmdError> {
    if thread_id.trim().is_empty() {
        return Err(CmdError::new(
            codes::INVALID_VALUE,
            "thread id must not be empty",
        ));
    }
    state.rename_thread(&thread_id, &name).await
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

/// Effective backend binary resolution and live connection summary.
#[tauri::command]
pub fn get_backend_info(state: State<'_, AppState>) -> BackendInfo {
    state.backend_info()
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
/// omitted for the recommended rung). Progress and the outcome arrive as
/// `backend://install_progress` events.
#[tauri::command]
pub async fn install_start(
    state: State<'_, AppState>,
    rung: Option<String>,
) -> Result<String, CmdError> {
    let rung =
        match rung.as_deref() {
            Some(id) => Some(rung_from_id(id).ok_or_else(|| {
                CmdError::new(codes::INVALID_VALUE, format!("unknown rung: {id}"))
            })?),
            None => None,
        };
    state
        .installs
        .lock()
        .await
        .start(rung)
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

/// Sidebar list of thread snapshots, newest first.
#[tauri::command]
pub fn thread_list(state: State<'_, AppState>) -> Result<Vec<ThreadMeta>, CmdError> {
    state.thread_list()
}

/// Full snapshot of one thread (messages included).
#[tauri::command(rename_all = "camelCase")]
pub fn thread_load(
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<StoredThread, CmdError> {
    state.thread_load(&thread_id)
}

/// Persist one thread snapshot atomically (temp file + rename) and return its
/// sidebar projection.
#[tauri::command]
pub fn thread_save(
    state: State<'_, AppState>,
    thread: StoredThread,
) -> Result<ThreadMeta, CmdError> {
    state.thread_save(&thread)
}

/// Delete one thread snapshot; `false` when it was already gone.
#[tauri::command(rename_all = "camelCase")]
pub fn thread_delete(state: State<'_, AppState>, thread_id: String) -> Result<bool, CmdError> {
    state.thread_delete(&thread_id)
}

/// Case-insensitive search over the stored thread titles and message bodies
/// (roadmap item 2): `invoke("thread_search", { query })` answers a
/// newest-first list of hits with a match count and a plain-text snippet. It
/// never touches the backend connection, so it works while disconnected.
#[tauri::command(rename_all = "camelCase")]
pub fn thread_search(
    state: State<'_, AppState>,
    query: String,
) -> Result<Vec<ThreadHit>, CmdError> {
    state.thread_search(&query)
}

/// Persisted folder group names (roadmap item 9 follow-up), in canonical
/// case-insensitive alphabetical order. `invoke("group_list")` answers the
/// explicit groups, including the ones that currently hold no thread.
#[tauri::command]
pub fn group_list(state: State<'_, AppState>) -> Result<Vec<String>, CmdError> {
    state.group_list()
}

/// Create one persisted group: `invoke("group_create", { name })` answers the
/// new canonical list. A blank name fails with `invalid_value`; an existing
/// name (case-insensitive) is not duplicated.
#[tauri::command]
pub fn group_create(state: State<'_, AppState>, name: String) -> Result<Vec<String>, CmdError> {
    state.group_create(&name)
}

/// Rename one persisted group and re-file its threads:
/// `invoke("group_rename", { from, to })` answers the new canonical list.
/// Blank names fail with `invalid_value`; a target that already exists
/// (case-insensitive) merges the two groups.
#[tauri::command]
pub fn group_rename(
    state: State<'_, AppState>,
    from: String,
    to: String,
) -> Result<Vec<String>, CmdError> {
    state.group_rename(&from, &to)
}

/// Delete one persisted group and ungroup its threads:
/// `invoke("group_delete", { name })` answers the new canonical list. No chat
/// is deleted, the threads of the group stay and become ungrouped.
#[tauri::command]
pub fn group_delete(state: State<'_, AppState>, name: String) -> Result<Vec<String>, CmdError> {
    state.group_delete(&name)
}

/// Sidebar list of collection snapshots, newest first. `invoke("collection_list")`
/// answers the desktop-client-only collection rows; nothing reaches the backend.
#[tauri::command]
pub fn collection_list(state: State<'_, AppState>) -> Result<Vec<CollectionMeta>, CmdError> {
    state.collection_list()
}

/// Full snapshot of one collection (`invoke("collection_load", { collectionId })`).
#[tauri::command(rename_all = "camelCase")]
pub fn collection_load(
    state: State<'_, AppState>,
    collection_id: String,
) -> Result<StoredCollection, CmdError> {
    state.collection_load(&collection_id)
}

/// Persist one collection snapshot atomically (temp file + rename) and return
/// its sidebar projection.
#[tauri::command]
pub fn collection_save(
    state: State<'_, AppState>,
    collection: StoredCollection,
) -> Result<CollectionMeta, CmdError> {
    state.collection_save(&collection)
}

/// Delete one collection snapshot; `false` when it was already gone.
#[tauri::command(rename_all = "camelCase")]
pub fn collection_delete(
    state: State<'_, AppState>,
    collection_id: String,
) -> Result<bool, CmdError> {
    state.collection_delete(&collection_id)
}

// ---------------------------------------------------------------------------
// Media attachments (media capability: history, download, picker, asset URI)
// ---------------------------------------------------------------------------

/// Root the backend stores agent media and user uploads under:
/// `~/chibi-bot/data/{media,uploads}/<storage_id>/<thread_id>/`. The backend
/// hardcodes the `~/chibi-bot` base (no XDG), same convention as its dotenv
/// settings file this app edits.
pub fn backend_attachment_root() -> Result<PathBuf, CmdError> {
    Ok(backend_settings::settings_base_dir()?.join("data"))
}

/// Canonicalize one client-supplied attachment path and assert it lives
/// inside the backend data root. Every attachment path that reaches the
/// webview (or leaves the storage as a download) is untrusted input: a
/// symlink inside the storage must not smuggle a path outside it, so the
/// canonical form is checked, not the literal one.
pub(crate) fn validate_attachment_path(path: &Path) -> Result<PathBuf, CmdError> {
    let root = backend_attachment_root()?;
    let canonical_root = root.canonicalize().map_err(|e| {
        CmdError::new(
            codes::IO,
            format!("attachment storage root is not available: {e}"),
        )
    })?;
    let canonical = path
        .canonicalize()
        .map_err(|e| CmdError::new(codes::NOT_FOUND, format!("attachment not found: {e}")))?;
    if !canonical.starts_with(&canonical_root) {
        return Err(CmdError::new(
            codes::INVALID_VALUE,
            "attachment path is outside the backend attachment storage",
        ));
    }
    Ok(canonical)
}

/// Persisted attachment history of one thread: the `get_attachments` answer
/// (one camelCase entry per persisted attachment, `threadId` annotated by the
/// bridge). Called on `thread_load` and after every reconnect; live
/// `backend://attachment` events are best-effort pushes only, and
/// background/scheduled media has no terminal frame to drain at all, so this
/// command is the single history-recovery path. Capability-gated: a backend
/// whose ready frame did not advertise `media` fails with a plain error
/// (the UI hides the affordance on `get_ready_info().media === false`).
#[tauri::command(rename_all = "camelCase")]
pub async fn get_attachments(
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<Vec<AttachmentWire>, CmdError> {
    state
        .bridge
        .get_attachments(&thread_id)
        .await
        .map_err(|e| CmdError::from_bridge(&state, e))
}

/// The `download_attachment` answer: where the stored file was saved.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedAttachment {
    pub saved_path: String,
}

/// Copy one stored attachment to a user-chosen destination (the save flow of
/// the file/agent-media bubbles). The source is validated against the
/// backend attachment storage (canonicalize + prefix assert); the
/// destination is whatever the user's save dialog picked and is created
/// (parents included) if missing.
#[tauri::command(rename_all = "camelCase")]
pub async fn download_attachment(
    source_path: String,
    destination_path: String,
) -> Result<DownloadedAttachment, CmdError> {
    let source = validate_attachment_path(Path::new(&source_path))?;
    copy_attachment(&source, Path::new(&destination_path)).await
}

/// The copy behind `download_attachment`, separated so the storage
/// validation stays testable without a Tauri runtime.
pub(crate) async fn copy_attachment(
    source: &Path,
    destination: &Path,
) -> Result<DownloadedAttachment, CmdError> {
    let saved = copy_file(source, destination, "attachment", "download").await?;
    Ok(DownloadedAttachment {
        saved_path: saved.display().to_string(),
    })
}

/// How many leading bytes [`extension_for_bytes`] sniffs: enough for every
/// magic signature the `infer` matcher knows.
const SNIFF_BYTES: usize = 8 * 1024;

/// Guessed file extension (without the dot) for a byte prefix, backed by
/// `infer`. `None` when no signature matches.
pub(crate) fn extension_for_bytes(bytes: &[u8]) -> Option<String> {
    infer::get(bytes).map(|kind| kind.extension().to_owned())
}

/// Whether a file name already carries an extension (`name.png`). A lone
/// leading dot (`.bashrc`) is a hidden name, not an extension, matching
/// `Path::extension`.
pub(crate) fn has_extension(filename: &str) -> bool {
    Path::new(filename).extension().is_some()
}

/// Compose the resolved attachment name: a name that already has an
/// extension is left untouched; otherwise the sniffed extension is appended
/// to the requested base (the source file name when the base is empty). With
/// nothing sniffed, the source path's own extension is the fallback, and with
/// none there the name stays as given.
pub(crate) fn compose_attachment_filename(
    filename: &str,
    source: &Path,
    extension: Option<&str>,
) -> String {
    if has_extension(filename) {
        return filename.to_owned();
    }
    let source_name = source
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let source_stem = source
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    if let Some(ext) = extension {
        let base = if filename.is_empty() {
            source_stem
        } else {
            filename.to_owned()
        };
        return format!("{base}.{ext}");
    }
    if let Some(ext) = source.extension().and_then(|ext| ext.to_str()) {
        if filename.is_empty() {
            return source_name;
        }
        return format!("{filename}.{ext}");
    }
    filename.to_owned()
}

/// The `resolve_attachment_filename` answer: fill in the missing extension
/// of a stored attachment name by sniffing the first bytes of the file. A
/// name that already has an extension is returned untouched without reading
/// the disk. The source must be either under the backend attachment storage
/// or an approved file-pane path (the same allowlist gate as
/// `save_view_file`); arbitrary paths are refused.
#[tauri::command(rename_all = "camelCase")]
pub async fn resolve_attachment_filename(
    state: State<'_, AppState>,
    source_path: String,
    filename: String,
) -> Result<String, CmdError> {
    state
        .resolve_attachment_filename(Path::new(&source_path), filename)
        .await
}

impl AppState {
    /// The logic behind `resolve_attachment_filename`, separated so tests can
    /// drive it without a Tauri runtime.
    pub async fn resolve_attachment_filename(
        &self,
        source: &Path,
        filename: String,
    ) -> Result<String, CmdError> {
        if has_extension(&filename) {
            return Ok(filename);
        }
        let canonical = match validate_attachment_path(source) {
            Ok(path) => path,
            Err(_) => self.resolve_view_file(source)?,
        };
        let bytes = sniff_file_head(&canonical).await?;
        let extension = extension_for_bytes(&bytes);
        Ok(compose_attachment_filename(
            &filename,
            &canonical,
            extension.as_deref(),
        ))
    }
}

/// Read the first [`SNIFF_BYTES`] bytes of a validated file, off the async
/// executor.
async fn sniff_file_head(path: &Path) -> Result<Vec<u8>, CmdError> {
    let path = path.to_path_buf();
    let bytes = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
        use std::io::Read;
        let file = std::fs::File::open(&path)?;
        let mut buf = Vec::with_capacity(SNIFF_BYTES);
        file.take(SNIFF_BYTES as u64).read_to_end(&mut buf)?;
        Ok(buf)
    })
    .await
    .map_err(|e| CmdError::new(codes::FAILED, format!("sniff task failed: {e}")))?;
    bytes.map_err(|e| CmdError::new(codes::IO, format!("could not read attachment: {e}")))
}

/// Whether two paths resolve to the same file through the filesystem's own
/// identity (device and inode): a hard link to the source canonicalizes to
/// its own path, so the path comparisons never catch it, and copying over it
/// would truncate the shared inode before the source is read. Non-Unix
/// filesystems answer false (the canonical comparisons cover the same-path
/// cases there).
#[allow(unused_variables)]
fn same_inode(source: &Path, destination: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match (std::fs::metadata(source), std::fs::metadata(destination)) {
            (Ok(source_meta), Ok(destination_meta)) => {
                source_meta.dev() == destination_meta.dev()
                    && source_meta.ino() == destination_meta.ino()
            }
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

/// Copy one regular file to a destination path, creating its parent
/// directories first. Shared by `download_attachment` (the attachment save
/// flow, `subject` = "attachment", `verb` = "download") and `save_view_file`
/// (the file pane's Save action); the callers own the source validation.
/// Filesystem work stays off the async executor (the shell runs tokio).
/// Answers the destination path as given.
pub(crate) async fn copy_file(
    source: &Path,
    destination: &Path,
    subject: &str,
    verb: &str,
) -> Result<PathBuf, CmdError> {
    if !source.is_file() {
        return Err(CmdError::new(
            codes::INVALID_VALUE,
            format!("{subject} source is not a regular file"),
        ));
    }
    let destination = destination.to_path_buf();
    let source = source.to_path_buf();
    tokio::task::spawn_blocking(move || -> std::io::Result<PathBuf> {
        if let Some(parent) = destination.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(&source, &destination)?;
        Ok(destination)
    })
    .await
    .map_err(|e| CmdError::new(codes::FAILED, format!("{verb} task failed: {e}")))?
    .map_err(|e| CmdError::new(codes::IO, format!("{verb} failed: {e}")))
}

/// Native file picker for the composer's upload affordance: `invoke(
/// "pick_upload_files", { title? })` opens the platform multi-select dialog
/// and answers the absolute paths the webview then copies into the uploads
/// directory (the desktop owns the copy, the backend owns validation).
/// Cancel answers an empty list, never an error.
#[tauri::command(rename_all = "camelCase")]
pub async fn pick_upload_files(
    app: tauri::AppHandle,
    title: Option<String>,
) -> Result<Vec<String>, CmdError> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = tokio::sync::oneshot::channel::<Vec<String>>();
    let mut builder = app.dialog().file();
    if let Some(title) = title {
        builder = builder.set_title(title);
    }
    builder.pick_files(move |files| {
        let paths = files
            .map(|picked| picked.iter().map(|file| file.to_string()).collect())
            .unwrap_or_default();
        let _ = tx.send(paths);
    });
    rx.await
        .map_err(|_| CmdError::new(codes::FAILED, "file picker was dropped"))
}

/// Native save-file picker for the attachment download flow: `invoke(
/// "pick_save_path", { title?, defaultName? })` opens the platform save
/// dialog pre-named with the attachment's filename and starting in the
/// user's Downloads directory (the same chain the file pane's save dialog
/// uses), answering the chosen absolute destination (the caller then copies
/// the bytes with `download_attachment`). The save variant (not `pick_file`,
/// the open panel) is what lets the user type a new name: an open dialog
/// would force picking an existing file and silently overwrite it. The
/// dialog answers a nonexistent destination by design; `copy_attachment`
/// creates it. Cancel answers `null`, never an error.
#[tauri::command(rename_all = "camelCase")]
pub async fn pick_save_path(
    app: tauri::AppHandle,
    title: Option<String>,
    default_name: Option<String>,
) -> Result<Option<String>, CmdError> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    let mut builder = app.dialog().file();
    if let Some(title) = title {
        builder = builder.set_title(title);
    }
    if let Some(name) = default_name {
        builder = builder.set_file_name(name);
    }
    if let Some(dir) = default_save_directory() {
        builder = builder.set_directory(dir);
    }
    builder.save_file(move |file| {
        let _ = tx.send(file.map(|picked| picked.to_string()));
    });
    rx.await
        .map_err(|_| CmdError::new(codes::FAILED, "save picker was dropped"))
}

/// Native save-file picker for a file pane: `invoke(
/// "pick_save_view_file_path", { name })` opens the platform save dialog
/// pre-named with the file's base name and defaulting to the user's
/// Downloads directory, and answers the chosen absolute destination (the
/// caller then copies the bytes with `save_view_file`). Cancel answers
/// `null`, never an error.
#[tauri::command(rename_all = "camelCase")]
pub async fn pick_save_view_file_path(
    app: tauri::AppHandle,
    name: String,
) -> Result<Option<String>, CmdError> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    let mut builder = app
        .dialog()
        .file()
        .set_title("Save file")
        .set_file_name(name);
    if let Some(dir) = default_save_directory() {
        builder = builder.set_directory(dir);
    }
    builder.save_file(move |file| {
        let _ = tx.send(file.map(|picked| picked.to_string()));
    });
    rx.await
        .map_err(|_| CmdError::new(codes::FAILED, "save picker was dropped"))
}

/// The fallback chain behind the save dialogs' default directory: the
/// platform Downloads directory, then `<home>/Downloads`, then the home
/// directory itself. `None` only when none of them can be resolved, in which
/// case the dialog keeps its own default.
pub(crate) fn save_directory_from(
    downloads: Option<PathBuf>,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(downloads) = downloads {
        return Some(downloads);
    }
    let home = home?;
    let fallback = home.join("Downloads");
    if fallback.is_dir() {
        Some(fallback)
    } else {
        Some(home)
    }
}

/// The directory the save dialogs start in (see [`save_directory_from`] for
/// the chain).
pub(crate) fn default_save_directory() -> Option<PathBuf> {
    save_directory_from(dirs::download_dir(), dirs::home_dir())
}

/// `encodeURIComponent`-equivalent byte encoding, so the asset URI the shell
/// builds is exactly the one the webview's `convertFileSrc` would build
/// (everything outside the unreserved-plus-sub-delims set is percent-escaped).
pub(crate) fn uri_component(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for byte in path.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Displayable `asset://` URI for one stored attachment, so the webview can
/// load local media from the backend storage without ever touching the
/// filesystem itself. The path is validated against the backend attachment
/// storage first; the Tauri asset protocol scope (tauri.conf.json) is the
/// second, independent gate the webview fetch itself passes through.
#[tauri::command(rename_all = "camelCase")]
pub async fn attachment_asset_uri(path: String) -> Result<String, CmdError> {
    let validated = validate_attachment_path(Path::new(&path))?;
    Ok(asset_uri(&validated.display().to_string()))
}

/// The URI builder behind `attachment_asset_uri`, separated for tests (same
/// shape as the webview's `convertFileSrc`: `asset://localhost/<encoded>`,
/// `http://asset.localhost/<encoded>` on Windows).
pub(crate) fn asset_uri(path: &str) -> String {
    let encoded = uri_component(path);
    if cfg!(windows) {
        format!("http://asset.localhost/{encoded}")
    } else {
        format!("asset://localhost/{encoded}")
    }
}

/// Crate version, for the sidebar's About/footer row.
#[tauri::command]
pub fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

/// Open a URL in the system browser. The URL is validated first (`http` and
/// `https` only) and handed to the platform opener as one argument: no shell
/// ever parses it, so a query string cannot turn into a command. The spawn
/// runs on the blocking pool so a slow opener never stalls the runtime.
#[tauri::command(rename_all = "camelCase")]
pub async fn open_external(url: String) -> Result<(), CmdError> {
    validate_external_url(&url)?;
    tokio::task::spawn_blocking(move || {
        let (program, args) = opener_command(&url);
        std::process::Command::new(program)
            .args(args)
            .spawn()
            .map(|_| ())
            .map_err(|e| CmdError::new(codes::FAILED, format!("cannot open the browser: {e}")))
    })
    .await
    .map_err(|e| CmdError::new(codes::FAILED, format!("opener task failed: {e}")))?
}

/// The gate in front of the system opener: only web URLs get through. The
/// scheme must be `http` or `https` (any case) and the authority must carry a
/// non-empty host; an empty string, embedded whitespace and every other
/// scheme (`file:`, `javascript:`, `mailto:`) are refused as `invalid_value`.
fn validate_external_url(url: &str) -> Result<&str, CmdError> {
    let refused = |message: &str| CmdError::new(codes::INVALID_VALUE, message);
    if url.is_empty() || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(refused("the URL is empty or contains whitespace"));
    }
    let lower = url.to_ascii_lowercase();
    let rest = if lower.starts_with("https://") {
        &url[8..]
    } else if lower.starts_with("http://") {
        &url[7..]
    } else {
        return Err(refused("only http and https URLs can be opened"));
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or(authority);
    let host = host.split(':').next().unwrap_or(host);
    if host.is_empty() {
        return Err(refused("the URL has no host"));
    }
    Ok(url)
}

/// Program and arguments that hand one URL to the system browser. Split out
/// from the spawn so the platform mapping is unit-testable; the URL is
/// always its own argument and never a shell word.
fn opener_command(url: &str) -> (&'static str, Vec<String>) {
    opener_command_for(std::env::consts::OS, url)
}

/// The per-OS table behind [`opener_command`]; `os` is the value of
/// `std::env::consts::OS` (`macos`, `windows`, `linux`, ...).
fn opener_command_for(os: &str, url: &str) -> (&'static str, Vec<String>) {
    match os {
        "macos" => ("open", vec![url.to_owned()]),
        // `start` is a cmd builtin, so it needs cmd itself; the empty title
        // argument keeps a quoted URL from being read as the window title.
        "windows" => (
            "cmd",
            vec![
                "/C".to_owned(),
                "start".to_owned(),
                String::new(),
                url.to_owned(),
            ],
        ),
        _ => ("xdg-open", vec![url.to_owned()]),
    }
}

// ---------------------------------------------------------------------------
// File panes: allowlisted view-file access (splitview_file_access)
// ---------------------------------------------------------------------------

/// Hard cap on the bytes a text viewer ever receives in one `read_text_file`
/// answer: a larger request is clamped, never honored.
pub const VIEW_MAX_BYTES: u32 = 8 * 1024 * 1024;
/// Default cap when the caller does not pass `maxBytes` (2 MB head).
pub const DEFAULT_VIEW_MAX_BYTES: u32 = 2 * 1024 * 1024;
/// A binary sniff window: a NUL byte in the first 8 KB marks the file binary.
const VIEW_BINARY_SNIFF_BYTES: usize = 8192;

/// `read_text_file` answer: either the (possibly truncated) text head with
/// the full file size and its mtime, or a binary placeholder. `size` is the
/// full file size in bytes; `mtime` is seconds since the UNIX epoch.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ViewFileRead {
    #[serde(rename_all = "camelCase")]
    Text {
        content: String,
        truncated: bool,
        size: u64,
        mtime: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Binary {},
}

/// Register one user-chosen path for viewing: canonicalize it (a missing path
/// is `not_found`) and insert the canonical form into the allowlist. The
/// allowlist only ever holds canonical paths, so every later membership check
/// compares like with like.
fn allow_view_path(allowlist: &mut HashSet<PathBuf>, path: &Path) -> Result<PathBuf, CmdError> {
    let canonical = path
        .canonicalize()
        .map_err(|e| CmdError::new(codes::NOT_FOUND, format!("file not found: {e}")))?;
    allowlist.insert(canonical.clone());
    Ok(canonical)
}

/// Approve every path a picker returned: a path that fails to canonicalize
/// (disappeared, unreadable) is skipped rather than failing the whole pick.
fn approve_picked_paths<I>(allowlist: &mut HashSet<PathBuf>, picked: I) -> Vec<String>
where
    I: IntoIterator<Item = PathBuf>,
{
    picked
        .into_iter()
        .filter_map(|path| allow_view_path(allowlist, &path).ok())
        .map(|canonical| canonical.to_string_lossy().into_owned())
        .collect()
}

/// The read-time allowlist gate: re-canonicalize the incoming path and require
/// membership in the allowlist. A path that vanished is `not_found`; a path
/// that now resolves elsewhere (a swapped symlink) or was never approved is
/// `invalid_value`. The canonical form is what gets read.
fn canonical_allowed_path(allowlist: &HashSet<PathBuf>, path: &Path) -> Result<PathBuf, CmdError> {
    let canonical = path
        .canonicalize()
        .map_err(|e| CmdError::new(codes::NOT_FOUND, format!("file not found: {e}")))?;
    if !allowlist.contains(&canonical) {
        return Err(CmdError::new(
            codes::INVALID_VALUE,
            format!("{} is not approved for viewing", path.display()),
        ));
    }
    Ok(canonical)
}

/// Truncate a byte buffer to at most `cap` bytes at a UTF-8 character
/// boundary: when the cut would split a multi-byte sequence, back up to the
/// sequence's start so the head decodes without a trailing replacement char.
/// Genuinely invalid bytes in the middle are left in place for the lossy
/// decoder to replace.
fn utf8_floor(bytes: &[u8], cap: usize) -> usize {
    let mut cut = bytes.len().min(cap);
    while cut > 0 {
        match std::str::from_utf8(&bytes[..cut]) {
            Ok(_) => break,
            // An incomplete sequence at the very end: drop only those bytes.
            Err(e) if e.error_len().is_none() => cut = e.valid_up_to(),
            // Invalid bytes are the lossy decoder's job: keep the cut.
            Err(_) => break,
        }
    }
    cut
}

/// The pure read behind `read_text_file`: allowlist gate, then the canonical
/// read. Kept for tests of the allowlist gate and the read together; the
/// `AppState` method composes [`AppState::resolve_view_file`] with
/// [`read_canonical_view_file`].
#[cfg(test)]
pub(crate) fn read_view_file(
    allowlist: &HashSet<PathBuf>,
    path: &Path,
    max_bytes: Option<u32>,
) -> Result<ViewFileRead, CmdError> {
    let canonical = canonical_allowed_path(allowlist, path)?;
    read_canonical_view_file(&canonical, max_bytes)
}

/// The pure read behind `read_text_file` once the allowlist gate has resolved
/// the canonical path: binary sniff (a NUL in the first 8 KB), capped head
/// read with a UTF-8-boundary cut, and the full size plus mtime. `max_bytes`
/// is clamped to [`VIEW_MAX_BYTES`].
pub(crate) fn read_canonical_view_file(
    canonical: &Path,
    max_bytes: Option<u32>,
) -> Result<ViewFileRead, CmdError> {
    use std::io::Read;

    let metadata = std::fs::metadata(canonical)
        .map_err(|e| CmdError::new(codes::NOT_FOUND, format!("file not found: {e}")))?;
    if !metadata.is_file() {
        return Err(CmdError::new(
            codes::INVALID_VALUE,
            "the path is not a regular file",
        ));
    }
    let size = metadata.len();
    let mtime = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs());

    let cap = max_bytes
        .unwrap_or(DEFAULT_VIEW_MAX_BYTES)
        .min(VIEW_MAX_BYTES) as usize;
    let mut file = std::fs::File::open(canonical)
        .map_err(|e| CmdError::new(codes::IO, format!("open failed: {e}")))?;

    // The sniff window is always the first 8 KB (or the whole file if
    // shorter), independent of the content cap: a NUL anywhere there marks
    // the file binary and no content is returned.
    let mut sniff = vec![0u8; VIEW_BINARY_SNIFF_BYTES];
    let mut sniff_len = 0;
    while sniff_len < sniff.len() {
        match file.read(&mut sniff[sniff_len..]) {
            Ok(0) => break,
            Ok(read) => sniff_len += read,
            Err(e) => return Err(CmdError::new(codes::IO, format!("read failed: {e}"))),
        }
    }
    if sniff[..sniff_len].contains(&0) {
        return Ok(ViewFileRead::Binary {});
    }

    // The returned head is at most `cap` bytes: whatever the sniff already
    // holds plus a bounded tail when the file is larger than the window.
    let mut head = Vec::new();
    head.extend_from_slice(&sniff[..sniff_len.min(cap)]);
    let remaining = cap.saturating_sub(head.len());
    if remaining > 0 {
        let mut tail = Vec::new();
        (&mut file)
            .take(remaining as u64)
            .read_to_end(&mut tail)
            .map_err(|e| CmdError::new(codes::IO, format!("read failed: {e}")))?;
        head.extend_from_slice(&tail);
    }
    let truncated = size > cap as u64;
    let cut = utf8_floor(&head, cap);
    let content = String::from_utf8_lossy(&head[..cut]).into_owned();
    Ok(ViewFileRead::Text {
        content,
        truncated,
        size,
        mtime,
    })
}

/// Native multi-file picker for file panes: `invoke("pick_view_files", {
/// title? })` opens the platform multi-select dialog, canonicalizes every
/// picked path, registers it in the view allowlist and answers the canonical
/// paths. Cancel answers an empty list, never an error; a picked path that
/// fails to canonicalize is skipped.
#[tauri::command(rename_all = "camelCase")]
pub async fn pick_view_files(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    title: Option<String>,
) -> Result<Vec<String>, CmdError> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = tokio::sync::oneshot::channel::<Vec<String>>();
    let mut builder = app.dialog().file();
    if let Some(title) = title {
        builder = builder.set_title(title);
    }
    builder.pick_files(move |files| {
        let paths = files
            .map(|picked| picked.iter().map(|file| file.to_string()).collect())
            .unwrap_or_default();
        let _ = tx.send(paths);
    });
    let picked = rx
        .await
        .map_err(|_| CmdError::new(codes::FAILED, "file picker was dropped"))?;
    let mut allowlist = state
        .view_files
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Ok(approve_picked_paths(
        &mut allowlist,
        picked.into_iter().map(PathBuf::from),
    ))
}

/// Approve one persisted file-pane path for viewing (store restore): the path
/// must exist (`not_found` otherwise); the answer is its canonical form, which
/// the store then keeps as the pane's path.
#[tauri::command(rename_all = "camelCase")]
pub fn approve_view_file(state: State<'_, AppState>, path: String) -> Result<String, CmdError> {
    let canonical = state.approve_view_file(Path::new(&path))?;
    Ok(canonical.to_string_lossy().into_owned())
}

/// Read one approved file for a file pane: the path is re-canonicalized and
/// checked against the view allowlist at read time (an unapproved or swapped
/// path fails with `invalid_value`), then the capped text head or the binary
/// placeholder is answered. Never writes and never broadens the asset scope.
/// The read may touch up to the 8 MB hard cap, so it runs off the main thread.
#[tauri::command(rename_all = "camelCase")]
pub async fn read_text_file(
    app: tauri::AppHandle,
    path: String,
    max_bytes: Option<u32>,
) -> Result<ViewFileRead, CmdError> {
    use tauri::Manager;

    tokio::task::spawn_blocking(move || {
        app.state::<AppState>()
            .read_text_file(Path::new(&path), max_bytes)
    })
    .await
    .map_err(|e| CmdError::new(codes::FAILED, format!("read task failed: {e}")))?
}

/// Save one approved file-pane file to a user-chosen destination (the
/// file pane's right-click "Save..." action). The source must still be in
/// the view allowlist (`resolve_view_file`, the same gate as
/// `read_text_file` and `viewfile://`); the destination comes from the
/// native save dialog (`pick_save_view_file_path`) and may not resolve to
/// the same file as the source. Answers the saved path.
#[tauri::command(rename_all = "camelCase")]
pub async fn save_view_file(
    state: State<'_, AppState>,
    source_path: String,
    destination_path: String,
) -> Result<DownloadedAttachment, CmdError> {
    state
        .save_view_file(Path::new(&source_path), Path::new(&destination_path))
        .await
}

// ---------------------------------------------------------------------------
// Microphone capture (STT chain task 5 spike: prove the capture path; the
// whisper integration builds on these commands in task 6)
// ---------------------------------------------------------------------------

/// `voice_start_capture` answer: the live session id and the temp WAV it is
/// writing (16 kHz mono i16 under the app data dir).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStartWire {
    pub session_id: String,
    pub path: String,
}

/// `voice_stop_capture` answer: the finalized file and what it holds.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStopWire {
    pub session_id: String,
    pub path: String,
    pub duration_seconds: f64,
    pub sample_count: u64,
}

/// Open the default input device and start recording into a temp WAV. The
/// first invocation triggers the macOS TCC microphone prompt (a click, never
/// app startup); a denial is a typed `permission_denied`/`capture_failed`
/// error, not a panic.
#[tauri::command]
pub fn voice_start_capture(state: State<'_, AppState>) -> Result<CaptureStartWire, CmdError> {
    let start = state
        .voice
        .start(state.data_dir.join("voice-captures"))
        .map_err(CmdError::from)?;
    Ok(CaptureStartWire {
        session_id: start.session_id,
        path: start.path.display().to_string(),
    })
}

/// Stop the live session, finalize the WAV and report path + duration.
#[tauri::command]
pub fn voice_stop_capture(state: State<'_, AppState>) -> Result<CaptureStopWire, CmdError> {
    let stop = state.voice.stop().map_err(CmdError::from)?;
    Ok(CaptureStopWire {
        session_id: stop.session_id,
        path: stop.path.display().to_string(),
        duration_seconds: stop.duration_seconds,
        sample_count: stop.sample_count,
    })
}

// ---------------------------------------------------------------------------
// Local transcription (STT chain task 6): whisper backend for composer
// dictation. Models live under ~/chibi-bot/data/models/ (voice_transcribe.rs);
// `voice_transcribe` blocks a worker thread, never the webview.
// ---------------------------------------------------------------------------

/// `voice_transcribe` answer: the dictation text, the language whisper used
/// (detected under `auto`), the transcription wall time and the audio length.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeWire {
    pub text: String,
    pub language_detected: Option<String>,
    pub duration_ms: u64,
    pub audio_seconds: f64,
    pub model: String,
}

/// One row of `voice_model_status`: where a model would live and whether a
/// usable copy is on disk.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatusWire {
    pub id: String,
    pub path: String,
    pub present: bool,
    pub size: u64,
    pub expected_bytes: u64,
}

/// `voice_download_model` answer: the download was accepted and runs in the
/// background; progress arrives as `voice://stt-model-download` events.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadStartWire {
    pub model: String,
    pub expected_bytes: u64,
}

/// Most recent capture WAV under the app data dir, or `None` when no capture
/// session ever produced one (the `voice_transcribe` default target).
fn latest_capture(data_dir: &Path) -> Option<PathBuf> {
    let dir = data_dir.join("voice-captures");
    std::fs::read_dir(&dir)
        .ok()?
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            entry
                .path()
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("wav"))
        })
        .filter_map(|entry| {
            let modified = entry.metadata().ok()?.modified().ok()?;
            Some((modified, entry.path()))
        })
        .max_by(|(a, _), (b, _)| a.cmp(b))
        .map(|(_, path)| path)
}

/// The synchronous core of `voice_transcribe`: settings → model spec →
/// (downloaded) model file → decode → whisper. Everything blocking lives
/// here so the command can run it on a worker thread.
fn run_transcription(
    data_dir: &Path,
    cache: &voice_transcribe::ModelCache,
    path: Option<&str>,
) -> Result<TranscribeWire, CmdError> {
    let settings = app_settings::load(data_dir);
    let spec = voice_transcribe::parse_model(&settings.stt_model).unwrap_or_else(|| {
        voice_transcribe::parse_model(voice_transcribe::DEFAULT_MODEL)
            .expect("default model is in the table")
    });
    let dir = voice_transcribe::resolve_models_dir();
    let model_file = voice_transcribe::ensure_model(&dir, spec)?;
    let wav = match path {
        Some(path) => PathBuf::from(path),
        None => latest_capture(data_dir).ok_or_else(|| {
            CmdError::new("capture_not_found", "no microphone capture produced a file")
        })?,
    };
    let decoded = voice_transcribe::decode_capture(&wav)?;
    let context = cache.context_for(spec, &model_file)?;
    let pinned = voice_transcribe::whisper_language(&settings.stt_language);
    let result =
        voice_transcribe::transcribe_samples(&context, &decoded.samples, pinned.as_deref())?;
    Ok(TranscribeWire {
        text: result.text,
        language_detected: result.language_detected,
        duration_ms: result.duration_ms,
        audio_seconds: decoded.duration_seconds,
        model: spec.id.to_owned(),
    })
}

/// Transcribe a capture WAV (explicit `path`, or the most recent one a
/// capture session produced) with the configured `stt_model`/`stt_language`
/// settings. Missing model → `model_missing` (offer the download);
/// everything else is a typed error, never a panic.
#[tauri::command]
pub async fn voice_transcribe(
    state: State<'_, AppState>,
    path: Option<String>,
) -> Result<TranscribeWire, CmdError> {
    let data_dir = state.data_dir.clone();
    let cache = std::sync::Arc::clone(&state.whisper);
    tauri::async_runtime::spawn_blocking(move || {
        run_transcription(&data_dir, &cache, path.as_deref())
    })
    .await
    .map_err(|err| CmdError::new(codes::FAILED, format!("transcription task failed: {err}")))?
}

/// Which models exist on disk and where (`voice_model_status`): the UI's
/// download affordance reads this before offering `voice_download_model`.
#[tauri::command]
pub fn voice_model_status() -> Vec<ModelStatusWire> {
    let dir = voice_transcribe::resolve_models_dir();
    voice_transcribe::MODELS
        .iter()
        .map(|spec| {
            let path = voice_transcribe::model_path(&dir, spec);
            let size = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
            ModelStatusWire {
                id: spec.id.to_owned(),
                path: path.display().to_string(),
                present: size >= spec.min_bytes,
                size,
                expected_bytes: spec.bytes,
            }
        })
        .collect()
}

/// Start downloading a model (`model` param, else the `stt_model` setting,
/// else the default) in a background thread. Progress streams as
/// `voice://stt-model-download` events (`progress` → `done`/`error`); one
/// download at a time (`download_active` otherwise). The resumed download
/// continues an interrupted attempt from its `.part` file.
#[tauri::command]
pub fn voice_download_model(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    model: Option<String>,
) -> Result<DownloadStartWire, CmdError> {
    let settings_model = app_settings::load(&state.data_dir).stt_model;
    let requested = model
        .as_deref()
        .map(str::to_owned)
        .unwrap_or(settings_model);
    let spec = voice_transcribe::parse_model(&requested).ok_or_else(|| {
        CmdError::new(
            codes::INVALID_VALUE,
            format!("unknown stt model: {requested}"),
        )
    })?;
    // The guard lives inside the spawned thread: the slot frees on
    // completion, failure or panic alike.
    let guard = state.whisper.claim_download()?;
    let dir = voice_transcribe::resolve_models_dir();
    let app = std::sync::Arc::new(app);
    let model_id = spec.id.to_owned();
    let expected_bytes = spec.bytes;
    std::thread::Builder::new()
        .name("stt-model-download".to_owned())
        .spawn(move || {
            let _guard = guard;
            let app = app;
            let emit = |event: voice_transcribe::DownloadEvent| {
                use tauri::Emitter;
                let _ = app.emit("voice://stt-model-download", event);
            };
            let mut throttle = Instant::now() - std::time::Duration::from_secs(1);
            let result = voice_transcribe::download_model(spec, &dir, &mut |downloaded, total| {
                // Throttle the webview to ~4 events/s; the final `done`
                // event below is always emitted.
                if total.is_some_and(|total| downloaded >= total)
                    || Instant::now().duration_since(throttle)
                        >= std::time::Duration::from_millis(250)
                {
                    throttle = Instant::now();
                    emit(voice_transcribe::DownloadEvent {
                        model: model_id.clone(),
                        downloaded_bytes: downloaded,
                        total_bytes: total,
                        state: "progress".to_owned(),
                        error: None,
                    });
                }
            });
            match result {
                Ok(size) => emit(voice_transcribe::DownloadEvent {
                    model: model_id,
                    downloaded_bytes: size,
                    total_bytes: Some(size),
                    state: "done".to_owned(),
                    error: None,
                }),
                Err(err) => emit(voice_transcribe::DownloadEvent {
                    model: model_id,
                    downloaded_bytes: 0,
                    total_bytes: None,
                    state: "error".to_owned(),
                    error: Some(err.to_string()),
                }),
            }
        })
        .map_err(|err| CmdError::new(codes::FAILED, format!("download thread failed: {err}")))?;
    Ok(DownloadStartWire {
        model: spec.id.to_owned(),
        expected_bytes,
    })
}

// ---------------------------------------------------------------------------
// Upload staging (composer media uploads; the desktop owns the copy, the
// backend owns validation)
// ---------------------------------------------------------------------------

/// Storage owner id the backend uses for every IDE/desktop session:
/// `chibi/constants.py` defines `IDE_STORAGE_ID = -(10**16)` and registers
/// uploads under its string form, so the desktop must copy into the same
/// `uploads/<storage_id>/<thread_id>/` directory the validator prefix-asserts.
pub(crate) const IDE_STORAGE_ID: &str = "-10000000000000000";

/// The thread-scoped uploads directory one frontend thread uuid copies into:
/// `<backend data root>/uploads/<IDE_STORAGE_ID>/<wire thread id>/`. The
/// backend's `validate_upload` canonicalizes registered paths against exactly
/// this root (the wire `thread_id` is the same i64 hash the request frame
/// carries).
pub(crate) fn uploads_dir(root: &Path, thread_id: &str) -> PathBuf {
    root.join("uploads")
        .join(IDE_STORAGE_ID)
        .join(wire_thread_id(thread_id).to_string())
}

/// The `stage_upload` / `save_describe_copy` answer: where the staged file
/// sits and how many bytes it holds (the composer reads `size` for the kind
/// caps and the request metadata).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedUpload {
    pub path: String,
    pub size: u64,
}

/// Sanitize one filename stem for the staged copy's unique name: strip path
/// separators and control characters (the backend's `sanitize_filename`
/// treats the original name as untrusted display metadata; here it only feeds
/// a filesystem entry the backend renames to a uuid anyway).
fn sanitized_stem(filename: &str) -> String {
    let stem = Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("upload");
    let cleaned: String = stem
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ' '))
        .take(64)
        .collect();
    let trimmed = cleaned.trim().replace(' ', "-");
    if trimmed.is_empty() {
        "upload".to_owned()
    } else {
        trimmed
    }
}

/// Lowercase, path-safe extension of a filename (`""` when none), mirroring
/// the backend's `_safe_suffix` shape so the staged name survives validation.
fn sanitized_extension(filename: &str) -> String {
    Path::new(filename)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| {
            let cleaned: String = s
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(15)
                .collect::<String>()
                .to_lowercase();
            if cleaned.is_empty() {
                String::new()
            } else {
                format!(".{cleaned}")
            }
        })
        .unwrap_or_default()
}

/// Unique destination name for one staged file: the sanitized stem plus a
/// uuid suffix disambiguates two same-named picks in one thread directory
/// (the backend renames each registered file to its own uuid at validation,
/// so the name only has to stay unique until then).
fn staged_filename(filename: &str) -> String {
    format!(
        "{}-{}{}",
        sanitized_stem(filename),
        &uuid::Uuid::new_v4().simple().to_string()[..8],
        sanitized_extension(filename)
    )
}

/// Copy one picked file into the thread's uploads directory (lazy
/// `mkdir -p`): `invoke("stage_upload", { sourcePath, threadId })` answers the
/// staged absolute path and the byte size the composer needs for the kind
/// caps and the request metadata. The copy streams in chunks and reports its
/// progress as `upload://progress` events (`{ sourcePath, copied, total }`),
/// so the copying chip shows the mockup's determinate percent instead of a
/// lying indeterminate bar. The source is the user's own file (native picker
/// output), the destination lives inside the backend uploads root the backend
/// validator prefix-asserts.
#[tauri::command(rename_all = "camelCase")]
pub async fn stage_upload(
    app: tauri::AppHandle,
    source_path: String,
    thread_id: String,
) -> Result<StagedUpload, CmdError> {
    use tauri::Emitter;
    let root = backend_attachment_root()?;
    let source = Path::new(&source_path).to_path_buf();
    stage_upload_file_with(&root, &thread_id, &source, move |copied, total| {
        // Progress events ride the same global event bus the bridge sink
        // uses (`transport.on` in the webview); a failed emit is cosmetic
        // (the chip falls back to its indeterminate state), never fatal.
        if let Err(e) = app.emit(
            EVENT_UPLOAD_PROGRESS,
            serde_json::json!({
                "sourcePath": source_path,
                "copied": copied,
                "total": total,
            }),
        ) {
            chibi_client::diag::append_client_event(format!(
                "emit {EVENT_UPLOAD_PROGRESS} failed: {e}"
            ));
        }
    })
    .await
}

/// `upload://progress` event name: the staging copy's determinate percent
/// (`{ sourcePath, copied, total }`), consumed by the composer's copying
/// chips.
pub const EVENT_UPLOAD_PROGRESS: &str = "upload://progress";

/// [`stage_upload_file_with`] with no progress sink: the shape the unit tests
/// drive (progress is covered by its own test, not by every fixture).
#[cfg(test)]
pub(crate) async fn stage_upload_file(
    root: &Path,
    thread_id: &str,
    source: &Path,
) -> Result<StagedUpload, CmdError> {
    stage_upload_file_with(root, thread_id, source, |_, _| {}).await
}

/// [`stage_upload_file`] with a progress sink: `on_progress(copied, total)`
/// fires whenever the copied integer percent changes, which for the composer
/// means at most a hundred events per upload. A zero-byte source emits no
/// event: the loop breaks before the first percent step.
pub(crate) async fn stage_upload_file_with(
    root: &Path,
    thread_id: &str,
    source: &Path,
    on_progress: impl Fn(u64, u64) + Send + 'static,
) -> Result<StagedUpload, CmdError> {
    if thread_id.trim().is_empty() {
        return Err(CmdError::new(
            codes::INVALID_THREAD_ID,
            "threadId must not be empty",
        ));
    }
    let filename = source
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| CmdError::new(codes::INVALID_VALUE, "source has no usable filename"))?
        .to_owned();
    let destination = uploads_dir(root, thread_id).join(staged_filename(&filename));
    let source = source.to_path_buf();
    // Filesystem work stays off the async executor (the shell runs tokio).
    let staged = tokio::task::spawn_blocking(move || -> std::io::Result<(PathBuf, u64)> {
        use std::io::{Read, Write};
        std::fs::create_dir_all(destination.parent().expect("uploads dir has a parent"))?;
        let total = std::fs::metadata(&source)?.len();
        let mut reader = std::fs::File::open(&source)?;
        let mut writer = std::fs::File::create(&destination)?;
        let mut buffer = vec![0u8; 256 * 1024];
        let mut copied: u64 = 0;
        let mut last_percent: Option<u64> = None;
        loop {
            let read = reader.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            writer.write_all(&buffer[..read])?;
            copied += read as u64;
            // A zero-byte source emits no event (the loop breaks before the
            // first percent step, so the chip stays indeterminate until it
            // goes ready); a large one emits at most once per percent step.
            let percent = copied.saturating_mul(100).checked_div(total).unwrap_or(100);
            if Some(percent) != last_percent {
                last_percent = Some(percent);
                on_progress(copied.min(total), total);
            }
        }
        writer.flush()?;
        let size = destination.metadata()?.len();
        Ok((destination, size))
    })
    .await
    .map_err(|e| CmdError::new(codes::FAILED, format!("staging task failed: {e}")))?
    .map_err(|e| CmdError::new(codes::IO, format!("staging failed: {e}")))?;
    Ok(StagedUpload {
        path: staged.0.display().to_string(),
        size: staged.1,
    })
}

/// Write the downscaled describe-copy the webview rendered for an oversized
/// image into the same uploads directory: `invoke("save_describe_copy",
/// { threadId, dataBase64, filename })` answers the copy's path and size.
/// The bytes arrive base64-encoded (the webview cannot write files itself);
/// the copy keeps the original's filename as metadata (its own extension is
/// always `.jpeg`, the vision-eligible format the composer renders to).
#[tauri::command(rename_all = "camelCase")]
pub async fn save_describe_copy(
    thread_id: String,
    data_base64: String,
    filename: String,
) -> Result<StagedUpload, CmdError> {
    let root = backend_attachment_root()?;
    write_describe_copy_file(&root, &thread_id, &data_base64, &filename).await
}

/// The write behind `save_describe_copy`, separated for tests (the root is
/// injectable).
pub(crate) async fn write_describe_copy_file(
    root: &Path,
    thread_id: &str,
    data_base64: &str,
    filename: &str,
) -> Result<StagedUpload, CmdError> {
    if thread_id.trim().is_empty() {
        return Err(CmdError::new(
            codes::INVALID_THREAD_ID,
            "threadId must not be empty",
        ));
    }
    use base64::Engine as _;
    let data = base64::engine::general_purpose::STANDARD
        .decode(data_base64.trim())
        .map_err(|e| {
            CmdError::new(
                codes::INVALID_VALUE,
                format!("describe copy is not base64: {e}"),
            )
        })?;
    if data.is_empty() {
        return Err(CmdError::new(
            codes::INVALID_VALUE,
            "describe copy is empty",
        ));
    }
    let mut name = sanitized_stem(filename);
    name.truncate(64);
    let destination = uploads_dir(root, thread_id).join(format!(
        "{name}-{}.jpeg",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    // Filesystem work stays off the async executor (the shell runs tokio).
    let written = tokio::task::spawn_blocking(move || -> std::io::Result<(PathBuf, u64)> {
        std::fs::create_dir_all(destination.parent().expect("uploads dir has a parent"))?;
        std::fs::write(&destination, &data)?;
        Ok((destination.clone(), data.len() as u64))
    })
    .await
    .map_err(|e| CmdError::new(codes::FAILED, format!("describe-copy task failed: {e}")))?
    .map_err(|e| CmdError::new(codes::IO, format!("describe copy failed: {e}")))?;
    Ok(StagedUpload {
        path: written.0.display().to_string(),
        size: written.1,
    })
}

/// Delete one staged upload the composer no longer needs (chip removed, cap
/// rejection or a superseded draft): `invoke("discard_upload", { path })`.
/// The path is validated against the uploads root first, so the composer only
/// ever discards files it staged itself, never arbitrary storage paths.
#[tauri::command(rename_all = "camelCase")]
pub async fn discard_upload(path: String) -> Result<(), CmdError> {
    let root = backend_attachment_root()?;
    discard_upload_file(&root, Path::new(&path))
}

/// The delete behind `discard_upload`, separated for tests (the root is
/// injectable). The path must be a real file inside this root's uploads
/// storage: the composer only ever discards files it staged itself, never
/// arbitrary storage paths. A missing file is a no-op: discarding is
/// cleanup, and a concurrent discard must not surface as an error.
pub(crate) fn discard_upload_file(root: &Path, path: &Path) -> Result<(), CmdError> {
    // A missing file is a no-op: discarding is cleanup, and a concurrent
    // discard (or an already-consumed upload) must not surface as an error.
    // An arbitrary never-existed path resolves the same way: there is
    // nothing to delete either way.
    if !path.exists() {
        return Ok(());
    }
    let canonical_root = root.canonicalize().map_err(|e| {
        CmdError::new(
            codes::IO,
            format!("attachment storage root is not available: {e}"),
        )
    })?;
    let canonical = path
        .canonicalize()
        .map_err(|e| CmdError::new(codes::NOT_FOUND, format!("staged upload vanished: {e}")))?;
    if !canonical.starts_with(&canonical_root) {
        return Err(CmdError::new(
            codes::INVALID_VALUE,
            "discard path is outside the backend attachment storage",
        ));
    }
    if !canonical.starts_with(canonical_root.join("uploads").as_path()) {
        return Err(CmdError::new(
            codes::INVALID_VALUE,
            "discard path is outside the uploads storage",
        ));
    }
    match std::fs::remove_file(&canonical) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(CmdError::new(codes::IO, format!("discard failed: {e}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    use crate::bridge::{BridgeConfig, BridgeMode, RecordingSink};
    use crate::thread_store::{ROLE_USER, StoredMessage};

    /// App state over a mock bridge and a throwaway data root: the command
    /// logic under test touches no backend process.
    async fn test_state(tag: &str) -> (Arc<AppState>, PathBuf) {
        let root =
            std::env::temp_dir().join(format!("chibi-desktop-cmd-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let sink: Arc<dyn crate::bridge::EventSink> = Arc::new(RecordingSink::new());
        let bridge = Bridge::launch(
            BridgeConfig::new(BridgeMode::Mock, root.clone()),
            Arc::clone(&sink),
        );
        let installs = InstallManager::new(sink);
        let settings_file = root.join("settings");
        (
            Arc::new(AppState::new(bridge, root.clone(), settings_file, installs)),
            root,
        )
    }

    fn sample_thread() -> StoredThread {
        StoredThread {
            id: "11111111-2222-4333-8444-555555555555".to_owned(),
            title: "Command surface".to_owned(),
            created_at: 10,
            updated_at: 20,
            messages: vec![StoredMessage {
                id: "m1".to_owned(),
                role: ROLE_USER.to_owned(),
                content: "hi".to_owned(),
                created_at: 11,
                ..StoredMessage::default()
            }],
            ..StoredThread::default()
        }
    }

    #[tokio::test]
    async fn thread_commands_round_trip_through_the_state() {
        let (state, root) = test_state("threads").await;
        assert!(state.thread_list().unwrap().is_empty());

        let meta = state.thread_save(&sample_thread()).unwrap();
        assert_eq!(meta.title, "Command surface");
        assert_eq!(meta.message_count, 1);

        let listed = state.thread_list().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, sample_thread().id);

        let loaded = state.thread_load(&sample_thread().id).unwrap();
        assert_eq!(loaded.messages[0].role, ROLE_USER);

        assert!(state.thread_delete(&sample_thread().id).unwrap());
        assert!(!state.thread_delete(&sample_thread().id).unwrap());
        assert!(state.thread_list().unwrap().is_empty());

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn thread_search_answers_local_content_hits_through_the_state() {
        let (state, root) = test_state("thread-search").await;
        let mut thread = sample_thread();
        thread.messages[0].content = "look at the redis cache invalidation".to_owned();
        state.thread_save(&thread).unwrap();

        let hits = state.thread_search("cache").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].meta.id, thread.id);
        assert_eq!(hits[0].match_count, 1);
        assert!(hits[0].snippet.is_some(), "a body hit carries a snippet");
        assert_eq!(
            state.thread_search("Command surface").unwrap()[0].match_count,
            0,
            "a title-only hit reports no body match"
        );
        assert!(state.thread_search("   ").unwrap().is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn group_commands_round_trip_and_regroup_threads_through_the_state() {
        let (state, root) = test_state("groups").await;
        assert!(state.group_list().unwrap().is_empty());

        let mut thread = sample_thread();
        thread.group = Some("Work".to_owned());
        state.thread_save(&thread).unwrap();

        assert_eq!(state.group_create("Work").unwrap(), ["Work"]);
        assert_eq!(
            state.group_create("  ").unwrap_err().code,
            codes::INVALID_VALUE,
            "a blank group name is refused"
        );

        let renamed = state.group_rename("work", "Personal").unwrap();
        assert_eq!(renamed, ["Personal"]);
        assert_eq!(
            state.thread_load(&thread.id).unwrap().group.as_deref(),
            Some("Personal"),
            "the thread follows the rename"
        );
        assert_eq!(
            state.thread_list().unwrap()[0].group.as_deref(),
            Some("Personal")
        );

        let after_delete = state.group_delete("Personal").unwrap();
        assert!(after_delete.is_empty());
        assert!(state.thread_list().unwrap()[0].group.is_none());
        assert_eq!(
            state.thread_list().unwrap().len(),
            1,
            "deleting a group never deletes a chat"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn collection_commands_round_trip_through_the_state() {
        use crate::collection_store::{CollectionEntry, PROVENANCE_USER};

        let (state, root) = test_state("collections").await;
        assert!(state.collection_list().unwrap().is_empty());

        let collection = StoredCollection {
            id: "22222222-3333-4444-8555-666666666666".to_owned(),
            title: "Reads".to_owned(),
            created_at: 1,
            updated_at: 2,
            messages: vec![CollectionEntry {
                id: "e1".to_owned(),
                forwarded_at: 3,
                source_thread_id: "src".to_owned(),
                source_thread_title: "Source".to_owned(),
                provenance: PROVENANCE_USER.to_owned(),
                message: StoredMessage {
                    id: "m1".to_owned(),
                    role: ROLE_USER.to_owned(),
                    content: "forwarded".to_owned(),
                    created_at: 4,
                    ..StoredMessage::default()
                },
            }],
            ..StoredCollection::default()
        };
        let meta = state.collection_save(&collection).unwrap();
        assert_eq!(meta.title, "Reads");
        assert_eq!(meta.entry_count, 1);

        let listed = state.collection_list().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, collection.id);
        assert!(
            state.thread_list().unwrap().is_empty(),
            "a collection never surfaces as a thread"
        );

        let loaded = state.collection_load(&collection.id).unwrap();
        assert_eq!(loaded.messages[0].message.content, "forwarded");
        assert_eq!(loaded.messages[0].provenance, PROVENANCE_USER);

        assert!(state.collection_delete(&collection.id).unwrap());
        assert!(!state.collection_delete(&collection.id).unwrap());
        assert_eq!(
            state.collection_load(&collection.id).unwrap_err().code,
            codes::NOT_FOUND
        );
        assert_eq!(
            state.collection_load("../escape").unwrap_err().code,
            codes::INVALID_THREAD_ID
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn thread_errors_carry_machine_readable_codes() {
        let (state, root) = test_state("thread-errors").await;
        let missing = state
            .thread_load("00000000-0000-4000-8000-000000000000")
            .unwrap_err();
        assert_eq!(missing.code, codes::NOT_FOUND);
        let invalid = state.thread_load("../escape").unwrap_err();
        assert_eq!(invalid.code, codes::INVALID_THREAD_ID);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn app_settings_round_trip_through_the_state() {
        let (state, root) = test_state("app-settings").await;
        assert_eq!(state.app_settings(), AppSettings::default());
        let stored = state
            .save_app_settings(&AppSettings {
                theme: "dracula".to_owned(),
                font_size: 18,
                backend_bin: None,
                ..AppSettings::default()
            })
            .unwrap();
        assert_eq!(stored.theme, "dracula");
        assert_eq!(state.app_settings().theme, "dracula");
        assert!(
            root.join("app-settings.json").exists(),
            "the app store lives in the desktop data root"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn backend_info_reports_the_resolution_inputs() {
        let (state, root) = test_state("backend-info").await;
        let info = state.backend_info();
        assert!(info.mock, "the test state runs the mock bridge");
        assert!(info.protocol_version.is_none() || info.protocol_version == Some(1));
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// The snapshot builder is the settings screen's read model: every file key
    /// shows up with its state, unknown keys are flagged, absent registry keys
    /// are listed.
    #[test]
    fn settings_snapshot_reports_states_unknowns_and_missing_keys() {
        let doc = SettingsDoc::parse(
            "# comment\nFILESYSTEM_ACCESS=true\n# REDIS=redis://localhost\nCUSTOM_FUTURE_KEY=1\n",
        );
        let meta = FileMeta {
            mtime: std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_millis(1234),
            len: 5,
        };
        let snapshot = build_snapshot(Path::new("/tmp/settings"), true, meta, &doc, Vec::new());

        let values: std::collections::HashMap<&str, &KeyValueWire> = snapshot
            .values
            .iter()
            .map(|(k, v)| (k.as_str(), v))
            .collect();
        assert_eq!(values["FILESYSTEM_ACCESS"].state, "active");
        assert_eq!(values["FILESYSTEM_ACCESS"].value.as_deref(), Some("true"));
        assert_eq!(values["REDIS"].state, "commented");
        assert!(!values["CUSTOM_FUTURE_KEY"].known);
        assert_eq!(snapshot.unknown_keys, ["CUSTOM_FUTURE_KEY"]);
        assert!(snapshot.missing_keys.iter().any(|k| k == "JINA_API_KEY"));
        assert_eq!(snapshot.meta.map(|m| m.mtime_ms), Some(1234));
        assert!(snapshot.existed);
    }

    #[test]
    fn codes_are_stable_strings() {
        assert_eq!(codes::CHANGED_ON_DISK, "changed_on_disk");
        let err = CmdError::from(SettingsError::ChangedOnDisk);
        assert_eq!(err.code, codes::CHANGED_ON_DISK);
        let err = CmdError::from("bridge actor stopped".to_owned());
        assert_eq!(err.code, codes::FAILED);
    }

    #[test]
    fn fork_prompt_carries_the_wire_source_id_and_optional_name() {
        let source = "11111111-2222-4333-8444-555555555555";
        let prompt = fork_prompt(source, None).unwrap();
        assert_eq!(
            prompt,
            format!(
                "/new_thread_with_current_context {}",
                crate::bridge::wire_thread_id(source)
            )
        );
        let named = fork_prompt(source, Some("Fork of demo")).unwrap();
        assert_eq!(
            named,
            format!(
                "/new_thread_with_current_context {} Fork of demo",
                crate::bridge::wire_thread_id(source)
            )
        );
    }

    #[test]
    fn fork_prompt_rejects_an_empty_source() {
        assert!(fork_prompt("", None).is_err());
        assert!(fork_prompt("   ", None).is_err());
    }

    #[test]
    fn rename_prompt_builds_the_hidden_command_line() {
        assert_eq!(
            rename_prompt("Sprint plan").unwrap(),
            "/rename_thread Sprint plan"
        );
        assert_eq!(
            rename_prompt("  trimmed  ").unwrap(),
            "/rename_thread trimmed"
        );
    }

    #[test]
    fn rename_prompt_rejects_empty_and_multiline_names() {
        assert!(rename_prompt("").is_err());
        assert!(rename_prompt("   ").is_err());
        assert!(rename_prompt("two\nlines").is_err());
    }

    #[tokio::test]
    async fn rename_thread_fails_cleanly_without_a_connection() {
        let (state, root) = test_state("rename").await;
        // The mock bridge is up from launch, so shut it down first: the
        // rename then lands on the not_connected classification like every
        // command.
        state.bridge.shutdown_backend().await.unwrap();
        let err = state
            .rename_thread("11111111-2222-4333-8444-555555555555", "Sprint plan")
            .await
            .unwrap_err();
        assert_eq!(err.code, codes::NOT_CONNECTED);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn fork_thread_fails_cleanly_without_a_connection() {
        let (state, root) = test_state("fork").await;
        // The mock bridge is up from launch, so shut it down first: the fork
        // then lands on the not_connected classification like every command.
        state.bridge.shutdown_backend().await.unwrap();
        let err = state
            .fork_thread("11111111-2222-4333-8444-555555555555", "new", None)
            .await
            .unwrap_err();
        assert_eq!(err.code, codes::NOT_CONNECTED);
        std::fs::remove_dir_all(&root).unwrap();
    }

    // -----------------------------------------------------------------------
    // Media attachments (get_attachments / download / asset URI)
    // -----------------------------------------------------------------------

    /// `get_attachments` in mock mode answers an empty history (the mock
    /// session records no attachments) instead of failing, so the UI gate
    /// behaves identically in `--mock` development mode.
    #[tokio::test]
    async fn get_attachments_answers_an_empty_history_in_mock_mode() {
        let (state, root) = test_state("attachments-mock").await;
        let history = state
            .bridge
            .get_attachments("11111111-2222-4333-8444-555555555555")
            .await
            .expect("mock history");
        assert!(history.is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Storage validation precondition: the canonical form of the storage
    /// root contains a stored file's canonical form, and a file outside the
    /// storage never prefix-matches. This pins the contract
    /// `validate_attachment_path` enforces (the helper itself reads the
    /// hardcoded `~/chibi-bot` base, which a test cannot redirect).
    #[test]
    fn attachment_path_prefix_contract_holds_for_canonical_paths() {
        let real_root =
            std::env::temp_dir().join(format!("chibi-att-root-{}", uuid::Uuid::new_v4()));
        let media = real_root.join("media").join("1").join("42");
        std::fs::create_dir_all(&media).unwrap();
        let file = media.join("uuid.png");
        std::fs::write(&file, b"png").unwrap();

        let outside = std::env::temp_dir().join(format!("chibi-att-out-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, b"secret").unwrap();

        let canonical_root = real_root.canonicalize().unwrap();
        let canonical_file = file.canonicalize().unwrap();
        assert!(canonical_file.starts_with(&canonical_root));
        assert!(
            !secret.canonicalize().unwrap().starts_with(&canonical_root),
            "the outside file must not prefix-match (test precondition)"
        );

        std::fs::remove_dir_all(&real_root).unwrap();
        std::fs::remove_dir_all(&outside).unwrap();
    }

    /// The copy behind `download_attachment`: creates the destination's
    /// parents, copies the bytes, and answers the saved path.
    #[tokio::test]
    async fn copy_attachment_copies_bytes_and_creates_parents() {
        let root = std::env::temp_dir().join(format!("chibi-att-copy-{}", uuid::Uuid::new_v4()));
        let source = root.join("media").join("1").join("42").join("uuid.png");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, b"png-bytes").unwrap();

        let destination = root.join("downloads").join("cover.png");
        let saved = copy_attachment(&source, &destination)
            .await
            .expect("copy succeeds");
        assert_eq!(saved.saved_path, destination.display().to_string());
        assert_eq!(std::fs::read(&destination).unwrap(), b"png-bytes");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A non-regular-file source (missing path) fails the download with the
    /// typed `invalid_value` error instead of a raw io error.
    #[tokio::test]
    async fn copy_attachment_rejects_a_missing_source() {
        let root = std::env::temp_dir().join(format!("chibi-att-miss-{}", uuid::Uuid::new_v4()));
        let err = copy_attachment(&root.join("gone.png"), &root.join("out.png"))
            .await
            .unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);
        std::fs::remove_dir_all(&root).ok();
    }

    /// The byte sniffing behind `resolve_attachment_filename`: the extension
    /// comes from the file bytes (not from a mime hint), and unknown bytes
    /// answer `None`.
    #[test]
    fn extension_for_bytes_detects_common_media_types() {
        let jpeg = [
            0xff_u8, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46,
        ];
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let webp = b"RIFF\x24\x00\x00\x00WEBPVP8 ";
        let mp4 = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom";
        let gif = b"GIF89a\x01\x00\x01\x00";
        let pdf = b"%PDF-1.7\n";
        let mp3 = b"ID3\x04\x00\x00\x00\x00\x00\x00";

        assert_eq!(extension_for_bytes(&jpeg), Some("jpg".to_owned()));
        assert_eq!(extension_for_bytes(png), Some("png".to_owned()));
        assert_eq!(extension_for_bytes(webp), Some("webp".to_owned()));
        assert_eq!(extension_for_bytes(mp4), Some("mp4".to_owned()));
        assert_eq!(extension_for_bytes(gif), Some("gif".to_owned()));
        assert_eq!(extension_for_bytes(pdf), Some("pdf".to_owned()));
        assert_eq!(extension_for_bytes(mp3), Some("mp3".to_owned()));
        assert_eq!(extension_for_bytes(b"plain text, no signature"), None);
        assert_eq!(extension_for_bytes(b""), None);
    }

    /// `has_extension` follows `Path::extension`: a dotted name has one, a
    /// bare hash (and a hidden dotfile) does not.
    #[test]
    fn has_extension_matches_path_extension() {
        assert!(has_extension("photo.png"));
        assert!(has_extension("archive.tar.gz"));
        assert!(!has_extension("c5a4a49145b54c9a94942b103345ffa3"));
        assert!(!has_extension(".bashrc"));
        assert!(!has_extension(""));
    }

    /// Name composition: a name with an existing extension is untouched, an
    /// empty base falls back to the source file name stem, and an unknown
    /// byte signature falls back to the source path's own extension.
    #[test]
    fn compose_attachment_filename_fills_only_the_missing_extension() {
        let source = Path::new("/storage/media/1/42/abc");
        assert_eq!(
            compose_attachment_filename("report.pdf", source, Some("png")),
            "report.pdf"
        );
        assert_eq!(
            compose_attachment_filename("c5a4a491", source, Some("jpg")),
            "c5a4a491.jpg"
        );
        assert_eq!(
            compose_attachment_filename("", Path::new("/storage/media/1/42/cover"), Some("png")),
            "cover.png"
        );
        assert_eq!(
            compose_attachment_filename("c5a4a491", Path::new("/storage/media/1/42/abc.png"), None),
            "c5a4a491.png"
        );
        assert_eq!(
            compose_attachment_filename("c5a4a491", source, None),
            "c5a4a491"
        );
        assert_eq!(compose_attachment_filename("", source, None), "");
    }

    /// The command's state logic: an allowlisted extension-less file gets the
    /// sniffed extension, a name with an extension is returned without
    /// touching the disk (even a nonexistent path), and an unapproved path is
    /// refused.
    #[tokio::test]
    async fn resolve_attachment_filename_uses_the_view_allowlist_and_sniffs_bytes() {
        let (state, root) = test_state("resolve-name").await;
        let stored = root.join("stored-hash");
        std::fs::write(&stored, [0xff_u8, 0xd8, 0xff, 0xe0, 0x00, 0x10]).unwrap();

        // Not approved yet: the path is refused as not approved for viewing.
        let err = state
            .resolve_attachment_filename(&stored, "c5a4a49145b54c9a94942b103345ffa3".to_owned())
            .await
            .unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);

        state.approve_view_file(&stored).unwrap();
        let resolved = state
            .resolve_attachment_filename(&stored, "c5a4a49145b54c9a94942b103345ffa3".to_owned())
            .await
            .expect("allowlisted file resolves");
        assert_eq!(resolved, "c5a4a49145b54c9a94942b103345ffa3.jpg");

        // An existing extension short-circuits before any disk access.
        let resolved = state
            .resolve_attachment_filename(
                Path::new("/nonexistent/never/read.png"),
                "already.png".to_owned(),
            )
            .await
            .expect("existing extension is returned as-is");
        assert_eq!(resolved, "already.png");

        // An empty base uses the source file name.
        let resolved = state
            .resolve_attachment_filename(&stored, String::new())
            .await
            .expect("empty base resolves");
        assert_eq!(resolved, "stored-hash.jpg");

        std::fs::remove_dir_all(&root).unwrap();
    }

    /// The asset URI is the webview's `convertFileSrc` shape: percent-encoded
    /// path behind `asset://localhost/` (and reserved characters survive a
    /// round trip through the encoding).
    #[test]
    fn asset_uri_matches_the_convert_file_src_shape() {
        // The webview's convertFileSrc percent-encodes the WHOLE path
        // (separators included) behind `asset://localhost/`.
        assert_eq!(
            asset_uri("/Users/dev/chibi-bot/data/media/1/42/u.png"),
            "asset://localhost/%2FUsers%2Fdev%2Fchibi-bot%2Fdata%2Fmedia%2F1%2F42%2Fu.png"
        );
        // Spaces and non-ASCII are escaped like encodeURIComponent.
        assert_eq!(
            asset_uri("/data/a b/世界.png"),
            "asset://localhost/%2Fdata%2Fa%20b%2F%E4%B8%96%E7%95%8C.png"
        );
        // Unreserved special characters pass through untouched.
        assert_eq!(
            asset_uri("/data/file-name_v2.0(1)!.png"),
            "asset://localhost/%2Fdata%2Ffile-name_v2.0(1)!.png"
        );
    }
    // -----------------------------------------------------------------------
    // Upload staging (stage_upload / save_describe_copy / discard_upload)
    // -----------------------------------------------------------------------

    /// `stage_upload` copies a picked file into the thread-scoped uploads
    /// directory (lazy `mkdir -p`), keeps a safe unique name and answers the
    /// staged path plus the byte size the kind caps and the request metadata
    /// need.
    #[tokio::test]
    async fn stage_upload_copies_into_the_thread_uploads_dir() {
        let root = std::env::temp_dir().join(format!("chibi-stage-{}", uuid::Uuid::new_v4()));
        let source = root.join("picks").join("screenshot.png");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, vec![0u8; 1024]).unwrap();

        let staged = stage_upload_file(&root, "11111111-2222-4333-8444-555555555555", &source)
            .await
            .expect("staged");
        assert_eq!(staged.size, 1024);
        let expected_dir = uploads_dir(&root, "11111111-2222-4333-8444-555555555555");
        let path = Path::new(&staged.path);
        assert_eq!(path.parent().unwrap(), expected_dir);
        assert_eq!(path.extension().and_then(|e| e.to_str()), Some("png"));
        assert_eq!(std::fs::read(path).unwrap().len(), 1024);

        // A second pick of the same filename never collides: unique names.
        let second = stage_upload_file(&root, "11111111-2222-4333-8444-555555555555", &source)
            .await
            .expect("staged again");
        assert_ne!(second.path, staged.path);

        std::fs::remove_dir_all(&root).unwrap();
    }

    /// The staging copy reports determinate progress: the callback fires with
    /// the running `(copied, total)` pair, the reported total equals the
    /// source size, the final report reaches 100% of the bytes, and the
    /// reports never regress.
    #[tokio::test]
    async fn stage_upload_reports_determinate_copy_progress() {
        use std::sync::Mutex;
        let root = std::env::temp_dir().join(format!("chibi-progress-{}", uuid::Uuid::new_v4()));
        let source = root.join("picks").join("movie.mov");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        let payload = vec![7u8; 3 * 256 * 1024 + 1000];
        std::fs::write(&source, &payload).unwrap();

        let reports: Arc<Mutex<Vec<(u64, u64)>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&reports);
        let staged = stage_upload_file_with(&root, "t-progress", &source, move |copied, total| {
            sink.lock().unwrap().push((copied, total));
        })
        .await
        .expect("staged");
        assert_eq!(staged.size as usize, payload.len());

        let reports = reports.lock().unwrap();
        assert!(
            !reports.is_empty(),
            "a multi-chunk copy reports progress at least once"
        );
        assert_eq!(
            reports.last().copied(),
            Some(&(payload.len() as u64, payload.len() as u64)).copied(),
            "the final report is the full copy"
        );
        let mut previous = 0u64;
        for (copied, total) in reports.iter() {
            assert_eq!(*total as usize, payload.len(), "total is the source size");
            assert!(*copied >= previous, "progress never regresses");
            assert!(*copied <= *total, "progress never overshoots");
            previous = *copied;
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// The staged directory mirrors the backend's layout:
    /// `uploads/<IDE_STORAGE_ID>/<wire thread id>/`, the exact prefix
    /// `validate_upload` asserts (storage id = the string form of
    /// `IDE_STORAGE_ID`, thread id = the wire hash the request frame carries).
    #[test]
    fn uploads_dir_mirrors_the_backend_layout() {
        let root = Path::new("/data");
        let dir = uploads_dir(root, "11111111-2222-4333-8444-555555555555");
        assert_eq!(
            dir,
            Path::new("/data/uploads/-10000000000000000")
                .join(wire_thread_id("11111111-2222-4333-8444-555555555555").to_string())
        );
        assert_eq!(IDE_STORAGE_ID, "-10000000000000000");
    }

    /// An empty thread id fails staging with the typed thread-id error before
    /// any filesystem work.
    #[tokio::test]
    async fn stage_upload_rejects_an_empty_thread_id() {
        let root = std::env::temp_dir().join(format!("chibi-stage-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let err = stage_upload_file(&root, "  ", &root.join("x.png"))
            .await
            .unwrap_err();
        assert_eq!(err.code, codes::INVALID_THREAD_ID);
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// `save_describe_copy` decodes the base64 payload and writes it as a
    /// `.jpeg` entry into the same uploads directory (the vision-eligible
    /// format the composer renders to).
    #[tokio::test]
    async fn save_describe_copy_writes_the_decoded_jpeg() {
        use base64::Engine as _;
        let root = std::env::temp_dir().join(format!("chibi-dcopy-{}", uuid::Uuid::new_v4()));
        let payload = base64::engine::general_purpose::STANDARD.encode(b"jpeg-bytes");
        let staged = write_describe_copy_file(
            &root,
            "11111111-2222-4333-8444-555555555555",
            &payload,
            "photo.png",
        )
        .await
        .expect("written");
        assert_eq!(staged.size, 10);
        let path = Path::new(&staged.path);
        assert!(path.starts_with(uploads_dir(&root, "11111111-2222-4333-8444-555555555555")));
        assert_eq!(path.extension().and_then(|e| e.to_str()), Some("jpeg"));
        assert_eq!(std::fs::read(path).unwrap(), b"jpeg-bytes");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A non-base64 payload fails with the typed `invalid_value` error, and an
    /// empty decoded payload is rejected too (a zero-byte describe copy would
    /// only trip the backend's vision check).
    #[tokio::test]
    async fn save_describe_copy_rejects_bad_payloads() {
        let root = std::env::temp_dir().join(format!("chibi-dcopy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let err = write_describe_copy_file(&root, "t1", "!!!not base64!!!", "photo.png")
            .await
            .unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);
        let empty = write_describe_copy_file(&root, "t1", "", "photo.png")
            .await
            .unwrap_err();
        assert_eq!(empty.code, codes::INVALID_VALUE);
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// `discard_upload` deletes a staged file inside the uploads storage and
    /// treats an already-gone file as success (concurrent discards are
    /// cleanup, not errors).
    #[tokio::test]
    async fn discard_upload_removes_a_staged_file_and_tolerates_a_repeat() {
        let root = std::env::temp_dir().join(format!("chibi-discard-{}", uuid::Uuid::new_v4()));
        let source = root.join("picks").join("clip.mov");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, b"mov").unwrap();
        let staged = stage_upload_file(&root, "thread-1", &source)
            .await
            .expect("staged");

        discard_upload_file(&root, Path::new(&staged.path)).expect("discarded");
        assert!(!Path::new(&staged.path).exists());
        // A second discard is a no-op, not an error.
        discard_upload_file(&root, Path::new(&staged.path)).expect("idempotent");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A discard outside the uploads storage (media, or outside the root
    /// entirely) fails with the typed `invalid_value` error: the composer
    /// never deletes files it did not stage itself.
    #[test]
    fn discard_upload_rejects_paths_outside_the_uploads_storage() {
        let root = std::env::temp_dir().join(format!("chibi-discard-{}", uuid::Uuid::new_v4()));
        let media = root.join("media").join("1").join("42");
        std::fs::create_dir_all(&media).unwrap();
        let media_file = media.join("agent.png");
        std::fs::write(&media_file, b"png").unwrap();
        let outside =
            std::env::temp_dir().join(format!("chibi-discard-out-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&outside).unwrap();
        let outside_file = outside.join("secret.txt");
        std::fs::write(&outside_file, b"secret").unwrap();

        assert_eq!(
            discard_upload_file(&root, &media_file).unwrap_err().code,
            codes::INVALID_VALUE
        );
        assert!(media_file.exists(), "the media file must survive");
        assert_eq!(
            discard_upload_file(&root, &outside_file).unwrap_err().code,
            codes::INVALID_VALUE
        );
        assert!(outside_file.exists(), "the outside file must survive");

        std::fs::remove_dir_all(&root).unwrap();
        std::fs::remove_dir_all(&outside).unwrap();
    }

    // -----------------------------------------------------------------------
    // View-file allowlist (splitview_file_access)
    // -----------------------------------------------------------------------

    fn temp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("chibi-view-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    /// An approved text file reads back with its content, full size and a
    /// present mtime; the allowlist gate passes the canonical path through.
    #[test]
    fn allowlisted_read_returns_the_text_content_size_and_mtime() {
        let root = temp_root("read");
        let file = root.join("notes.txt");
        std::fs::write(&file, "hello, file pane").unwrap();
        let mut allowlist = HashSet::new();
        let approved = allow_view_path(&mut allowlist, &file).unwrap();
        assert_eq!(approved, file.canonicalize().unwrap());

        let read = read_view_file(&allowlist, &file, None).expect("approved read succeeds");
        match read {
            ViewFileRead::Text {
                content,
                truncated,
                size,
                mtime,
            } => {
                assert_eq!(content, "hello, file pane");
                assert!(!truncated);
                assert_eq!(size, 16);
                assert!(mtime.is_some(), "mtime is reported in seconds");
            }
            ViewFileRead::Binary {} => panic!("text file must not sniff as binary"),
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A path that was never approved is refused with `invalid_value`, and the
    /// message names the path as not approved for viewing.
    #[test]
    fn non_allowlisted_read_is_rejected() {
        let root = temp_root("denied");
        let file = root.join("secret.txt");
        std::fs::write(&file, "do not show").unwrap();
        let allowlist = HashSet::new();

        let err = read_view_file(&allowlist, &file, None).unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);
        assert!(
            err.message.contains("not approved for viewing"),
            "message names the gate: {}",
            err.message
        );
        assert!(err.message.contains("secret.txt"), "message names the path");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Symlink-swap protection: approve a real file, then replace it with a
    /// symlink to another (unapproved) file. The read-time canonicalization
    /// resolves the link to its target, which is not allowlisted, so the read
    /// is refused and the target's bytes never leave.
    #[cfg(unix)]
    #[test]
    fn symlink_swap_after_approval_is_rejected() {
        let root = temp_root("swap");
        let approved = root.join("approved.txt");
        std::fs::write(&approved, "public").unwrap();
        let target = root.join("other.txt");
        std::fs::write(&target, "private").unwrap();

        let mut allowlist = HashSet::new();
        let canonical = allow_view_path(&mut allowlist, &approved).unwrap();

        std::fs::remove_file(&canonical).unwrap();
        std::os::unix::fs::symlink(&target, &canonical).unwrap();

        let err = read_view_file(&allowlist, &canonical, None).unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);
        // The literal original path resolves the same way: symlink target is
        // not approved.
        let err = read_view_file(&allowlist, &approved, None).unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);
        assert!(!allowlist.contains(&target.canonicalize().unwrap()));
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A NUL byte inside the first 8 KB marks the file binary; no content is
    /// returned.
    #[test]
    fn binary_sniff_returns_the_binary_placeholder() {
        let root = temp_root("binary");
        let file = root.join("picture.bin");
        let mut bytes = vec![0x89u8, b'P', b'N', b'G'];
        bytes.extend_from_slice(&[0u8; 4]);
        bytes.extend_from_slice(b"tail");
        std::fs::write(&file, &bytes).unwrap();

        let mut allowlist = HashSet::new();
        allow_view_path(&mut allowlist, &file).unwrap();
        assert_eq!(
            read_view_file(&allowlist, &file, None).unwrap(),
            ViewFileRead::Binary {}
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A text file is returned up to the requested cap with `truncated: true`
    /// and the full file size; a file at or under the cap is not truncated.
    #[test]
    fn cap_truncates_the_head_and_flags_it() {
        let root = temp_root("cap");
        let file = root.join("log.txt");
        std::fs::write(&file, "0123456789abcdef").unwrap();

        let mut allowlist = HashSet::new();
        allow_view_path(&mut allowlist, &file).unwrap();

        let read = read_view_file(&allowlist, &file, Some(5)).unwrap();
        match read {
            ViewFileRead::Text {
                content,
                truncated,
                size,
                ..
            } => {
                assert_eq!(content, "01234");
                assert!(truncated, "a longer file is flagged truncated");
                assert_eq!(size, 16, "size is the full file size");
            }
            ViewFileRead::Binary {} => panic!("text must stay text"),
        }

        let whole = read_view_file(&allowlist, &file, None).unwrap();
        match whole {
            ViewFileRead::Text {
                content, truncated, ..
            } => {
                assert_eq!(content, "0123456789abcdef");
                assert!(!truncated);
            }
            ViewFileRead::Binary {} => panic!("text must stay text"),
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// The cap is clamped to `VIEW_MAX_BYTES`: asking for more than the hard
    /// cap never reads past it, and the request is honored as the hard cap.
    #[test]
    fn request_beyond_the_hard_cap_is_clamped() {
        let root = temp_root("clamp");
        let file = root.join("big.txt");
        let payload = vec![b'a'; VIEW_MAX_BYTES as usize + 10];
        std::fs::write(&file, &payload).unwrap();

        let mut allowlist = HashSet::new();
        allow_view_path(&mut allowlist, &file).unwrap();
        let read = read_view_file(&allowlist, &file, Some(u32::MAX)).unwrap();
        match read {
            ViewFileRead::Text {
                content,
                truncated,
                size,
                ..
            } => {
                assert_eq!(content.len(), VIEW_MAX_BYTES as usize);
                assert!(truncated);
                assert_eq!(size, payload.len() as u64);
            }
            ViewFileRead::Binary {} => panic!("text must stay text"),
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A cap that lands inside a multi-byte UTF-8 character backs up to the
    /// character boundary instead of emitting a broken sequence.
    #[test]
    fn truncation_never_splits_a_utf8_character() {
        let root = temp_root("utf8-cut");
        let file = root.join("unicode.txt");
        // "a" + two-byte "é" + two-byte "é": a cap of 2 splits the first é.
        std::fs::write(&file, "aéé").unwrap();

        let mut allowlist = HashSet::new();
        allow_view_path(&mut allowlist, &file).unwrap();
        match read_view_file(&allowlist, &file, Some(2)).unwrap() {
            ViewFileRead::Text {
                content, truncated, ..
            } => {
                assert_eq!(content, "a", "the split character is dropped whole");
                assert!(truncated);
            }
            ViewFileRead::Binary {} => panic!("text must stay text"),
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Invalid UTF-8 bytes are decoded lossily (replacement characters), never
    /// a panic and never an error.
    #[test]
    fn invalid_utf8_is_decoded_lossily() {
        let root = temp_root("lossy");
        let file = root.join("broken.txt");
        std::fs::write(&file, [b'a', 0xff, 0xfe, b'b']).unwrap();

        let mut allowlist = HashSet::new();
        allow_view_path(&mut allowlist, &file).unwrap();
        match read_view_file(&allowlist, &file, None).unwrap() {
            ViewFileRead::Text { content, size, .. } => {
                assert!(content.starts_with('a'));
                assert!(content.ends_with('b'));
                assert!(content.contains('\u{FFFD}'), "lossy replacement chars");
                assert_eq!(size, 4);
            }
            ViewFileRead::Binary {} => panic!("no NUL byte: not binary"),
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Approving a missing path fails with `not_found` and leaves the
    /// allowlist untouched.
    #[test]
    fn approve_on_a_missing_path_returns_not_found() {
        let root = temp_root("missing");
        let mut allowlist = HashSet::new();
        let err = allow_view_path(&mut allowlist, &root.join("nope.txt")).unwrap_err();
        assert_eq!(err.code, codes::NOT_FOUND);
        assert!(allowlist.is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// `approve_picked_paths` approves the canonical paths that resolve and
    /// silently skips any path that failed to canonicalize.
    #[test]
    fn picked_paths_approve_and_skip_unresolvable_ones() {
        let root = temp_root("picked");
        let good = root.join("a.txt");
        std::fs::write(&good, "a").unwrap();
        let mut allowlist = HashSet::new();
        let answered =
            approve_picked_paths(&mut allowlist, vec![good.clone(), root.join("gone.txt")]);
        assert_eq!(
            answered,
            vec![good.canonicalize().unwrap().to_string_lossy().into_owned()]
        );
        assert!(allowlist.contains(&good.canonicalize().unwrap()));
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// The wire shape of `ViewFileRead`: a tagged union keyed by `kind`, the
    /// text branch carrying camelCase fields and the binary branch nothing
    /// but the tag (the TypeScript mirror depends on both).
    #[test]
    fn view_file_read_serializes_as_the_tagged_wire_shape() {
        let text = ViewFileRead::Text {
            content: "hi".to_owned(),
            truncated: true,
            size: 100,
            mtime: Some(1_700_000_000),
        };
        let value = serde_json::to_value(&text).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "kind": "text",
                "content": "hi",
                "truncated": true,
                "size": 100,
                "mtime": 1700000000,
            })
        );

        let binary = serde_json::to_value(ViewFileRead::Binary {}).unwrap();
        assert_eq!(binary, serde_json::json!({ "kind": "binary" }));

        let no_mtime = serde_json::to_value(ViewFileRead::Text {
            content: String::new(),
            truncated: false,
            size: 0,
            mtime: None,
        })
        .unwrap();
        assert!(
            no_mtime["mtime"].is_null(),
            "missing mtime is an explicit null"
        );
    }

    /// `read_text_file` on the state goes through the same allowlist gate: the
    /// state starts empty, `approve_view_file` fills it, and a read of an
    /// unapproved path fails in between.
    #[tokio::test]
    async fn state_approve_and_read_share_one_allowlist() {
        let (state, root) = test_state("view-list").await;
        let file = root.join("pane.md");
        std::fs::write(&file, "# heading").unwrap();

        let denied = state.read_text_file(&file, None).unwrap_err();
        assert_eq!(denied.code, codes::INVALID_VALUE);

        let approved = state.approve_view_file(&file).expect("approved");
        assert_eq!(approved, file.canonicalize().unwrap());
        match state.read_text_file(&file, None).unwrap() {
            ViewFileRead::Text { content, .. } => assert_eq!(content, "# heading"),
            ViewFileRead::Binary {} => panic!("markdown is text"),
        }

        let missing = state
            .approve_view_file(&root.join("absent.md"))
            .unwrap_err();
        assert_eq!(missing.code, codes::NOT_FOUND);
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// `save_view_file` copies an allowlisted file to a destination (creating
    /// its parent directories), answers the saved path and leaves the source
    /// untouched.
    #[tokio::test]
    async fn save_view_file_copies_an_allowlisted_file() {
        let (state, root) = test_state("save-ok").await;
        let file = root.join("source").join("notes.md");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "# saved notes").unwrap();
        state.approve_view_file(&file).expect("approved");

        let destination = root.join("exports").join("nested").join("notes.md");
        let saved = state
            .save_view_file(&file, &destination)
            .await
            .expect("save succeeds");
        assert_eq!(saved.saved_path, destination.display().to_string());
        assert_eq!(
            std::fs::read_to_string(&destination).unwrap(),
            "# saved notes"
        );
        assert!(file.is_file(), "the source stays in place");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// The source must pass the same view allowlist as `read_text_file`: an
    /// unapproved path is refused and nothing is written.
    #[tokio::test]
    async fn save_view_file_rejects_a_non_allowlisted_source() {
        let (state, root) = test_state("save-denied").await;
        let secret = root.join("secret.txt");
        std::fs::write(&secret, "do not copy").unwrap();
        let destination = root.join("leak.txt");

        let err = state
            .save_view_file(&secret, &destination)
            .await
            .unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);
        assert!(
            err.message.contains("not approved for viewing"),
            "message names the gate: {}",
            err.message
        );
        assert!(!destination.exists(), "nothing is copied on refusal");

        let missing = state
            .save_view_file(&root.join("gone.txt"), &destination)
            .await
            .unwrap_err();
        assert_eq!(missing.code, codes::NOT_FOUND);
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Saving an approved file over itself is refused with `invalid_value`,
    /// whether the destination is the literal path, the canonical path or a
    /// not-yet-existing name inside a symlinked parent directory that resolves
    /// to the source's directory.
    #[tokio::test]
    async fn save_view_file_rejects_the_same_source_and_destination() {
        let (state, root) = test_state("save-same").await;
        let file = root.join("notes.md");
        std::fs::write(&file, "content").unwrap();
        state.approve_view_file(&file).expect("approved");

        let err = state.save_view_file(&file, &file).await.unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);
        assert!(err.message.contains("same file"), "{}", err.message);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "content");

        let canonical = file.canonicalize().unwrap();
        let err = state.save_view_file(&file, &canonical).await.unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "content");

        // A destination that does not exist yet but whose parent directory is
        // a symlink to the source's directory resolves to the same file.
        #[cfg(unix)]
        {
            let link = root.join("link");
            std::os::unix::fs::symlink(&root, &link).unwrap();
            let err = state
                .save_view_file(&file, &link.join("notes.md"))
                .await
                .unwrap_err();
            assert_eq!(err.code, codes::INVALID_VALUE);
            assert!(err.message.contains("same file"), "{}", err.message);
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "content");
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A hard link to the source at a different path resolves to the same
    /// device and inode: saving over it is refused with `invalid_value` and
    /// the source keeps its content (a plain copy would truncate the shared
    /// inode to zero before reading it).
    #[cfg(unix)]
    #[tokio::test]
    async fn save_view_file_rejects_a_hard_link_to_the_source() {
        let (state, root) = test_state("save-hardlink").await;
        let file = root.join("notes.md");
        std::fs::write(&file, "precious content").unwrap();
        let link = root.join("link.md");
        std::fs::hard_link(&file, &link).unwrap();
        state.approve_view_file(&file).expect("approved");

        let err = state.save_view_file(&file, &link).await.unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);
        assert!(err.message.contains("same file"), "{}", err.message);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "precious content");
        assert_eq!(std::fs::read_to_string(&link).unwrap(), "precious content");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A destination that is an existing directory is refused instead of
    /// copying into it (the destination is a file path, not a folder).
    #[tokio::test]
    async fn save_view_file_rejects_a_directory_destination() {
        let (state, root) = test_state("save-dir").await;
        let file = root.join("notes.md");
        std::fs::write(&file, "content").unwrap();
        state.approve_view_file(&file).expect("approved");
        let folder = root.join("folder");
        std::fs::create_dir_all(&folder).unwrap();

        let err = state.save_view_file(&file, &folder).await.unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);
        assert!(err.message.contains("directory"), "{}", err.message);
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// The Save dialog's starting directory chain: the platform Downloads
    /// directory wins, then `<home>/Downloads` when it exists, then the home
    /// directory itself; nothing only when both are unknown.
    #[test]
    fn save_directory_prefers_downloads_then_home() {
        let downloads = Some(PathBuf::from("/platform/Downloads"));
        let home = Some(PathBuf::from("/home/user"));
        assert_eq!(
            save_directory_from(downloads.clone(), home.clone()),
            downloads
        );

        let root = std::env::temp_dir().join(format!("chibi-save-dir-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("Downloads")).unwrap();
        assert_eq!(
            save_directory_from(None, Some(root.clone())),
            Some(root.join("Downloads"))
        );

        std::fs::remove_dir_all(root.join("Downloads")).unwrap();
        assert_eq!(
            save_directory_from(None, Some(root.clone())),
            Some(root.clone()),
            "no Downloads folder falls back to home"
        );
        assert_eq!(save_directory_from(None, None), None);
        std::fs::remove_dir_all(&root).ok();
    }

    /// The opener gate accepts only http and https URLs with a host; every
    /// other scheme and a host-less or whitespace-carrying URL is refused.
    #[test]
    fn validate_external_url_accepts_only_web_urls_with_a_host() {
        assert_eq!(
            validate_external_url("https://github.com/sergio/chibi-desktop").unwrap(),
            "https://github.com/sergio/chibi-desktop"
        );
        assert_eq!(
            validate_external_url("http://example.test/path?q=1#frag").unwrap(),
            "http://example.test/path?q=1#frag"
        );
        assert_eq!(
            validate_external_url("HTTPS://Example.TEST/Readme").unwrap(),
            "HTTPS://Example.TEST/Readme",
            "the scheme is matched case-insensitively"
        );
        assert_eq!(
            validate_external_url("https://user@example.test:8080/x").unwrap(),
            "https://user@example.test:8080/x"
        );

        for bad in [
            "",
            "   ",
            " https://github.com/sergio/chibi-desktop",
            "https://github.com/sergio chibi",
            "https://",
            "https:///path",
            "http://?q=1",
            "http://#frag",
            "https://:8080/x",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "mailto:someone@example.test",
            "ftp://example.test/file",
            "github.com/sergio/chibi-desktop",
            "//github.com/sergio/chibi-desktop",
        ] {
            let err = validate_external_url(bad)
                .err()
                .unwrap_or_else(|| panic!("expected {bad:?} to be refused"));
            assert_eq!(err.code, codes::INVALID_VALUE, "for {bad:?}");
        }
    }

    /// Each platform gets its own opener, and the URL never passes through
    /// a shell: it is one argv word on macOS/Linux and the start argument on
    /// Windows.
    #[test]
    fn opener_command_maps_platforms_and_keeps_the_url_as_one_argument() {
        let url = "https://github.com/sergio/chibi-desktop/issues?q=a%20b&x=1";
        assert_eq!(
            opener_command_for("macos", url),
            ("open", vec![url.to_owned()])
        );
        assert_eq!(
            opener_command_for("linux", url),
            ("xdg-open", vec![url.to_owned()])
        );
        assert_eq!(
            opener_command_for("windows", url),
            (
                "cmd",
                vec![
                    "/C".to_owned(),
                    "start".to_owned(),
                    String::new(),
                    url.to_owned(),
                ]
            )
        );
        // The host platform resolves through the same table.
        let (program, args) = opener_command(url);
        assert!(!program.is_empty());
        assert_eq!(args.last().map(String::as_str), Some(url));
    }

    /// The command answers a refusal without ever spawning a process when
    /// the URL is not a web URL.
    #[tokio::test]
    async fn open_external_refuses_a_non_web_url() {
        let err = open_external("file:///etc/passwd".to_owned())
            .await
            .unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);
        assert!(err.message.contains("http"), "{}", err.message);
    }
}
