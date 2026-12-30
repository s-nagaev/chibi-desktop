use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use super::doc::SettingsDoc;
use super::registry::TEMPLATE_ONLY_FORCED_DEFAULTS;
use super::{FileMeta, SettingsError};

// Template generation (missing-file path)

/// Vendored canonical copy of the backend template (`DEFAULT_CONFIG` body of
/// `chibi/config_generator.py`, with the f-string placeholders intact).
/// Provenance (source branch + commit) is recorded in the fixture header,
/// which generation strips. Never edit the body here: fix upstream, re-copy.
pub const VENDORED_TEMPLATE: &str = include_str!("../backend_settings_vendored_template");

pub(super) fn strip_provenance_header(template: &str) -> &str {
    const BODY_START: &str = "\n# Chibi Agent Configuration File\n";
    if template.starts_with(&BODY_START[1..]) {
        return template;
    }
    match template.find(BODY_START) {
        Some(idx) => &template[idx + 1..],
        None => template,
    }
}

/// Literal `~/chibi-bot` base directory; the backend hardcodes it (no XDG).
pub fn settings_base_dir() -> Result<PathBuf, SettingsError> {
    dirs::home_dir()
        .map(|home| home.join("chibi-bot"))
        .ok_or(SettingsError::NoHomeDir)
}

/// Path of the backend settings file: `~/chibi-bot/settings` (no extension).
pub fn settings_path() -> Result<PathBuf, SettingsError> {
    Ok(settings_base_dir()?.join("settings"))
}

/// Create the sibling directory structure the backend generator creates
/// (`chibi-bot/{data,skills,home}`), mirroring `config_generator.py:551-557`.
pub fn ensure_chibi_bot_dirs(base: &Path) -> std::io::Result<()> {
    for dir in [
        base.to_path_buf(),
        base.join("data"),
        base.join("skills"),
        base.join("home"),
    ] {
        fs::create_dir_all(dir)?;
    }
    Ok(())
}

/// Render the generated settings file body: interpolate the four path
/// placeholders (LOCAL_DATA_PATH, HOME_DIR, WORKING_DIR, SKILLS_DIR; note the
/// template uses the HOME_DIR placeholder for WORKING_DIR too, mirrored
/// verbatim) and force the three defaults to `true` in the generated output
/// only (FILESYSTEM_ACCESS, ENABLE_MCP_STDIO, ENABLE_INFINITE_CONTEXT).
pub fn generate_settings_text(base: &Path) -> String {
    let template = strip_provenance_header(VENDORED_TEMPLATE);
    let interpolated = template
        .replace(
            "{DATA_DIR.absolute()}",
            &base.join("data").display().to_string(),
        )
        .replace(
            "{HOME_DIR.absolute()}",
            &base.join("home").display().to_string(),
        )
        .replace(
            "{SKILLS_DIR.absolute()}",
            &base.join("skills").display().to_string(),
        );
    let mut doc = SettingsDoc::parse(&interpolated);
    let mut forced: Vec<(&str, &str)> =
        vec![("FILESYSTEM_ACCESS", "true"), ("ENABLE_MCP_STDIO", "true")];
    forced.extend(TEMPLATE_ONLY_FORCED_DEFAULTS.iter().copied());
    for (key, value) in forced {
        doc.set_key(key, value, None, None);
    }
    doc.render()
}

/// Write the generated settings file (atomically, mode 0600 on Unix) when the
/// file does not exist yet, creating the sibling directories. Returns `true`
/// when the file was written, `false` when it already existed.
pub fn write_generated_settings(path: &Path) -> std::io::Result<bool> {
    if path.exists() {
        return Ok(false);
    }
    let base = path.parent().unwrap_or_else(|| Path::new("/"));
    ensure_chibi_bot_dirs(base)?;
    let text = generate_settings_text(base);
    save_settings(&SettingsDoc::parse(&text), path, None)
        .map_err(|e| std::io::Error::other(e.to_string()))?;
    Ok(true)
}

// Atomic write pipeline

/// File fingerprint captured on load.
pub fn stat_settings(path: &Path) -> std::io::Result<Option<FileMeta>> {
    match fs::metadata(path) {
        Ok(meta) => Ok(Some(FileMeta {
            mtime: meta.modified()?,
            len: meta.len(),
        })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Load and parse the settings file, capturing the external-change guard.
pub fn load_settings(path: &Path) -> Result<(SettingsDoc, FileMeta), SettingsError> {
    let bytes = fs::read(path)?;
    let meta = stat_settings(path)?.ok_or_else(|| {
        SettingsError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "file vanished",
        ))
    })?;
    let text = String::from_utf8(bytes).map_err(|_| SettingsError::NotUtf8)?;
    Ok((SettingsDoc::parse(&text), meta))
}

/// Atomic save: write `settings.tmp` in the same directory → fsync → copy the
/// current file to `settings.bak` → rename → chmod 600 (Unix; documented no-op
/// on Windows, which uses ACLs instead of mode bits) → re-stat. When `guard`
/// is `Some`, the save refuses with [`SettingsError::ChangedOnDisk`] if the
/// file's mtime/len changed since load; pass `None` to overwrite anyway (the
/// UI maps the error to reload/overwrite/cancel).
pub fn save_settings(
    doc: &SettingsDoc,
    path: &Path,
    guard: Option<FileMeta>,
) -> Result<FileMeta, SettingsError> {
    if let Some(expected) = guard {
        if let Some(current) = stat_settings(path)? {
            if current != expected {
                return Err(SettingsError::ChangedOnDisk);
            }
        }
    }
    let dir = path.parent().ok_or_else(|| {
        SettingsError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "settings path has no parent directory",
        ))
    })?;
    let tmp = dir.join("settings.tmp");
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(doc.render().as_bytes())?;
        f.sync_all()?;
    }
    if path.exists() {
        let backup = dir.join("settings.bak");
        fs::copy(path, &backup)?;
    }
    fs::rename(&tmp, path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(windows)]
    {
        // chmod 600 is a no-op on Windows: mode bits do not exist there;
        // NTFS ACLs govern access and are intentionally not managed here.
    }
    stat_settings(path)?.ok_or_else(|| {
        SettingsError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "settings file vanished right after save",
        ))
    })
}
