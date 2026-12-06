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
    /// Optional folder-group name the sidebar files this thread under
    /// (roadmap item 9). Absent means ungrouped; the value is free-form
    /// user text, so it is never interpreted by the shell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    /// Unknown fields of a newer format revision, written back verbatim.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// The `groups.json` document: the explicit folder group names. A struct (not
/// a bare array) leaves room for future fields without breaking the format,
/// matching the additive discipline of the thread snapshots.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GroupsFile {
    /// Group names, canonical order.
    #[serde(default)]
    pub groups: Vec<String>,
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
            group: self.group.clone(),
        }
    }
}

/// Maximum number of hits [`search`] returns: the modal shows a short result
/// list, not the whole archive.
pub const SEARCH_LIMIT: usize = 50;

/// Characters of context kept on each side of the first match of a snippet.
const SNIPPET_CONTEXT_CHARS: usize = 60;

/// Hard cap of a snippet in characters, so one snippet fits one UI line.
const SNIPPET_MAX_CHARS: usize = 200;

/// Mark placed where a snippet elides text.
const SNIPPET_ELLIPSIS: char = '…';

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

/// Case-insensitively search the stored threads by title and message body
/// (roadmap item 2), returning at most [`SEARCH_LIMIT`] hits newest first with
/// the same id tiebreak as [`list`].
///
/// An empty or whitespace-only query answers an empty list without touching
/// the filesystem: the caller does not search in that state. A snapshot that
/// fails to parse is skipped like in [`list`], so one bad file never hides the
/// rest of the results.
pub fn search(root: &Path, query: &str) -> Result<Vec<ThreadHit>, StoreError> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let dir = threads_dir(root);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(StoreError::Io(e)),
    };
    let mut hits = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                chibi_client::diag::append_client_event(format!("thread_search: {e}"));
                continue;
            }
        };
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        match read_snapshot(&path) {
            Ok(thread) => {
                if let Some(hit) = match_thread(&thread, &needle) {
                    hits.push(hit);
                }
            }
            Err(e) => chibi_client::diag::append_client_event(format!(
                "thread_search: skipping {}: {e}",
                path.display()
            )),
        }
    }
    hits.sort_by(|a, b| {
        b.meta
            .updated_at
            .cmp(&a.meta.updated_at)
            .then_with(|| a.meta.id.cmp(&b.meta.id))
    });
    hits.truncate(SEARCH_LIMIT);
    Ok(hits)
}

/// Match one thread against an already lowercased `needle`: the title counts as
/// a match on its own, every message body contributes its match count, and the
/// first body match produces the snippet.
fn match_thread(thread: &StoredThread, needle: &str) -> Option<ThreadHit> {
    let title_match = thread.title.to_lowercase().contains(needle);
    let mut match_count = 0usize;
    let mut snippet: Option<String> = None;
    for message in &thread.messages {
        let (count, first) = find_matches(&message.content, needle);
        if count == 0 {
            continue;
        }
        match_count += count;
        if snippet.is_none()
            && let Some((start, end)) = first
        {
            snippet = Some(build_snippet(&message.content, start, end));
        }
    }
    if !title_match && match_count == 0 {
        return None;
    }
    Some(ThreadHit {
        meta: thread.meta(),
        match_count,
        snippet,
    })
}

/// Number of non-overlapping case-insensitive matches of a lowercased `needle`
/// in `text`, plus the byte range of the first match inside `text`.
///
/// The comparison runs on a lowercased copy of `text` (so Unicode folding is
/// the standard one) that remembers, for every byte, which original character
/// produced it: the reported range is therefore always a pair of character
/// boundaries in the original text, even where lowercase expansion is not
/// byte-for-byte.
fn find_matches(text: &str, needle: &str) -> (usize, Option<(usize, usize)>) {
    if needle.is_empty() {
        return (0, None);
    }
    let (lowered, origin) = lowercase_with_origin(text);
    let mut count = 0usize;
    let mut first = None;
    let mut from = 0usize;
    while let Some(rel) = lowered[from..].find(needle) {
        let start = from + rel;
        let end = start + needle.len();
        if first.is_none() {
            first = Some((origin[start], origin[end]));
        }
        count += 1;
        from = end;
    }
    (count, first)
}

