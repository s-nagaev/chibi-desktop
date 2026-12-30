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

mod groups;
mod io;
mod search;
#[cfg(test)]
mod tests;
mod threads;
mod types;

pub use groups::{
    create_group, delete_group, groups_path, list_groups, normalize_group_name, rename_group,
    save_groups,
};
pub(crate) use io::write_atomic;
pub use search::search;
pub use threads::{delete, list, load, save};
pub use types::{GroupsFile, StoredMessage, StoredThread, StoredUsage};

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Directory (relative to the desktop data root) holding thread snapshots.
pub const THREADS_DIR: &str = "threads";

/// File (relative to the desktop data root) holding the persisted folder
/// group names (roadmap item 9 follow-up). It sits beside `threads/`, so the
/// explicit group list survives a restart on its own, including the groups
/// that currently hold no thread.
pub const GROUPS_FILE: &str = "groups.json";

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
    /// The group name is unusable (empty after trimming).
    #[error("invalid group name: {0}")]
    InvalidGroupName(String),
    /// The snapshot exists but is not a JSON thread document.
    #[error("corrupt thread snapshot `{path}`: {reason}")]
    Corrupt { path: String, reason: String },
    /// Filesystem failure (unreadable directory, failed rename…).
    #[error(transparent)]
    Io(#[from] std::io::Error),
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
    /// Optional folder-group name, projected from [`StoredThread::group`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

/// Maximum number of hits [`search`] returns: the modal shows a short result
/// list, not the whole archive.
pub const SEARCH_LIMIT: usize = 50;

/// One hit of a content search (roadmap item 2): the sidebar projection of the
/// thread, how many message bodies matched, and a one-line excerpt around the
/// first body match. A thread that matched through its title alone carries
/// `match_count: 0` and no snippet.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadHit {
    /// The sidebar projection, flattened so the hit carries the same fields as
    /// one `thread_list` row.
    #[serde(flatten)]
    pub meta: ThreadMeta,
    /// Number of case-insensitive matches across the thread's message bodies.
    pub match_count: usize,
    /// Plain-text excerpt around the first body match; absent for a title-only
    /// match.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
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
