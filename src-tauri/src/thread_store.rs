//! Desktop thread store (design-doc section 2.4): per-thread JSON snapshots
//! under the desktop data root, written atomically (temp file + rename, the
//! same discipline as `chibi-client`'s `backend_store.rs`).
//!
//! `history.rs`/`model.rs` from chibi-tui are deliberately NOT moved (section
//! 2.4): they persist the TUI's UI-state shape (`app::Chat`, `model::Message`).
//! The types below are the desktop's own minimal serialization (frontend
//! thread/message shape, camelCase like every other Tauri payload here).
//!
//! Format contract:
//!
//! * one file per thread, `<root>/threads/<thread-id>.json`, keyed by the
//!   stable thread UUID so a rename can never orphan a snapshot;
//! * **additive**: every field beyond the identity triple carries
//!   `#[serde(default)]`, so a snapshot written by a newer build still loads
//!   here, and unknown fields are captured by `extra` and written back
//!   verbatim — a downgrade can never silently destroy recorded state;
//! * **atomic**: `write` goes to a unique temp file in the same directory and
//!   is renamed into place, so a torn write can never leave a half snapshot;
//! * read failures degrade, they never abort the app: an unreadable or corrupt
//!   snapshot is skipped by [`list`] and reported by [`load`].

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Directory (relative to the desktop data root) holding thread snapshots.
pub const THREADS_DIR: &str = "threads";

/// Role of a [`StoredMessage`] bubble. Kept as a plain string so a role a
/// future build records survives a round trip through this module.
pub const ROLE_USER: &str = "user";
/// Assistant answer bubble.
pub const ROLE_ASSISTANT: &str = "assistant";

/// Everything that can go wrong while driving the thread store.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// The thread id is not usable as a file name (empty, too long, path
    /// separator, `..`): refused instead of escaped to the filesystem.
    #[error("invalid thread id: {0}")]
    InvalidId(String),
    /// No snapshot for that thread id.
    #[error("thread not found: {0}")]
    NotFound(String),
    /// The snapshot exists but is not a JSON thread document.
    #[error("corrupt thread snapshot `{path}`: {reason}")]
    Corrupt { path: String, reason: String },
    /// Filesystem failure (unreadable directory, failed rename…).
    #[error(transparent)]
    Io(#[from] io::Error),
}

/// Token accounting of one answer, in the frontend's camelCase shape.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StoredUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
}

/// One chat bubble. `extra` carries fields this build does not know (additive
/// format: they are preserved, never dropped).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StoredMessage {
    pub id: String,
    /// [`ROLE_USER`] or [`ROLE_ASSISTANT`]; free-form by design.
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thoughts: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<StoredUsage>,
    /// Unknown fields of a newer format revision, written back verbatim.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// One persisted thread: the sidebar row plus its full message list.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StoredThread {
    /// Stable thread UUID (also the file name and the wire-id source).
    pub id: String,
    /// User-visible title; a rename rewrites it in place.
    pub title: String,
    #[serde(default)]
    pub created_at: u64,
    /// Last-activity timestamp (unix seconds) driving the newest-first order.
    pub updated_at: u64,
    pub messages: Vec<StoredMessage>,
    /// Last known model label of the thread, for the sidebar/panel readout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_model: Option<String>,
    /// Last known turn usage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_usage: Option<StoredUsage>,
    /// Unknown fields of a newer format revision, written back verbatim.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Sidebar projection of one snapshot: everything `thread_list` needs without
/// shipping every message body to the frontend.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadMeta {
    pub id: String,
    pub title: String,
    pub created_at: u64,
    pub updated_at: u64,
    pub message_count: usize,
    pub last_model: Option<String>,
}

impl StoredThread {
    /// Sidebar projection of this thread.
    pub fn meta(&self) -> ThreadMeta {
        ThreadMeta {
            id: self.id.clone(),
            title: self.title.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
            message_count: self.messages.len(),
            last_model: self.last_model.clone(),
        }
    }
}