/// Lowercase `text` and record, for every byte of the result, the byte index of
/// the original character it came from. The map has one extra trailing entry
/// (the original length), so a match ending at the very end of the text still
/// maps to a valid boundary.
fn lowercase_with_origin(text: &str) -> (String, Vec<usize>) {
    let mut lowered = String::with_capacity(text.len());
    let mut origin = Vec::with_capacity(text.len() + 1);
    for (idx, ch) in text.char_indices() {
        let before = lowered.len();
        lowered.extend(ch.to_lowercase());
        for _ in before..lowered.len() {
            origin.push(idx);
        }
    }
    origin.push(text.len());
    (lowered, origin)
}

/// Plain-text excerpt around one match: [`SNIPPET_CONTEXT_CHARS`] characters of
/// context on each side, whitespace collapsed to single spaces, [`SNIPPET_MAX_CHARS`]
/// cap, and [`SNIPPET_ELLIPSIS`] marking text elided at either end. The result
/// stays usable on one UI line.
fn build_snippet(text: &str, start: usize, end: usize) -> String {
    let window_start = step_back(text, start, SNIPPET_CONTEXT_CHARS);
    let window_end = step_forward(text, end, SNIPPET_CONTEXT_CHARS);
    let collapsed = text[window_start..window_end]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut snippet = String::new();
    if window_start > 0 {
        snippet.push(SNIPPET_ELLIPSIS);
    }
    snippet.push_str(&collapsed);
    if window_end < text.len() {
        snippet.push(SNIPPET_ELLIPSIS);
    }
    if snippet.chars().count() > SNIPPET_MAX_CHARS {
        snippet = snippet.chars().take(SNIPPET_MAX_CHARS - 1).collect();
        snippet.push(SNIPPET_ELLIPSIS);
    }
    snippet
}

/// Byte index `n` characters before `idx`, saturating at the text start.
fn step_back(text: &str, idx: usize, n: usize) -> usize {
    if n == 0 {
        return idx;
    }
    text[..idx]
        .char_indices()
        .rev()
        .nth(n - 1)
        .map(|(i, _)| i)
        .unwrap_or(0)
}

/// Byte index `n` characters after `idx`, saturating at the text end.
fn step_forward(text: &str, idx: usize, n: usize) -> usize {
    if n == 0 {
        return idx;
    }
    text[idx..]
        .char_indices()
        .nth(n)
        .map(|(i, _)| idx + i)
        .unwrap_or(text.len())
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

/// Path of the persisted group list under an explicit data root.
pub fn groups_path(root: &Path) -> PathBuf {
    root.join(GROUPS_FILE)
}

/// Canonical form of a group name: trimmed. An empty result means "no group",
/// so a blank name can never create a phantom header.
pub fn normalize_group_name(name: &str) -> String {
    name.trim().to_owned()
}

/// The case-insensitive identity of a group name: trimmed, lowercased. Two
/// names that differ only by case or surrounding spaces share one identity.
fn group_key(name: &str) -> String {
    name.trim().to_lowercase()
}

/// Canonicalize a group list: trim every name, drop the blanks, keep the first
/// spelling of a case-insensitive collision and sort case-insensitively
/// alphabetical. This is the one form of the list this store writes.
fn canonical_groups(names: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for raw in names {
        let name = normalize_group_name(&raw);
        if name.is_empty() || !seen.insert(group_key(&name)) {
            continue;
        }
        out.push(name);
    }
    out.sort_by_key(|name| name.to_lowercase());
    out
}

/// Persisted group names in canonical order. A missing file means "no groups
/// yet" and answers an empty list, so an older data root loads unchanged and
/// needs no migration. A corrupt document degrades to an empty list with a
/// diagnostics trace: the group list is auxiliary sidebar state and must never
/// keep the app from starting.
pub fn list_groups(root: &Path) -> Result<Vec<String>, StoreError> {
    let path = groups_path(root);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(StoreError::Io(e)),
    };
    match serde_json::from_str::<GroupsFile>(&text) {
        Ok(file) => Ok(canonical_groups(file.groups)),
        Err(e) => {
            chibi_client::diag::append_client_event(format!(
                "group_list: skipping {}: {e}",
                path.display()
            ));
            Ok(Vec::new())
        }
    }
}

/// Write the persisted group list atomically (temp file + rename, the same
/// discipline as a thread snapshot) and answer the stored canonical list.
pub fn save_groups(root: &Path, groups: &[String]) -> Result<Vec<String>, StoreError> {
    let stored = canonical_groups(groups.to_vec());
    let file = GroupsFile {
        groups: stored.clone(),
    };
    let body = serde_json::to_string_pretty(&file).map_err(|e| StoreError::Corrupt {
        path: groups_path(root).display().to_string(),
        reason: e.to_string(),
    })?;
    std::fs::create_dir_all(root)?;
    write_atomic(root, GROUPS_FILE, body.as_bytes())?;
    Ok(stored)
}

