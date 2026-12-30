//! Python discovery: candidate enumeration, the version gate, and probing a
//! candidate by execution.

use std::path::PathBuf;

use super::{
    Candidate, EXTERNALLY_MANAGED_CODE, Facts, MIN_PYTHON_MINOR, ProbeExec, PythonInfo, TargetOs,
    VERSION_CODE,
};

/// Versioned names first, then the generic name. A bare `python3` may resolve
/// to a too-old interpreter, so versioned names get priority inside each dir.
pub fn python_names(os: TargetOs) -> Vec<String> {
    let mut names = vec![
        "python3.14",
        "python3.13",
        "python3.12",
        "python3.11",
        "python3",
    ];
    if os == TargetOs::Windows {
        names.push("python");
    }
    names
        .into_iter()
        .map(|n| {
            if os == TargetOs::Windows && !n.ends_with(".exe") {
                format!("{n}.exe")
            } else {
                n.to_owned()
            }
        })
        .collect()
}

/// Search dirs for interpreter candidates: PATH entries in order, plus
/// well-known absolute locations as a suffix (GUI-launched apps on macOS get
/// a minimal PATH where Homebrew/pyenv/user installs are invisible).
pub fn search_dirs(os: TargetOs, path_var: Option<&std::ffi::OsStr>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = match path_var {
        Some(p) => std::env::split_paths(p)
            .filter(|d| !d.as_os_str().is_empty())
            .collect(),
        None => Vec::new(),
    };
    if os == TargetOs::Unix {
        for extra in ["/opt/homebrew/bin", "/usr/local/bin"] {
            let p = PathBuf::from(extra);
            if !dirs.contains(&p) {
                dirs.push(p);
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            for extra in ["~/.local/bin", "~/.pyenv/shims"] {
                let expanded =
                    std::path::PathBuf::from(home.clone()).join(extra.trim_start_matches("~/"));
                if !dirs.contains(&expanded) {
                    dirs.push(expanded);
                }
            }
        }
    }
    dirs
}

/// Candidate enumeration: inside each dir try versioned names first, then the
/// generic name; the Windows `py` launcher is appended last.
pub fn python_candidates(os: TargetOs, path_var: Option<&std::ffi::OsStr>) -> Vec<Candidate> {
    let mut out: Vec<Candidate> = Vec::new();
    for dir in search_dirs(os, path_var) {
        for name in python_names(os) {
            let full = dir.join(&name);
            if let Some(parent) = full.parent() {
                let _ = parent;
            }
            out.push(Candidate::Direct(full));
        }
    }
    if os == TargetOs::Windows {
        out.push(Candidate::PyLauncher);
    }
    out
}

/// Version gate: major 3, minor >= 11 (mirrors backend `requires_python`).
pub fn version_ok(version: &str) -> bool {
    let mut parts = version.trim().split('.');
    let major = parts.next().and_then(|p| p.parse::<u32>().ok());
    let minor = parts.next().and_then(|p| p.parse::<u32>().ok());
    match (major, minor) {
        (Some(3), Some(minor)) => minor >= MIN_PYTHON_MINOR,
        _ => false,
    }
}

/// Probe one candidate interpreter by execution and apply the version gate.
pub async fn probe_python(exec: &dyn ProbeExec, candidate: &Candidate) -> Option<PythonInfo> {
    let (program, prefix_args) = match candidate {
        Candidate::Direct(p) => (p.to_string_lossy().into_owned(), Vec::new()),
        Candidate::PyLauncher => ("py".to_owned(), vec!["-3".to_owned()]),
    };
    let mut args = prefix_args.clone();
    args.push("-c".to_owned());
    args.push(VERSION_CODE.to_owned());
    let out = exec.run(&program, &args).await?;
    if !out.success {
        return None;
    }
    let version = out.stdout.trim().to_owned();
    if !version_ok(&version) {
        return None;
    }
    Some(PythonInfo {
        program,
        prefix_args,
        version,
    })
}

/// Full discovery: interpreter probe, pipx probe (by execution: a pyenv shim
/// without a backing install fails here), PEP 668 marker probe.
pub async fn discover(exec: &dyn ProbeExec, os: TargetOs) -> Facts {
    let mut facts = Facts::default();

    for candidate in python_candidates(os, std::env::var_os("PATH").as_deref()) {
        if let Some(py) = probe_python(exec, &candidate).await {
            facts.python = Some(py);
            break;
        }
    }

    if let Some(out) = exec.run("pipx", &["--version".to_owned()]).await {
        facts.pipx_ok = out.success;
        if out.success {
            if let Some(bin) = exec
                .run(
                    "pipx",
                    &[
                        "environment".to_owned(),
                        "--value".to_owned(),
                        "PIPX_BIN_DIR".to_owned(),
                    ],
                )
                .await
            {
                if bin.success {
                    let dir = bin.stdout.trim();
                    if !dir.is_empty() {
                        facts.pipx_bin_dir = Some(PathBuf::from(dir));
                    }
                }
            }
        }
    }

    if let Some(py) = &facts.python {
        let mut args = py.prefix_args.clone();
        args.push("-c".to_owned());
        args.push(EXTERNALLY_MANAGED_CODE.to_owned());
        if let Some(out) = exec.run(&py.program, &args).await {
            facts.externally_managed = out.success && out.stdout.trim() == "True";
        }
    }

    facts
}
