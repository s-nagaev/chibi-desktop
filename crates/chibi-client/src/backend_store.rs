//! Desktop-owned store for the installed backend binary path.
//!
//! When the installer installs `chibi-bot` itself (pipx / app venv /
//! `pip --user`), the resulting binary usually lands in a directory that is
//! NOT on the app's `PATH` (`~/.local/bin`, an interpreter-specific user
//! scripts dir, a private venv). The spawn path must therefore be able to
//! find the binary again on the next launch, without the user exporting
//! `CHIBI_BACKEND_BIN` by hand.
//!
//! Writers: the installer, the app setting `backendBin`, and the request
//! pipeline after a handshake verified a `chibi` that the standard install
//! directory search had found. The last one covers the launch-context case: a
//! binary that is reachable only through the launching environment (an
//! interactive shell's `PATH`) would be lost on the next launch, because a GUI
//! launch inherits only the system `PATH`. Persisting the verified absolute
//! path makes the binary discoverable from any launch context.
//!
//! The store is one small JSON document under the desktop data root
//! (`<data>/chibi-desktop/backend.json`, `CHIBI_DESKTOP_HOME` override). It
//! holds exactly one non-secret key: the absolute path of the verified
//! backend binary. I/O failures degrade: save failures are non-fatal, an
//! unreadable/corrupt file reads as "no persisted path" (the onboarding flow
//! then simply applies again).
//!
//! Desktop adaptation (design-doc section 2.2): chibi-tui wrote to
//! `<data>/chibi-tui/backend.json`. This crate reads its own desktop root
//! first; when that store is absent, it also probes the TUI's store (read
//! only), so an existing TUI install is detected without reinstalling.
//! Writes always go to the desktop root.
//!
//! The persisted path is NOT `CHIBI_BACKEND_BIN`: the env var stays the
//! user's explicit escape hatch; the store only feeds the spawn resolution
//! order (`CHIBI_BACKEND_BIN` → persisted path → standard install directory
//! search); see [`crate::request_pipeline`].

use std::io;
use std::path::{Path, PathBuf};

/// The single persisted key: absolute path of the verified backend binary.
#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct StoreDoc {
    backend_path: String,
}

/// Storage root: `CHIBI_DESKTOP_HOME` override → platform data dir → local
/// fallback. Mirrors chibi-tui's `resolve_root` with the desktop product
/// directory substituted.
pub fn resolve_root() -> PathBuf {
    if let Ok(home) = std::env::var("CHIBI_DESKTOP_HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home);
        }
    }
    dirs::data_dir()
        .map(|p| p.join("chibi-desktop"))
        .unwrap_or_else(|| PathBuf::from(".chibi-desktop"))
}

/// The TUI's store root (read-only probe target, design-doc section 2.2):
/// `<data>/chibi-tui`, with the TUI's own `CHIBI_TUI_HOME` override honored
/// so a redirected TUI install is found too.
fn tui_root() -> PathBuf {
    if let Ok(home) = std::env::var("CHIBI_TUI_HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home);
        }
    }
    dirs::data_dir()
        .map(|p| p.join("chibi-tui"))
        .unwrap_or_else(|| PathBuf::from(".chibi-tui"))
}

/// Store document path under an explicit root (test seam: keeps tests off
/// process env).
pub fn store_path(root: &Path) -> PathBuf {
    root.join("backend.json")
}

/// Read the persisted binary path from an explicit root. `None` on missing,
/// unreadable, corrupt, or empty entries, never an error.
pub fn load_backend_path_at(root: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(store_path(root)).ok()?;
    let doc: StoreDoc = serde_json::from_str(&text).ok()?;
    let path = PathBuf::from(doc.backend_path);
    (!path.as_os_str().is_empty()).then_some(path)
}

/// Persist the binary path under an explicit root. Atomic-ish: temp file +
/// rename, mirroring the history snapshot discipline.
pub fn save_backend_path_at(root: &Path, path: &Path) -> io::Result<()> {
    std::fs::create_dir_all(root)?;
    let doc = StoreDoc {
        backend_path: path.display().to_string(),
    };
    let body = serde_json::to_string_pretty(&doc).unwrap_or_else(|_| "{}".to_owned());
    let target = store_path(root);
    let tmp = root.join("backend.json.tmp");
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, target)
}