/// Fresh stable thread id (UUID v4), matching the protocol's client-chosen
/// id convention.
pub fn new_thread_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Current unix time in whole seconds; `0` on a pre-epoch clock (never in
/// practice, but a degraded clock must not panic).
pub fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Directory holding the snapshots under an explicit data root.
pub fn threads_dir(root: &Path) -> PathBuf {
    root.join(THREADS_DIR)
}

/// Snapshot path of one thread under an explicit data root. Callers must have
/// validated the id with [`is_valid_thread_id`].
pub fn thread_path(root: &Path, thread_id: &str) -> PathBuf {
    threads_dir(root).join(format!("{thread_id}.json"))
}

/// A thread id that is safe to use as a file name: a UUID-ish token, never a
/// path. Rejects empty ids, separators, `..` and over-long names so a
/// frontend-supplied id can never escape the threads directory.
pub fn is_valid_thread_id(thread_id: &str) -> bool {
    let id = thread_id.trim();
    !id.is_empty()
        && id.len() <= 64
        && !id.starts_with('.')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// List every snapshot under `root`, newest first (`updatedAt` descending,
/// id ascending as the deterministic tiebreak). Unreadable and corrupt files
/// are skipped with a diagnostics trace: one bad snapshot must never hide the
/// rest of the sidebar.
pub fn list(root: &Path) -> Result<Vec<ThreadMeta>, StoreError> {
    let dir = threads_dir(root);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(StoreError::Io(e)),
    };
    let mut metas = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                chibi_client::diag::append_client_event(format!("thread_list: {e}"));
                continue;
            }
        };
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        match read_snapshot(&path) {
            Ok(thread) => metas.push(thread.meta()),
            Err(e) => chibi_client::diag::append_client_event(format!(
                "thread_list: skipping {}: {e}",
                path.display()
            )),
        }
    }
    metas.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(metas)
}

/// Load one thread snapshot by id.
pub fn load(root: &Path, thread_id: &str) -> Result<StoredThread, StoreError> {
    let id = validate_id(thread_id)?;
    let path = thread_path(root, id);
    match read_snapshot(&path) {
        Ok(thread) => Ok(thread),
        Err(StoreError::Io(e)) if e.kind() == io::ErrorKind::NotFound => {
            Err(StoreError::NotFound(id.to_owned()))
        }
        Err(e) => Err(e),
    }
}

/// Save one thread snapshot atomically and return its sidebar projection.
/// Creates the threads directory on demand; overwrites the previous snapshot
/// of the same id (a rename therefore rewrites the same file).
pub fn save(root: &Path, thread: &StoredThread) -> Result<ThreadMeta, StoreError> {
    let id = validate_id(&thread.id)?;
    let dir = threads_dir(root);
    std::fs::create_dir_all(&dir)?;
    let body = serde_json::to_string_pretty(thread).map_err(|e| StoreError::Corrupt {
        path: thread_path(root, id).display().to_string(),
        reason: e.to_string(),
    })?;
    write_atomic(&dir, &format!("{id}.json"), body.as_bytes())?;
    Ok(thread.meta())
}

/// Delete one thread snapshot. Returns whether a file was actually removed; a
/// missing snapshot is not an error (the UI asked for it to be gone, and it is).
pub fn delete(root: &Path, thread_id: &str) -> Result<bool, StoreError> {
    let id = validate_id(thread_id)?;
    match std::fs::remove_file(thread_path(root, id)) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(StoreError::Io(e)),
    }
}

fn validate_id(thread_id: &str) -> Result<&str, StoreError> {
    let id = thread_id.trim();
    if !is_valid_thread_id(id) {
        return Err(StoreError::InvalidId(thread_id.to_owned()));
    }
    Ok(id)
}

fn read_snapshot(path: &Path) -> Result<StoredThread, StoreError> {
    let text = std::fs::read_to_string(path)?;
    let mut thread: StoredThread =
        serde_json::from_str(&text).map_err(|e| StoreError::Corrupt {
            path: path.display().to_string(),
            reason: e.to_string(),
        })?;
    // The file name is authoritative for the id: a snapshot whose body lost
    // its id field (or carries a stale one) is still loadable and self-consistent.
    if thread.id.is_empty()
        && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
    {
        thread.id = stem.to_owned();
    }
    Ok(thread)
}

