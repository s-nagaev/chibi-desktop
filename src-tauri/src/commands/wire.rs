//! Wire payloads crossing the Tauri command boundary: the request/answer
//! shapes the webview consumes (camelCase serde mirrors of the Rust types).

use chibi_client::backend_settings::{FileMeta, ValueState};
use serde::{Deserialize, Serialize};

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
    pub(crate) fn from_state(state: ValueState, known: bool) -> Self {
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

/// Effective backend binary resolution and origin (settings screen status
/// row): the section 5.2 order, reported rather than inferred by the UI.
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
    /// `package_or_url` of the pipx venv, when pipx answered: a bare package
    /// name for a registry install, or the local path the venv was built from.
    pub venv_spec: Option<String>,
    /// Where that spec points: `pypi`, `localPath`, `url` or `unknown` (no
    /// pipx answer, so the origin cannot be told). A `localPath` venv cannot
    /// be upgraded to a registry release: pipx would rebuild it from the path.
    pub venv_spec_origin: String,
    /// Version installed in the pipx venv (`package_version`), the version an
    /// update has to beat; `None` when pipx gave no answer.
    pub venv_spec_version: Option<String>,
    /// Where the resolved binary comes from, by whole-path comparison against
    /// the pipx venv's advertised binary and the app venv rung binary:
    /// `pipxVenv`, `appVenv`, `system` or `unknown`. `unknown` also covers a
    /// `CHIBI_BACKEND_BIN` override, which outranks the persisted path, so
    /// repointing `backend.json` would change nothing.
    pub backend_source: String,
    /// The bridge drives `MockBackend` (`--mock`).
    pub mock: bool,
    /// Protocol version of the live handshake, when connected.
    pub protocol_version: Option<u64>,
    /// Advertised server version, when the backend reported one.
    pub server_version: Option<String>,
}

/// The `download_attachment` answer: where the stored file was saved.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedAttachment {
    pub saved_path: String,
}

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

/// The `check_backend_update` answer: the latest `chibi-bot` version PyPI
/// publishes, or an honest failure (the UI decides what to show). A failure
/// is never a command error: the Settings row must stay non-blocking.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendUpdateWire {
    /// Latest published version, `None` when the check failed (or carried no
    /// version at all).
    pub latest: Option<String>,
    /// Human-readable failure detail, `None` on success.
    pub error: Option<String>,
}
