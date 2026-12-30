//! File-pane view commands: the allowlisted read/save path plus the native
//! save picker they pair with (splitview_file_access).

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use tauri::State;

use super::attachments::default_save_directory;
use super::wire::{DownloadedAttachment, ViewFileRead};
use super::{AppState, CmdError, codes};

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

/// Register one user-chosen path for viewing: canonicalize it (a missing path
/// is `not_found`) and insert the canonical form into the allowlist. The
/// allowlist only ever holds canonical paths, so every later membership check
/// compares like with like.
pub(crate) fn allow_view_path(
    allowlist: &mut HashSet<PathBuf>,
    path: &Path,
) -> Result<PathBuf, CmdError> {
    let canonical = path
        .canonicalize()
        .map_err(|e| CmdError::new(codes::NOT_FOUND, format!("file not found: {e}")))?;
    allowlist.insert(canonical.clone());
    Ok(canonical)
}

/// The read-time allowlist gate: re-canonicalize the incoming path and require
/// membership in the allowlist. A path that vanished is `not_found`; a path
/// that now resolves elsewhere (a swapped symlink) or was never approved is
/// `invalid_value`. The canonical form is what gets read.
pub(crate) fn canonical_allowed_path(
    allowlist: &HashSet<PathBuf>,
    path: &Path,
) -> Result<PathBuf, CmdError> {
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
