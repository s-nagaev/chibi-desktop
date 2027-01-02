//! Installer ladder: rung applicability, per-rung commands, binary resolution
//! and the binary verification probe.

use std::path::{Path, PathBuf};

use super::{CommandSpec, Facts, InstallMode, PACKAGE, ProbeExec, PythonInfo, Rung};

/// Installer ladder, authoritative order. Applicability per rung:
/// 1. pipx, requires a working pipx probe
/// 2. App-owned venv, always available once a python exists
/// 3. `pip --user`, ONLY when the interpreter is not externally managed
/// 4. `--break-system-packages`, last resort, never silent
pub fn applicable_rungs(facts: &Facts) -> Vec<Rung> {
    if facts.python.is_none() {
        return Vec::new();
    }
    let mut rungs = Vec::new();
    if facts.pipx_ok {
        rungs.push(Rung::Pipx);
    }
    rungs.push(Rung::Venv);
    if !facts.externally_managed {
        rungs.push(Rung::PipUser);
    }
    rungs.push(Rung::BreakSystemPackages);
    rungs
}

/// First rung to offer to the user.
pub fn first_applicable_rung(facts: &Facts) -> Option<Rung> {
    applicable_rungs(facts).first().copied()
}

/// Next applicable rung after a failure, skipping inapplicable ones.
pub fn next_applicable_rung(current: Rung, facts: &Facts) -> Option<Rung> {
    let rungs = applicable_rungs(facts);
    let idx = rungs.iter().position(|r| *r == current)?;
    rungs.into_iter().nth(idx + 1)
}

/// Venv location: app-owned directory under the storage root.
pub fn venv_dir_for(root: &Path) -> PathBuf {
    root.join("venv")
}

/// Console script of the app-owned venv rung (`<venv>/bin/chibi`; the
/// Windows layout uses `Scripts/chibi.exe`).
pub fn venv_binary(venv_dir: &Path) -> PathBuf {
    if cfg!(windows) {
        venv_dir.join("Scripts").join("chibi.exe")
    } else {
        venv_dir.join("bin").join("chibi")
    }
}

fn venv_python(venv_dir: &Path) -> PathBuf {
    if cfg!(windows) {
        venv_dir.join("Scripts").join("python.exe")
    } else {
        venv_dir.join("bin").join("python")
    }
}

/// Build the commands for a rung in the given mode. Package name is always
/// `chibi-bot`. Only the pipx rung distinguishes the modes: `install`,
/// `pipx upgrade`, `pipx install --force`; every other rung installs. The
/// manager refuses non-install modes for those rungs before reaching here.
pub fn rung_commands(
    rung: Rung,
    mode: InstallMode,
    python: &PythonInfo,
    venv_dir: &Path,
) -> Vec<CommandSpec> {
    match rung {
        Rung::Pipx => vec![CommandSpec {
            program: "pipx".to_owned(),
            args: match mode {
                InstallMode::Install => vec![
                    "install".to_owned(),
                    "--python".to_owned(),
                    python.program.clone(),
                    PACKAGE.to_owned(),
                ],
                // `pipx upgrade` accepts `--python` (ignored without
                // `--install`); it is kept so every pipx command pins the
                // probed interpreter exactly like the install rung.
                InstallMode::Upgrade => vec![
                    "upgrade".to_owned(),
                    "--python".to_owned(),
                    python.program.clone(),
                    PACKAGE.to_owned(),
                ],
                InstallMode::Reinstall => vec![
                    "install".to_owned(),
                    "--force".to_owned(),
                    "--python".to_owned(),
                    python.program.clone(),
                    PACKAGE.to_owned(),
                ],
            },
        }],
        Rung::Venv => vec![
            CommandSpec {
                program: python.program.clone(),
                args: {
                    let mut a = python.prefix_args.clone();
                    a.extend([
                        "-m".to_owned(),
                        "venv".to_owned(),
                        venv_dir.display().to_string(),
                    ]);
                    a
                },
            },
            CommandSpec {
                program: venv_python(venv_dir).display().to_string(),
                args: vec![
                    "-m".to_owned(),
                    "pip".to_owned(),
                    "install".to_owned(),
                    PACKAGE.to_owned(),
                ],
            },
        ],
        Rung::PipUser => vec![CommandSpec {
            program: python.program.clone(),
            args: {
                let mut a = python.prefix_args.clone();
                a.extend([
                    "-m".to_owned(),
                    "pip".to_owned(),
                    "install".to_owned(),
                    "--user".to_owned(),
                    PACKAGE.to_owned(),
                ]);
                a
            },
        }],
        Rung::BreakSystemPackages => vec![CommandSpec {
            program: python.program.clone(),
            args: {
                let mut a = python.prefix_args.clone();
                a.extend([
                    "-m".to_owned(),
                    "pip".to_owned(),
                    "install".to_owned(),
                    "--user".to_owned(),
                    "--break-system-packages".to_owned(),
                    PACKAGE.to_owned(),
                ]);
                a
            },
        }],
    }
}

/// Resolve the installed `chibi` binary from the interpreter/pipx at runtime.
/// Never hardcodes bin-dir literals beyond the venv fallback.
pub async fn resolve_installed_binary(
    exec: &dyn ProbeExec,
    rung: Rung,
    facts: &Facts,
    venv_dir: &Path,
) -> Option<PathBuf> {
    let binary_name = if cfg!(windows) { "chibi.exe" } else { "chibi" };
    match rung {
        Rung::Pipx => {
            let dir = facts.pipx_bin_dir.clone().or_else(|| {
                std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/bin"))
            })?;
            Some(dir.join(binary_name))
        }
        Rung::Venv => {
            let vp = venv_python(venv_dir);
            let args = vec!["-c".to_owned(), scripts_code(false)];
            if let Some(out) = exec.run(&vp.display().to_string(), &args).await {
                if out.success {
                    let dir = PathBuf::from(out.stdout.trim());
                    if dir.is_absolute() {
                        return Some(dir.join(binary_name));
                    }
                }
            }
            Some(venv_binary(venv_dir))
        }
        Rung::PipUser | Rung::BreakSystemPackages => {
            let py = facts.python.as_ref()?;
            let mut args = py.prefix_args.clone();
            args.push("-c".to_owned());
            args.push(scripts_code(true));
            if let Some(out) = exec.run(&py.program, &args).await {
                if out.success {
                    let dir = PathBuf::from(out.stdout.trim());
                    if dir.is_absolute() {
                        return Some(dir.join(binary_name));
                    }
                }
            }
            std::env::var_os("HOME")
                .map(|h| PathBuf::from(h).join(".local/bin"))
                .map(|d| d.join(binary_name))
        }
    }
}

fn scripts_code(posix_user: bool) -> String {
    if posix_user {
        "import sysconfig;print(sysconfig.get_path('scripts','posix_user'))".to_owned()
    } else {
        "import sysconfig;print(sysconfig.get_path('scripts'))".to_owned()
    }
}

/// Success criterion: the resolved binary runs `stdio --help` and exits 0.
/// Exit code of the install child alone is never sufficient.
pub async fn verify_binary(exec: &dyn ProbeExec, binary: &Path) -> bool {
    match exec
        .run(
            &binary.display().to_string(),
            &["stdio".to_owned(), "--help".to_owned()],
        )
        .await
    {
        Some(out) => out.success,
        None => false,
    }
}