/// Create one persisted group and answer the new list. A blank name is
/// refused; a name that already exists (case-insensitive, after trimming) is
/// not duplicated, its existing spelling is kept.
pub fn create_group(root: &Path, name: &str) -> Result<Vec<String>, StoreError> {
    let name = normalize_group_name(name);
    if name.is_empty() {
        return Err(StoreError::InvalidGroupName(name));
    }
    let mut groups = list_groups(root)?;
    groups.push(name);
    save_groups(root, &groups)
}

/// Rename one persisted group and re-file its threads: the group list carries
/// one entry under the new name, and the `group` field of every thread that
/// used the old name is rewritten, so the chats stay together. A blank target
/// is refused. A target that already exists merges the two groups: the list
/// keeps a single entry and the threads join it under that existing spelling.
pub fn rename_group(root: &Path, from: &str, to: &str) -> Result<Vec<String>, StoreError> {
    let from_key = group_key(from);
    if from_key.is_empty() {
        return Err(StoreError::InvalidGroupName(from.to_owned()));
    }
    let to = normalize_group_name(to);
    if to.is_empty() {
        return Err(StoreError::InvalidGroupName(to));
    }
    let mut groups = list_groups(root)?;
    // The target's existing spelling wins on a merge, so the list and the
    // threads never disagree about the casing.
    let target = groups
        .iter()
        .find(|g| group_key(g) == group_key(&to))
        .cloned()
        .unwrap_or(to);
    groups.retain(|g| group_key(g) != from_key);
    groups.push(target.clone());
    regroup_threads(root, &from_key, Some(&target))?;
    save_groups(root, &groups)
}

/// Delete one persisted group and ungroup its threads: the group leaves the
/// list and every thread that used it loses the `group` field. No thread file
/// and no thread data is deleted; the chats stay reachable and ungrouped. A
/// blank name is refused.
pub fn delete_group(root: &Path, name: &str) -> Result<Vec<String>, StoreError> {
    let key = group_key(name);
    if key.is_empty() {
        return Err(StoreError::InvalidGroupName(name.to_owned()));
    }
    let remaining: Vec<String> = list_groups(root)?
        .into_iter()
        .filter(|g| group_key(g) != key)
        .collect();
    regroup_threads(root, &key, None)?;
    save_groups(root, &remaining)
}

/// Rewrite the `group` field of every stored thread whose group matches
/// `from_key` case-insensitively: `Some(name)` renames it, `None` ungroups it.
/// Thread snapshots are only ever rewritten, never deleted; an unreadable or
/// corrupt one is skipped with a diagnostics trace, like [`list`], so one bad
/// file never blocks a group operation.
fn regroup_threads(root: &Path, from_key: &str, to: Option<&str>) -> Result<(), StoreError> {
    let dir = threads_dir(root);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(StoreError::Io(e)),
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                chibi_client::diag::append_client_event(format!("regroup_threads: {e}"));
                continue;
            }
        };
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let mut thread = match read_snapshot(&path) {
            Ok(thread) => thread,
            Err(e) => {
                chibi_client::diag::append_client_event(format!(
                    "regroup_threads: skipping {}: {e}",
                    path.display()
                ));
                continue;
            }
        };
        let matches = thread
            .group
            .as_deref()
            .is_some_and(|g| group_key(g) == from_key);
        if !matches {
            continue;
        }
        thread.group = to.map(str::to_owned);
        save(root, &thread)?;
    }
    Ok(())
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
/// a torn write impossible (same trade-off as `backend_store.rs`). Shared with
/// the collection store, which follows the same discipline.
pub(crate) fn write_atomic(dir: &Path, file_name: &str, bytes: &[u8]) -> io::Result<()> {
    let tmp = temp_path(dir, file_name);
    let result =
        std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, dir.join(file_name)));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// Path of the temp file one atomic save writes through. The name carries the
