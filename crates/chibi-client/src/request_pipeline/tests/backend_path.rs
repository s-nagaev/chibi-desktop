use std::path::{Path, PathBuf};

use super::super::backend_path::{
    BACKEND_PROGRAM_NAME, backend_candidate_dirs, real_backend_argv, real_backend_spawn_at,
    resolve_backend_program,
};

use std::ffi::OsString;

/// The real-backend spawn command line is `<program> stdio --tui`:
/// both the initial spawn and a reconnect build their argv from
/// [`real_backend_argv`], so one tail assertion pins both paths. The
/// program itself comes from the documented resolution order (tested
/// separately below); the tail is the frozen contract.
#[test]
fn real_backend_spawn_argv_is_exactly_chibi_stdio_tui() {
    let argv = real_backend_argv();
    assert_eq!(
        &argv[1..],
        &[
            std::ffi::OsString::from("stdio"),
            std::ffi::OsString::from("--tui"),
        ]
    );
}

/// Resolution order for the spawned program: explicit
/// `CHIBI_BACKEND_BIN` wins over the persisted install path, which wins
/// over the bare PATH lookup. An empty env value is treated as unset.
#[test]
fn backend_program_resolution_prefers_env_then_persisted_then_path() {
    let env = std::ffi::OsStr::new("/explicit/chibi");
    let persisted = std::path::Path::new("/persisted/chibi");
    assert_eq!(
        resolve_backend_program(Some(env), Some(persisted)),
        std::ffi::OsString::from("/explicit/chibi"),
        "env override wins"
    );
    assert_eq!(
        resolve_backend_program(None, Some(persisted)),
        std::ffi::OsString::from("/persisted/chibi"),
        "persisted path wins over PATH"
    );
    assert_eq!(
        resolve_backend_program(None, None),
        std::ffi::OsString::from("chibi"),
        "plain PATH fallback"
    );
    assert_eq!(
        resolve_backend_program(Some(std::ffi::OsStr::new("")), Some(persisted)),
        std::ffi::OsString::from("/persisted/chibi"),
        "empty env value counts as unset"
    );
}

