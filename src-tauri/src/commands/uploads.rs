//! Upload staging commands: the thread-scoped uploads directory, the staged
//! copy, the describe-copy writer and the discard cleanup.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::bridge::wire_thread_id;

use super::attachments::backend_attachment_root;
use super::{CmdError, codes};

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