/// writer's pid, a process-wide monotonically increasing counter and the
/// current nanosecond clock, so two concurrent saves of the SAME thread id can
/// never share a temp path (the counter alone already guarantees that inside
/// one process; the pid keeps separate processes apart, and the nanos value
/// keeps the name unique across process restarts). The file stays in the
/// destination directory, because a rename across filesystems is not atomic.
fn temp_path(dir: &Path, file_name: &str) -> PathBuf {
    static TEMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let counter = TEMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    dir.join(format!(
        ".{file_name}.{}.{counter}.{nanos}.tmp",
        std::process::id()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::Duration;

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
            group: None,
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
    fn group_persists_through_the_store_and_clears_back_to_ungrouped() {
        let root = temp_root("group");
        let mut thread = sample_thread("0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6072", "Team chat", 10);
        thread.group = Some("Work".to_owned());
        let meta = save(&root, &thread).unwrap();
        assert_eq!(
            meta.group.as_deref(),
            Some("Work"),
            "meta projects the group"
        );
        let loaded = load(&root, &thread.id).unwrap();
        assert_eq!(loaded.group.as_deref(), Some("Work"));
        let metas = list(&root).unwrap();
        assert_eq!(
            metas[0].group.as_deref(),
            Some("Work"),
            "thread_list carries it"
        );

        // Clearing drops the key from the snapshot entirely: absence is the
        // ungrouped state, so older readers see no trace of the feature.
        thread.group = None;
        save(&root, &thread).unwrap();
        let body = std::fs::read_to_string(thread_path(&root, &thread.id)).unwrap();
        assert!(
            !body.contains("group"),
            "cleared group must not be serialized"
        );
        let metas = list(&root).unwrap();
        assert_eq!(metas[0].group, None);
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

    /// Overwrite discipline: a save leaves no temp residue, and an overwrite
    /// replaces the snapshot whole (rename, never in-place append). The
    /// rename-based atomicity itself is proven by the concurrency tests below.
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

    /// The directed half of the atomicity proof: a save must publish the new
    /// bytes by replacing the file, never by rewriting it in place. The inode
    /// of the snapshot therefore changes on every save — a plain `fs::write`
    /// of the target path would keep the old inode alive and fail here, and a
    /// reader holding the previous inode would have observed a partial body.
    #[cfg(unix)]
    #[test]
    fn save_publishes_by_replacing_the_snapshot_never_by_rewriting_it() {
        use std::os::unix::fs::MetadataExt;

        let root = temp_root("atomic-inode");
        let path = thread_path(&root, "inode-id");
        let first = sample_thread("inode-id", "first", 1);
        save(&root, &first).unwrap();
        let inode_before = std::fs::metadata(&path).unwrap().ino();

        let mut second = sample_thread("inode-id", "second", 2);
        second.messages[0].content = "replaced".repeat(1_000);
        save(&root, &second).unwrap();

        let inode_after = std::fs::metadata(&path).unwrap().ino();
        assert_ne!(
            inode_before, inode_after,
            "a save must rename a fresh file over the snapshot, not rewrite it in place"
        );
        let loaded = load(&root, "inode-id").unwrap();
        assert_eq!(loaded.title, "second");
        assert_eq!(loaded.messages[0].content, "replaced".repeat(1_000));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn now_unix_is_plausible_and_new_ids_are_valid() {
        assert!(now_unix() > 1_600_000_000);
        let id = new_thread_id();
        assert!(is_valid_thread_id(&id), "{id} must be a usable file name");
    }

    /// Temp-name uniqueness (task-4 review finding): every writer gets its own
    /// temp path, even inside one process and even for the same thread id, so
    /// two concurrent saves can never write through the same file (which is
    /// how a save could otherwise rename another writer's half-written temp
    /// into place, or lose the rename race with an ENOENT).
    #[test]
    fn every_writer_gets_a_unique_temp_path() {
        let dir = Path::new("/tmp/threads");
        let mut seen = std::collections::HashSet::new();
        for _ in 0..10_000 {
            let tmp = temp_path(dir, "same-id.json");
            assert_eq!(tmp.parent(), Some(dir), "temp stays beside its target");
            let name = tmp.file_name().unwrap().to_string_lossy().into_owned();
            assert!(name.ends_with(".tmp"), "{name} must look like a temp file");
            assert!(
                name.starts_with(".same-id.json."),
                "{name} must be derived from the target name"
            );
            assert!(seen.insert(name), "temp names must never repeat");
        }
    }

    /// Atomicity, the property the rename discipline exists for: while several
    /// writers repeatedly overwrite the SAME thread snapshot, a concurrent
    /// reader must always observe a COMPLETE document — never a truncated or
    /// interleaved one — and every observed document must be internally
    /// consistent (its title and its message payload come from one writer).
    /// With payloads this size a plain `fs::write` in place would regularly
    /// expose a half-written body.
    #[test]
    fn concurrent_rewrites_never_expose_a_torn_snapshot() {
        let root = temp_root("atomic-concurrent");
        let id = "concurrent-id";
        let dir = threads_dir(&root);
        std::fs::create_dir_all(&dir).unwrap();
        let path = thread_path(&root, id);

        let payload = "payload".repeat(2_000);
        let writers: Vec<StoredThread> = (0..4)
            .map(|n| {
                let mut thread = sample_thread(id, &format!("writer-{n}"), n as u64);
                thread.messages[0].content = format!("{payload}|{n}");
                thread
            })
            .collect();

        // The reader asserts the invariant continuously until told to stop, and
        // counts what it saw so the test can prove it actually observed the
        // file instead of passing vacuously.
        let stop = Arc::new(AtomicBool::new(false));
        let reads = Arc::new(AtomicUsize::new(0));
        let reader = {
            let stop = Arc::clone(&stop);
            let reads = Arc::clone(&reads);
            let path = path.clone();
            std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    match std::fs::read_to_string(&path) {
                        Ok(text) => {
                            let value: Value = serde_json::from_str(&text).unwrap_or_else(|e| {
                                panic!(
                                    "torn snapshot observed ({e}): {}",
                                    &text[..text.len().min(200)]
                                )
                            });
                            let title = value["title"].as_str().unwrap_or_default();
                            let n = title
                                .strip_prefix("writer-")
                                .unwrap_or_else(|| panic!("unknown writer title {title:?}"));
                            assert_eq!(
                                value["messages"][0]["content"],
                                json!(format!("{payload}|{n}")),
                                "title and payload must come from the same writer"
                            );
                            reads.fetch_add(1, Ordering::Relaxed);
                        }
                        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                        Err(e) => panic!("read failed: {e}"),
                    }
                }
            })
        };

        let mut handles = Vec::new();
        for thread in writers {
            let root = root.clone();
            handles.push(std::thread::spawn(move || {
                for _ in 0..25 {
                    save(&root, &thread).expect("a concurrent save must never lose a rename race");
                }
            }));
        }

        // Wait for the reader to have observed at least one snapshot, so the
        // assertions above ran at least once, then stop it.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while reads.load(Ordering::Relaxed) == 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        for handle in handles {
            handle.join().expect("writer thread panicked");
        }
        stop.store(true, Ordering::Relaxed);
        reader.join().expect("reader thread panicked");
        assert!(
            reads.load(Ordering::Relaxed) > 0,
            "the reader must have observed the snapshot at least once"
        );

        // The surviving snapshot is one writer's complete document, and no
        // writer left a temp file behind.
        let final_value: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let title = final_value["title"].as_str().unwrap();
        assert!(
            title.starts_with("writer-"),
            "final snapshot belongs to a writer, got {title:?}"
        );
        let leftovers: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "no temp files left: {leftovers:?}");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Thread with one user message whose body is `content`, for the search
    /// tests (the title is independent of the body).
    fn thread_with_body(id: &str, title: &str, updated_at: u64, content: &str) -> StoredThread {
        let mut thread = sample_thread(id, title, updated_at);
        thread.messages = vec![StoredMessage {
            id: "m1".to_owned(),
            role: ROLE_USER.to_owned(),
            content: content.to_owned(),
            created_at: 1,
            ..StoredMessage::default()
        }];
        thread
    }

    #[test]
    fn search_matches_a_message_body_and_reports_a_snippet() {
        let root = temp_root("search-content");
        save(
            &root,
            &thread_with_body(
                "search-1",
                "Unrelated title",
                10,
                "Please look at the redis cache invalidation path",
            ),
        )
        .unwrap();

        let hits = search(&root, "cache").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].meta.id, "search-1");
        assert_eq!(hits[0].meta.title, "Unrelated title");
        assert_eq!(hits[0].match_count, 1, "one body match");
        let snippet = hits[0]
            .snippet
            .as_deref()
            .expect("a body hit has a snippet");
        assert!(
            snippet.contains("cache invalidation"),
            "snippet keeps the match in context: {snippet}"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn search_matches_a_title_without_a_snippet() {
        let root = temp_root("search-title");
        save(
            &root,
            &thread_with_body("search-2", "Bridge refactor plan", 5, "nothing to see"),
        )
        .unwrap();

        let hits = search(&root, "refactor").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].meta.title, "Bridge refactor plan");
        assert_eq!(hits[0].match_count, 0, "a title-only hit has no body match");
        assert_eq!(hits[0].snippet, None, "and therefore no snippet");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn search_is_case_insensitive_in_titles_and_bodies() {
        let root = temp_root("search-case");
        save(
            &root,
            &thread_with_body("search-3", "Cycling notes", 5, "Ride to the Vistula"),
        )
        .unwrap();

        assert_eq!(search(&root, "CYCLING").unwrap().len(), 1, "title folded");
        let body_hits = search(&root, "vistula").unwrap();
        assert_eq!(body_hits.len(), 1, "body folded");
        assert_eq!(body_hits[0].match_count, 1);
        assert_eq!(search(&root, "VISTULA").unwrap()[0].match_count, 1);
        assert!(
            search(&root, "kubernetes").unwrap().is_empty(),
            "a miss is a miss"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn search_counts_every_body_match_of_one_thread() {
        let root = temp_root("search-count");
        save(
            &root,
            &thread_with_body("search-4", "Counting", 5, "match one match two match"),
        )
        .unwrap();

        let hits = search(&root, "match").unwrap();
        assert_eq!(hits.len(), 1, "one thread, one hit");
        assert_eq!(hits[0].match_count, 3, "every occurrence counts");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn search_skips_a_malformed_snapshot_without_aborting() {
        let root = temp_root("search-corrupt");
        save(
            &root,
            &thread_with_body("search-5", "Alpha target", 10, "unrelated body"),
        )
        .unwrap();
        std::fs::write(threads_dir(&root).join("broken.json"), "{not json").unwrap();
        std::fs::write(threads_dir(&root).join("notes.txt"), "alpha but not json").unwrap();

        let hits = search(&root, "alpha").unwrap();
        assert_eq!(hits.len(), 1, "the good thread still answers");
        assert_eq!(hits[0].meta.id, "search-5");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn search_orders_hits_newest_first_and_reuses_the_list_tiebreak() {
        let root = temp_root("search-order");
        save(
            &root,
            &thread_with_body("older", "needle older", 10, "body"),
        )
        .unwrap();
        save(
            &root,
            &thread_with_body("newer", "needle newer", 20, "body"),
        )
        .unwrap();
        save(&root, &thread_with_body("same-a", "needle a", 20, "body")).unwrap();
        save(&root, &thread_with_body("same-b", "needle b", 20, "body")).unwrap();

        let hits = search(&root, "needle").unwrap();
        let ids: Vec<&str> = hits.iter().map(|h| h.meta.id.as_str()).collect();
        assert_eq!(
            ids,
            ["newer", "same-a", "same-b", "older"],
            "newest first, id ascending as the tiebreak"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn search_caps_the_number_of_hits() {
        let root = temp_root("search-cap");
        for n in 0..SEARCH_LIMIT + 5 {
            save(
                &root,
                &thread_with_body(
                    &format!("cap-{n:03}"),
                    &format!("needle {n}"),
                    n as u64,
                    "body",
                ),
            )
            .unwrap();
        }

        let hits = search(&root, "needle").unwrap();
        assert_eq!(hits.len(), SEARCH_LIMIT, "the hit list is bounded");
        // Newest first: the highest updatedAt of the seeded set leads.
        assert_eq!(hits[0].meta.title, format!("needle {}", SEARCH_LIMIT + 4));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn search_with_an_empty_query_returns_nothing_and_touches_no_fs() {
        let root = temp_root("search-empty");
        assert!(search(&root, "").unwrap().is_empty());
        assert!(search(&root, "   \n\t ").unwrap().is_empty());
        assert!(
            !threads_dir(&root).exists(),
            "an empty query must not even read the threads directory"
        );

        save(
            &root,
            &thread_with_body("search-6", "anything", 1, "anything"),
        )
        .unwrap();
        assert!(
            search(&root, "").unwrap().is_empty(),
            "an empty query answers nothing even when matches exist"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn search_snippet_collapses_whitespace_and_caps_its_length() {
        let root = temp_root("search-snippet");
        save(
            &root,
            &thread_with_body(
                "search-7",
                "title",
                1,
                "first\n\n\tline   NEEDLE   second line\n\nend",
            ),
        )
        .unwrap();

        let hits = search(&root, "needle").unwrap();
        let snippet = hits[0].snippet.as_deref().unwrap();
        assert!(
            !snippet.contains('\n') && !snippet.contains('\t'),
            "whitespace is collapsed: {snippet:?}"
        );
        assert!(snippet.contains("line NEEDLE second line"), "{snippet:?}");

        let long = format!("{}NEEDLE{}", "a".repeat(400), "b".repeat(400));
        let root2 = temp_root("search-snippet-long");
        save(&root2, &thread_with_body("search-8", "title", 1, &long)).unwrap();
        let snippet = search(&root2, "needle").unwrap()[0]
            .snippet
            .clone()
            .unwrap();
        assert!(
            snippet.chars().count() <= SNIPPET_MAX_CHARS,
            "snippet is capped, got {} chars",
            snippet.chars().count()
        );
        assert!(
            snippet.starts_with('…') && snippet.ends_with('…'),
            "elided ends are marked: {snippet:?}"
        );
        assert!(snippet.contains("NEEDLE"), "{snippet:?}");
        std::fs::remove_dir_all(&root).unwrap();
        std::fs::remove_dir_all(&root2).unwrap();
    }

    /// A character whose lowercase expansion is several characters (U+0130 is
    /// `i` + a combining dot) must not shift the snippet off a character
    /// boundary: the origin map keeps the reported range on the original text.
    #[test]
    fn search_keeps_snippets_on_char_boundaries_across_lowercase_expansion() {
        let root = temp_root("search-unicode");
        save(
            &root,
            &thread_with_body("search-9", "title", 1, "İstanbul trip planning"),
        )
        .unwrap();

        let hits = search(&root, "stanbul").unwrap();
        assert_eq!(hits.len(), 1);
        let snippet = hits[0].snippet.as_deref().unwrap();
        assert!(
            snippet.contains("stanbul trip planning"),
            "snippet: {snippet}"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn stored_hit_wire_shape_is_camel_case() {
        let hit = ThreadHit {
            meta: sample_thread("shape-hit", "shape", 3).meta(),
            match_count: 2,
            snippet: Some("…match…".to_owned()),
        };
        let value = serde_json::to_value(&hit).unwrap();
        assert_eq!(value["matchCount"], json!(2));
        assert_eq!(value["snippet"], json!("…match…"));
        assert_eq!(value["id"], json!("shape-hit"));
        assert_eq!(value["updatedAt"], json!(3));
        assert_eq!(value["messageCount"], json!(2));
    }

    /// Thread carrying one group, for the group-store tests.
    fn thread_in_group(id: &str, title: &str, group: Option<&str>) -> StoredThread {
        let mut thread = sample_thread(id, title, 10);
        thread.group = group.map(str::to_owned);
        thread
    }

    #[test]
    fn groups_are_created_canonicalized_and_reload_clean() {
        let root = temp_root("groups-create");
        assert!(
            list_groups(&root).unwrap().is_empty(),
            "a missing groups file means no groups and needs no migration"
        );

        create_group(&root, "  Work  ").unwrap();
        create_group(&root, "Home").unwrap();
        let after_duplicate = create_group(&root, "work").unwrap();
        assert_eq!(
            after_duplicate,
            ["Home", "Work"],
            "trimmed, deduplicated case-insensitively, alphabetical"
        );

        // The list sits beside the thread snapshots, under the same root, and
        // a fresh read (the restart path) sees exactly the same value.
        assert_eq!(groups_path(&root).parent(), Some(root.as_path()));
        assert_eq!(list_groups(&root).unwrap(), after_duplicate);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn create_group_refuses_a_blank_name() {
        let root = temp_root("groups-blank");
        let err = create_group(&root, "   ").unwrap_err();
        assert!(
            matches!(err, StoreError::InvalidGroupName(_)),
            "got {err:?}"
        );
        assert!(
            !groups_path(&root).exists(),
            "a refused create writes nothing at all"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rename_group_refiles_its_threads_and_merges_into_an_existing_name() {
        let root = temp_root("groups-rename");
        save(&root, &thread_in_group("g1", "One", Some("Work"))).unwrap();
        save(&root, &thread_in_group("g2", "Two", Some("  work "))).unwrap();
        save(&root, &thread_in_group("g3", "Three", Some("Home"))).unwrap();
        save(&root, &thread_in_group("g4", "Four", None)).unwrap();
        create_group(&root, "Work").unwrap();
        create_group(&root, "Home").unwrap();

        // Renaming by a case variant renames every thread that used the name.
        let renamed = rename_group(&root, "WORK", "  Personal  ").unwrap();
        assert_eq!(renamed, ["Home", "Personal"]);
        assert_eq!(
            load(&root, "g1").unwrap().group.as_deref(),
            Some("Personal")
        );
        assert_eq!(
            load(&root, "g2").unwrap().group.as_deref(),
            Some("Personal"),
            "a thread whose group differed only by case joins the rename"
        );
        assert_eq!(load(&root, "g3").unwrap().group.as_deref(), Some("Home"));
        assert_eq!(load(&root, "g4").unwrap().group, None);
        assert_eq!(
            load(&root, "g1").unwrap().messages.len(),
            2,
            "only the group field changed, the chat data is untouched"
        );

        // Renaming into an existing name merges: one entry, one spelling.
        let merged = rename_group(&root, "Personal", "home").unwrap();
        assert_eq!(merged, ["Home"], "the existing spelling wins");
        assert_eq!(load(&root, "g1").unwrap().group.as_deref(), Some("Home"));
        assert_eq!(load(&root, "g2").unwrap().group.as_deref(), Some("Home"));
        assert_eq!(load(&root, "g3").unwrap().group.as_deref(), Some("Home"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rename_group_refuses_a_blank_target() {
        let root = temp_root("groups-rename-blank");
        create_group(&root, "Work").unwrap();
        let err = rename_group(&root, "Work", "  ").unwrap_err();
        assert!(
            matches!(err, StoreError::InvalidGroupName(_)),
            "got {err:?}"
        );
        assert_eq!(list_groups(&root).unwrap(), ["Work"]);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn delete_group_ungroups_its_threads_and_keeps_them() {
        let root = temp_root("groups-delete");
        save(&root, &thread_in_group("d1", "One", Some("Work"))).unwrap();
        save(&root, &thread_in_group("d2", "Two", Some("work"))).unwrap();
        save(&root, &thread_in_group("d3", "Three", Some("Home"))).unwrap();
        create_group(&root, "Work").unwrap();
        create_group(&root, "Home").unwrap();

        let remaining = delete_group(&root, "WORK").unwrap();
        assert_eq!(remaining, ["Home"]);

        let d1 = load(&root, "d1").unwrap();
        let d2 = load(&root, "d2").unwrap();
        assert_eq!(d1.group, None, "the group field is cleared");
        assert_eq!(d2.group, None, "a case variant is cleared too");
        assert_eq!(d1.messages.len(), 2, "the chat data stays");
        assert_eq!(d1.title, "One", "the snapshot is otherwise unchanged");
        assert_eq!(load(&root, "d3").unwrap().group.as_deref(), Some("Home"));
        assert_eq!(
            list(&root).unwrap().len(),
            3,
            "no thread file was deleted, every chat is still listed"
        );
        // Clearing drops the key from the snapshot entirely: absence is the
        // ungrouped state.
        let body = std::fs::read_to_string(thread_path(&root, "d1")).unwrap();
        assert!(!body.contains("group"), "cleared group is not serialized");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn deleting_an_empty_group_removes_it_and_touches_no_thread() {
        let root = temp_root("groups-delete-empty");
        save(&root, &thread_in_group("e1", "One", Some("Home"))).unwrap();
        create_group(&root, "Empty").unwrap();
        create_group(&root, "Home").unwrap();

        assert_eq!(delete_group(&root, "empty").unwrap(), ["Home"]);
        assert_eq!(list_groups(&root).unwrap(), ["Home"]);
        assert_eq!(load(&root, "e1").unwrap().group.as_deref(), Some("Home"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn regroup_threads_skips_a_corrupt_snapshot_without_aborting() {
        let root = temp_root("groups-corrupt");
        save(&root, &thread_in_group("c1", "One", Some("Work"))).unwrap();
        std::fs::write(threads_dir(&root).join("broken.json"), "{not json").unwrap();
        create_group(&root, "Work").unwrap();

        let remaining = delete_group(&root, "Work").unwrap();
        assert!(remaining.is_empty());
        assert_eq!(load(&root, "c1").unwrap().group, None);
        assert!(
            threads_dir(&root).join("broken.json").exists(),
            "an unreadable snapshot is reported and left in place"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn groups_wire_shape_is_a_camel_case_document() {
        let file = GroupsFile {
            groups: vec!["Work".to_owned(), "Home".to_owned()],
        };
        let value = serde_json::to_value(&file).unwrap();
        assert_eq!(value["groups"], json!(["Work", "Home"]));
        let parsed: GroupsFile = serde_json::from_str(r#"{"groups":["A"]}"#).unwrap();
        assert_eq!(parsed.groups, ["A"]);
        let legacy: GroupsFile = serde_json::from_str("{}").unwrap();
        assert!(legacy.groups.is_empty(), "a bare document reads as empty");
    }
}