/// Pure read resolution over two explicit roots (test seam for the
/// first-launch TUI probe): the desktop store wins; when it is absent, the
/// TUI store is consulted read-only. Never writes.
pub(crate) fn load_with_tui_probe(desktop_root: &Path, tui_root: &Path) -> Option<PathBuf> {
    load_backend_path_at(desktop_root).or_else(|| load_backend_path_at(tui_root))
}

/// Read the persisted binary path from the default root. Desktop first-run
/// detection (design-doc section 2.2): when the desktop store is absent, the
/// TUI's store is probed so an existing TUI install carries over without a
/// reinstall.
pub fn load_backend_path() -> Option<PathBuf> {
    load_with_tui_probe(&resolve_root(), &tui_root())
}

/// Persist the binary path under the default root. Always the DESKTOP root:
/// the TUI's store is never written. Best-effort: a failed save must never
/// take down the installer; the session still works (the binary path was
/// just resolved in memory); only the NEXT launch loses the shortcut and
/// sees the onboarding flow again.
pub fn save_backend_path(path: &Path) {
    let _ = save_backend_path_at(&resolve_root(), path);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "chibi-desktop-store-test-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn round_trips_the_backend_path() {
        let root = temp_root("roundtrip");
        assert_eq!(load_backend_path_at(&root), None, "no file yet");
        let bin = root.join("tools").join("chibi");
        save_backend_path_at(&root, &bin).unwrap();
        assert_eq!(load_backend_path_at(&root), Some(bin));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn corrupt_or_empty_store_reads_as_no_path() {
        let root = temp_root("corrupt");
        std::fs::write(store_path(&root), "not json at all").unwrap();
        assert_eq!(load_backend_path_at(&root), None);
        std::fs::write(store_path(&root), r#"{"backend_path": ""}"#).unwrap();
        assert_eq!(load_backend_path_at(&root), None, "empty path is no path");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn overwrite_replaces_the_previous_entry() {
        let root = temp_root("overwrite");
        save_backend_path_at(&root, Path::new("/old/chibi")).unwrap();
        save_backend_path_at(&root, Path::new("/new/chibi")).unwrap();
        assert_eq!(
            load_backend_path_at(&root),
            Some(PathBuf::from("/new/chibi"))
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// First-run TUI detection (design-doc section 2.2): with no desktop
    /// store, the TUI's persisted path is used; once the desktop store
    /// exists it wins; and a desktop save never touches the TUI root.
    #[test]
    fn desktop_store_wins_but_tui_store_is_probed_when_absent() {
        let desktop = temp_root("probe-desktop");
        let tui = temp_root("probe-tui");

        // No store anywhere: no path.
        assert_eq!(load_with_tui_probe(&desktop, &tui), None);

        // TUI-only install (no desktop store): the TUI path carries over.
        let tui_bin = tui.join("from-tui").join("chibi");
        save_backend_path_at(&tui, &tui_bin).unwrap();
        assert_eq!(load_with_tui_probe(&desktop, &tui), Some(tui_bin));

        // Desktop store present: it wins over the TUI path.
        let desktop_bin = desktop.join("from-desktop").join("chibi");
        save_backend_path_at(&desktop, &desktop_bin).unwrap();
        assert_eq!(load_with_tui_probe(&desktop, &tui), Some(desktop_bin));

        // Saving to the desktop root never writes a TUI store file: the
        // TUI store keeps pointing at the old binary.
        assert_eq!(
            load_backend_path_at(&tui),
            Some(tui.join("from-tui").join("chibi")),
            "the TUI store is read-only"
        );

        std::fs::remove_dir_all(&desktop).unwrap();
        std::fs::remove_dir_all(&tui).unwrap();
    }

    /// A corrupt or empty TUI store must degrade exactly like a missing one:
    /// the probe reads as "no path", never as an error.
    #[test]
    fn corrupt_tui_store_probes_as_no_path() {
        let desktop = temp_root("corrupt-tui-desktop");
        let tui = temp_root("corrupt-tui-tui");
        std::fs::write(store_path(&tui), "not json at all").unwrap();
        assert_eq!(load_with_tui_probe(&desktop, &tui), None);
        std::fs::remove_dir_all(&desktop).unwrap();
        std::fs::remove_dir_all(&tui).unwrap();
    }
}
