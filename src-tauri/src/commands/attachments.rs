//! Media attachment commands: storage root, history, download, the pickers,
//! filename sniffing and the asset URI builder.

use std::path::{Path, PathBuf};

use chibi_client::backend_settings;
use tauri::State;

use crate::bridge::AttachmentWire;

use super::wire::DownloadedAttachment;
use super::{AppState, CmdError, codes};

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
pub(crate) fn same_inode(source: &Path, destination: &Path) -> bool {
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
