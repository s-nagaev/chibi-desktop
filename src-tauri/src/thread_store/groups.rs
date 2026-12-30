//! Persisted folder groups: the `groups.json` list and the re-filing of
//! thread snapshots when a group is renamed or deleted.

use std::io;
use std::path::{Path, PathBuf};

use super::io::{read_snapshot, write_atomic};
use super::threads::save;
use super::types::GroupsFile;
use super::{GROUPS_FILE, StoreError, threads_dir};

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
