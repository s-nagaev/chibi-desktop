//! Per-thread snapshot operations: list, load, save and delete.

use std::io;
use std::path::Path;

use super::io::{read_snapshot, validate_id, write_atomic};
use super::types::StoredThread;
use super::{StoreError, ThreadMeta, thread_path, threads_dir};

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