/// Atomic write: unique temp file in the destination directory, then rename.
/// No `fsync`: the snapshot is regenerated state, and the rename is what makes
/// a torn write impossible (same trade-off as `backend_store.rs`).
fn write_atomic(dir: &Path, file_name: &str, bytes: &[u8]) -> io::Result<()> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!(".{file_name}.{}.{nanos}.tmp", std::process::id()));
    let result =
        std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, dir.join(file_name)));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "chibi-desktop-thread-store-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sample_thread(id: &str, title: &str, updated_at: u64) -> StoredThread {
        StoredThread {
            id: id.to_owned(),
            title: title.to_owned(),
            created_at: 1000,
            updated_at,
            messages: vec![
                StoredMessage {
                    id: "m1".to_owned(),
                    role: ROLE_USER.to_owned(),
                    content: "hello".to_owned(),
                    created_at: 1001,
                    ..StoredMessage::default()
                },
                StoredMessage {
                    id: "m2".to_owned(),
                    role: ROLE_ASSISTANT.to_owned(),
                    content: "hi there".to_owned(),
                    created_at: 1002,
                    model: Some("claude".to_owned()),
                    provider: Some("anthropic".to_owned()),
                    thoughts: Some("reasoning".to_owned()),
                    usage: Some(StoredUsage {
                        input_tokens: 10,
                        output_tokens: 20,
                        context_window: Some(200_000),
                    }),
                    ..StoredMessage::default()
                },
            ],
            last_model: Some("claude".to_owned()),
            last_usage: Some(StoredUsage {
                input_tokens: 10,
                output_tokens: 20,
                context_window: Some(200_000),
            }),
            extra: Map::new(),
        }
    }

    #[test]
    fn save_then_load_round_trips_every_field() {
        let root = temp_root("roundtrip");
        let thread = sample_thread("0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071", "First chat", 42);
        let meta = save(&root, &thread).unwrap();
        assert_eq!(meta.message_count, 2);
        assert_eq!(meta.title, "First chat");
        let loaded = load(&root, &thread.id).unwrap();
        assert_eq!(loaded, thread, "every recorded field survives the store");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn load_reports_missing_and_invalid_ids_without_touching_the_fs() {
        let root = temp_root("missing");
        let missing = load(&root, "00000000-0000-4000-8000-000000000000").unwrap_err();
        assert!(matches!(missing, StoreError::NotFound(_)));
        for bad in [
            "",
            "../escape",
            "a/b",
            "..",
            ".hidden",
            "x".repeat(65).as_str(),
        ] {
            let err = load(&root, bad).unwrap_err();
            assert!(
                matches!(err, StoreError::InvalidId(_)),
                "{bad:?} must be refused as an id"
            );
        }
        assert!(!threads_dir(&root).exists(), "no directory was created");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn list_orders_newest_first_with_id_tiebreak_and_skips_corrupt_files() {
        let root = temp_root("list");
        save(&root, &sample_thread("aaaa", "older", 10)).unwrap();
        save(&root, &sample_thread("bbbb", "newer", 20)).unwrap();
        save(&root, &sample_thread("cccc", "same-time-as-bbbb", 20)).unwrap();
        std::fs::write(threads_dir(&root).join("corrupt.json"), "{not json").unwrap();
        std::fs::write(threads_dir(&root).join("notes.txt"), "ignore me").unwrap();

        let metas = list(&root).unwrap();
        let ids: Vec<&str> = metas.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["bbbb", "cccc", "aaaa"], "newest first, id tiebreak");
        assert_eq!(metas[0].message_count, 2);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn missing_root_lists_empty() {
        let root = temp_root("empty");
        std::fs::remove_dir_all(&root).unwrap();
        assert!(list(&root).unwrap().is_empty());
    }

    #[test]
    fn delete_removes_the_snapshot_and_is_idempotent() {
        let root = temp_root("delete");
        let thread = sample_thread("deleteme", "gone soon", 5);
        save(&root, &thread).unwrap();
        assert!(delete(&root, "deleteme").unwrap(), "first delete removes");
        assert!(
            !delete(&root, "deleteme").unwrap(),
            "second delete is a no-op"
        );
        assert!(list(&root).unwrap().is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Atomic-write discipline: a save leaves no temp residue, and an
    /// overwrite replaces the snapshot whole (rename, never in-place append).
    #[test]
    fn save_is_atomic_and_leaves_no_temp_residue() {
        let root = temp_root("atomic");
        let mut thread = sample_thread("atomic-id", "draft", 1);
        save(&root, &thread).unwrap();
        thread.title = "renamed".to_owned();
        thread.messages.push(StoredMessage {
            id: "m3".to_owned(),
            role: ROLE_USER.to_owned(),
            content: "more".to_owned(),
            created_at: 3,
            ..StoredMessage::default()
        });
        save(&root, &thread).unwrap();

        assert_eq!(load(&root, "atomic-id").unwrap().title, "renamed");
        let leftovers: Vec<String> = std::fs::read_dir(threads_dir(&root))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "no temp files left: {leftovers:?}");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Additive format: unknown fields of both the thread and its messages are
    /// preserved across a load → save cycle, so a newer build's snapshot is
    /// never silently truncated by this one.
    #[test]
    fn unknown_fields_survive_a_load_save_cycle() {
        let root = temp_root("additive");
        let id = "additive-id";
        std::fs::create_dir_all(threads_dir(&root)).unwrap();
        let raw = json!({
            "id": id,
            "title": "from the future",
            "createdAt": 1,
            "updatedAt": 2,
            "messages": [{
                "id": "m1",
                "role": "assistant",
                "content": "hi",
                "createdAt": 3,
                "costUsd": 0.0042,
                "toolCalls": [{"name": "bash"}]
            }],
            "pinned": true,
            "messagesRevision": 7
        });
        std::fs::write(
            thread_path(&root, id),
            serde_json::to_string_pretty(&raw).unwrap(),
        )
        .unwrap();

        let thread = load(&root, id).unwrap();
        assert_eq!(thread.extra.get("pinned"), Some(&json!(true)));
        assert_eq!(
            thread.messages[0].extra.get("costUsd"),
            Some(&json!(0.0042))
        );
        save(&root, &thread).unwrap();

        let reread: Value =
            serde_json::from_str(&std::fs::read_to_string(thread_path(&root, id)).unwrap())
                .unwrap();
        assert_eq!(reread["messagesRevision"], json!(7), "thread extras kept");
        assert_eq!(reread["messages"][0]["costUsd"], json!(0.0042));
        assert_eq!(reread["messages"][0]["toolCalls"][0]["name"], json!("bash"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A snapshot written by an older build (no optional fields at all) still
    /// loads: the additive contract runs in both directions.
    #[test]
    fn legacy_snapshot_without_optional_fields_loads() {
        let root = temp_root("legacy");
        std::fs::create_dir_all(threads_dir(&root)).unwrap();
        std::fs::write(
            thread_path(&root, "legacy-id"),
            r#"{"id":"legacy-id","title":"old","updatedAt":9,"messages":[{"id":"m","role":"user","content":"q"}]}"#,
        )
        .unwrap();
        let thread = load(&root, "legacy-id").unwrap();
        assert_eq!(thread.created_at, 0);
        assert_eq!(thread.last_model, None);
        assert_eq!(thread.messages[0].created_at, 0);
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A body that lost its id falls back to the file name (paths stay
    /// authoritative for identity), and a truly unparseable body is reported
    /// as corrupt rather than as an empty thread.
    #[test]
    fn id_falls_back_to_file_name_and_garbage_is_reported() {
        let root = temp_root("fallback");
        std::fs::create_dir_all(threads_dir(&root)).unwrap();
        std::fs::write(
            thread_path(&root, "named-id"),
            r#"{"title":"no id here","updatedAt":1,"messages":[]}"#,
        )
        .unwrap();
        assert_eq!(load(&root, "named-id").unwrap().id, "named-id");

        std::fs::write(thread_path(&root, "broken-id"), "[]").unwrap();
        let err = load(&root, "broken-id").unwrap_err();
        assert!(matches!(err, StoreError::Corrupt { .. }), "got {err:?}");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn stored_wire_shape_is_camel_case() {
        let thread = sample_thread("shape-id", "shape", 3);
        let value = serde_json::to_value(&thread).unwrap();
        assert!(value.get("updatedAt").is_some());
        assert!(value.get("lastModel").is_some());
        assert_eq!(value["messages"][0]["createdAt"], json!(1001));
        assert_eq!(value["lastUsage"]["contextWindow"], json!(200_000));
        let meta = serde_json::to_value(thread.meta()).unwrap();
        assert_eq!(meta["messageCount"], json!(2));
    }

    #[test]
    fn now_unix_is_plausible_and_new_ids_are_valid() {
        assert!(now_unix() > 1_600_000_000);
        let id = new_thread_id();
        assert!(is_valid_thread_id(&id), "{id} must be a usable file name");
    }
}
