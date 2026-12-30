//! Low-level snapshot I/O: id validation, snapshot parsing, atomic writes and
//! temp-file naming, shared by the thread and group operations.

use std::io;
use std::path::{Path, PathBuf};

use super::types::StoredThread;
use super::{StoreError, is_valid_thread_id};

pub(super) fn validate_id(thread_id: &str) -> Result<&str, StoreError> {
    let id = thread_id.trim();
    if !is_valid_thread_id(id) {
        return Err(StoreError::InvalidId(thread_id.to_owned()));
    }
    Ok(id)
}

pub(super) fn read_snapshot(path: &Path) -> Result<StoredThread, StoreError> {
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
pub(super) fn temp_path(dir: &Path, file_name: &str) -> PathBuf {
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