/// A throwaway directory for the discovery tests, so no test touches the
/// process environment or a real install.
fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "chibi-desktop-spawn-test-{tag}-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// An executable file named `chibi` inside `dir` (mode 0o755 on Unix, so
/// the execute-bit gate accepts it).
fn write_executable_chibi(dir: &Path) -> PathBuf {
    let bin = dir.join(BACKEND_PROGRAM_NAME);
    std::fs::write(&bin, "#!/bin/sh\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    bin
}

/// The bare `chibi` fallback is resolved to the absolute path of the first
/// executable candidate: the standard install directories the fix appends
/// are searched exactly like the `PATH` entries, so a GUI-launched app
/// (minimal `PATH`) spawns the binary by full path instead of a bare name
/// the OS cannot resolve. A miss stays a miss.
#[test]
fn bare_chibi_is_resolved_to_the_first_executable_candidate() {
    let first = temp_dir("discover-first");
    let second = temp_dir("discover-second");
    let first_bin = write_executable_chibi(&first);
    let _second_bin = write_executable_chibi(&second);

    let spawn = real_backend_spawn_at(None, None, &[first.clone(), second.clone()]);
    assert_eq!(spawn.discovered, Some(first_bin.clone()));
    assert_eq!(
        spawn.argv[0],
        first_bin.clone().into_os_string(),
        "the spawn uses the absolute path, not the bare name"
    );
    assert_eq!(
        &spawn.argv[1..],
        &[OsString::from("stdio"), OsString::from("--tui")]
    );

    let empty = temp_dir("discover-empty");
    let missed = real_backend_spawn_at(None, None, std::slice::from_ref(&empty));
    assert_eq!(missed.discovered, None, "a miss is not a guess");
    assert_eq!(
        missed.argv[0],
        OsString::from(BACKEND_PROGRAM_NAME),
        "no candidate: the bare name is left to the OS lookup"
    );

    std::fs::remove_dir_all(first).unwrap();
    std::fs::remove_dir_all(second).unwrap();
    std::fs::remove_dir_all(empty).unwrap();
}

/// The search accepts only a real program: a directory named `chibi` and a
/// non-executable file named `chibi` are both skipped in favour of a later
/// executable, exactly like the OS's own `PATH` lookup. The pipx shim case
/// (a symlink to the venv binary) is covered by `is_executable_file`
/// following symlinks.
#[cfg(unix)]
#[test]
fn a_directory_or_non_executable_chibi_is_not_a_candidate() {
    use std::os::unix::fs::PermissionsExt;

    let dir_as_name = temp_dir("candidate-dir");
    std::fs::create_dir_all(dir_as_name.join(BACKEND_PROGRAM_NAME)).unwrap();

    let flat = temp_dir("candidate-flat");
    let not_executable = flat.join(BACKEND_PROGRAM_NAME);
    std::fs::write(&not_executable, "data").unwrap();
    std::fs::set_permissions(&not_executable, std::fs::Permissions::from_mode(0o644)).unwrap();

    let real = temp_dir("candidate-real");
    let real_bin = write_executable_chibi(&real);

    let spawn = real_backend_spawn_at(
        None,
        None,
        &[dir_as_name.clone(), flat.clone(), real.clone()],
    );
    assert_eq!(spawn.discovered, Some(real_bin));

    std::fs::remove_dir_all(dir_as_name).unwrap();
    std::fs::remove_dir_all(flat).unwrap();
    std::fs::remove_dir_all(real).unwrap();
}

/// The search never fires for a program that is already durable: an
/// explicit `CHIBI_BACKEND_BIN` and a persisted store path are taken
/// verbatim, so the search can never override either and nothing durable is
/// rewritten from a guess. An empty env value counts as unset, so it still
/// falls through to the search.
#[test]
fn explicit_or_persisted_program_is_never_rediscovered() {
    let dir = temp_dir("no-rediscover");
    let bin = write_executable_chibi(&dir);
    let candidates = std::slice::from_ref(&dir);

    let explicit = real_backend_spawn_at(
        Some(std::ffi::OsStr::new("/explicit/chibi")),
        None,
        candidates,
    );
    assert_eq!(explicit.argv[0], OsString::from("/explicit/chibi"));
    assert_eq!(
        explicit.discovered, None,
        "an override needs no persistence"
    );

    let persisted = Path::new("/persisted/chibi");
    let from_store = real_backend_spawn_at(None, Some(persisted), candidates);
    assert_eq!(from_store.argv[0], OsString::from("/persisted/chibi"));
    assert_eq!(
        from_store.discovered, None,
        "an already persisted path needs no persistence"
    );

    let empty_env = real_backend_spawn_at(Some(std::ffi::OsStr::new("")), None, candidates);
    assert_eq!(
        empty_env.discovered,
        Some(bin),
        "an empty override counts as unset and falls through to the search"
    );

    std::fs::remove_dir_all(dir).unwrap();
}

/// The standard install directories the fix appends are part of the
/// production candidate list, after the spawn's extra bin dirs and the
/// client's own `PATH` entries. Asserted on the Unix well-known absolutes
/// (machine-independent), with the `HOME`-derived `~/.local/bin` checked
/// only when `HOME` is set.
#[test]
fn candidate_dirs_append_the_standard_install_locations() {
    let extra = PathBuf::from("/extra/bin");
    let dirs = backend_candidate_dirs(
        std::slice::from_ref(&extra),
        Some(std::ffi::OsStr::new("/usr/bin:/bin")),
    );
    assert_eq!(dirs.first(), Some(&extra), "extra bin dirs come first");
    let has = |p: PathBuf| dirs.contains(&p);
    assert!(
        has(PathBuf::from("/usr/bin")),
        "PATH entries are searched: {dirs:?}"
    );
    #[cfg(unix)]
    {
        assert!(
            has(PathBuf::from("/usr/local/bin")),
            "system install dir is searched: {dirs:?}"
        );
        assert!(
            has(PathBuf::from("/opt/homebrew/bin")),
            "Apple-silicon Homebrew is searched: {dirs:?}"
        );
        if let Some(home) = std::env::var_os("HOME") {
            assert!(
                has(PathBuf::from(home).join(".local/bin")),
                "pipx ~/.local/bin is searched: {dirs:?}"
            );
        }
    }
}

/// Regression (a GUI launch lost a backend only the shell `PATH` could
/// find): the absolute path a verified spawn discovered survives a store
/// round trip, and the next resolution uses it verbatim instead of the
/// search the GUI environment cannot satisfy.
#[test]
fn a_discovered_path_survives_the_store_round_trip_into_the_next_launch() {
    let root = temp_dir("round-trip-store");
    let bin_dir = temp_dir("round-trip-bin");
    let bin = write_executable_chibi(&bin_dir);

    // Launch 1: a rich candidate list finds the binary; the spawn reports
    // the absolute path so the pipeline can persist it after the handshake.
    let first = real_backend_spawn_at(None, None, std::slice::from_ref(&bin_dir));
    let discovered = first.discovered.expect("the search finds the binary");
    assert_eq!(discovered, bin);
    assert_eq!(first.argv[0], bin.clone().into_os_string());
    crate::backend_store::save_backend_path_at(&root, &discovered).unwrap();

    // Launch 2: the same store but a GUI-like minimal candidate list. The
    // persisted path answers, so the search is never consulted again.
    let persisted = crate::backend_store::load_backend_path_at(&root);
    let second = real_backend_spawn_at(
        None,
        persisted.as_deref(),
        &[PathBuf::from("/usr/bin"), PathBuf::from("/bin")],
    );
    assert_eq!(second.argv[0], bin.clone().into_os_string());
    assert_eq!(
        &second.argv[1..],
        &[OsString::from("stdio"), OsString::from("--tui")]
    );
    assert_eq!(
        second.discovered, None,
        "a persisted resolution is not rewritten"
    );

    std::fs::remove_dir_all(root).unwrap();
    std::fs::remove_dir_all(bin_dir).unwrap();
}
