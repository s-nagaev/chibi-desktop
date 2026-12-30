use std::path::{Path, PathBuf};

use crate::backend_install::{TargetOs, search_dirs};

/// Backend program resolution order for the real spawn: explicit
/// `CHIBI_BACKEND_BIN` → persisted install path (`backend_store`, written by
/// the setup screen's installer and by a verified spawn of a discovered
/// `chibi`) → plain `chibi` to be looked up. Pure helper so the order itself
/// is unit-testable without touching process env or the store; the bare
/// fallback is turned into an absolute path by [`real_backend_spawn_at`].
pub(super) fn resolve_backend_program(
    env_override: Option<&std::ffi::OsStr>,
    persisted: Option<&std::path::Path>,
) -> std::ffi::OsString {
    if let Some(v) = env_override {
        if !v.is_empty() {
            return v.to_owned();
        }
    }
    if let Some(p) = persisted {
        return p.as_os_str().to_owned();
    }
    std::ffi::OsString::from(BACKEND_PROGRAM_NAME)
}

/// Name the backend is looked up under. Also the marker for "nothing was
/// resolved explicitly", the only case in which a directory search runs.
pub(super) const BACKEND_PROGRAM_NAME: &str = "chibi";

/// Is `path` a regular file the OS can execute? Symlinks are followed (a pipx
/// shim is a symlink into its venv), so what matters is the target's execute
/// bit. Mirrors what the child's own `PATH` lookup accepts: a directory entry
/// or a non-executable file never wins. Off Unix a regular file is enough,
/// because the platform resolves the extension itself.
pub(super) fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = path.metadata() else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Directories searched for an installed `chibi` when neither
/// `CHIBI_BACKEND_BIN` nor a persisted path resolved, in order: the spawn's
/// `extra_path_dirs` (installer R1-A, the same list prepended to the child's
/// `PATH`), then the client's own `PATH` entries and the well-known install
/// locations. [`search_dirs`] supplies the last group (`/opt/homebrew/bin`,
/// `/usr/local/bin`, `$HOME/.local/bin`, `$HOME/.pyenv/shims` on Unix): a
/// GUI-launched macOS app inherits only `/usr/bin:/bin:/usr/sbin:/sbin`, so a
/// pipx or Homebrew install is otherwise invisible. Pure over its inputs.
pub(super) fn backend_candidate_dirs(
    extra_path_dirs: &[PathBuf],
    path_env: Option<&std::ffi::OsStr>,
) -> Vec<PathBuf> {
    extra_path_dirs
        .iter()
        .cloned()
        .chain(search_dirs(TargetOs::current(), path_env))
        .collect()
}

/// The first `chibi` inside `dirs` that is an executable regular file, in
/// order. `dirs` is already ordered by precedence ([`backend_candidate_dirs`]),
/// so the first hit is the winner.
pub(super) fn find_installed_backend(dirs: &[PathBuf]) -> Option<PathBuf> {
    dirs.iter()
        .map(|dir| dir.join(BACKEND_PROGRAM_NAME))
        .find(|candidate| is_executable_file(candidate))
}

/// One resolved real-backend spawn: the argv the child is started with, plus
/// the absolute path of the program when the bare `chibi` fallback was found
/// by the directory search.
pub(super) struct RealBackendSpawn {
    pub(super) argv: Vec<std::ffi::OsString>,
    /// `Some` only for the bare `chibi` fallback whose search found a file. An
    /// explicit `CHIBI_BACKEND_BIN` and a path already in the store are durable
    /// on their own, so there is nothing new to record for them and the search
    /// must not override either.
    pub(super) discovered: Option<PathBuf>,
}

/// [`real_backend_spawn`] over explicit inputs, so the resolution and the
/// search are testable without touching the process environment or the store.
/// `candidate_dirs` is searched only for the bare `chibi` fallback; an
/// override or a persisted path is spawned exactly as it was given.
pub(super) fn real_backend_spawn_at(
    env_override: Option<&std::ffi::OsStr>,
    persisted: Option<&Path>,
    candidate_dirs: &[PathBuf],
) -> RealBackendSpawn {
    let program = resolve_backend_program(env_override, persisted);
    let discovered = (program == std::ffi::OsStr::new(BACKEND_PROGRAM_NAME))
        .then(|| find_installed_backend(candidate_dirs))
        .flatten();
    let program = match &discovered {
        Some(path) => path.as_os_str().to_owned(),
        None => program,
    };
    RealBackendSpawn {
        argv: vec![program, "stdio".into(), "--tui".into()],
        discovered,
    }
}

/// Real-backend spawn resolution over the real process state:
/// `CHIBI_BACKEND_BIN` → persisted install path (R1-B) → a `chibi` found in
/// [`backend_candidate_dirs`], with that last win reported as `discovered` so
/// the caller can persist it once the handshake verified it.
pub(super) fn real_backend_spawn(extra_path_dirs: &[PathBuf]) -> RealBackendSpawn {
    let persisted = crate::backend_store::load_backend_path();
    let env_override = std::env::var_os("CHIBI_BACKEND_BIN");
    let path_env = std::env::var_os("PATH");
    let candidate_dirs = backend_candidate_dirs(extra_path_dirs, path_env.as_deref());
    real_backend_spawn_at(
        env_override.as_deref(),
        persisted.as_deref(),
        &candidate_dirs,
    )
}

/// Real-backend spawn argv: `<program> stdio --tui`, nothing else; the
/// workspace root travels inside request frames, never on the command line.
/// Shared by the initial spawn and reconnect so the two never diverge.
/// `<program>` follows [`real_backend_spawn`]: `CHIBI_BACKEND_BIN`, then the
/// persisted install path (R1-B), then a `chibi` discovered in the standard
/// install directories.
pub(super) fn real_backend_argv() -> Vec<std::ffi::OsString> {
    real_backend_spawn(&[]).argv
}
