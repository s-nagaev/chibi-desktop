//! Backend installer engine for the missing-backend onboarding flow.
//!
//! Discovers a usable Python interpreter (>=3.11, <4) **by execution** (
//! never by binary name, since stock macOS `/usr/bin/python3` is 3.9.6),
//! detects pipx by execution (pyenv shims without backing installs fail),
//! picks a rung from the owner-approved installer ladder, and runs the
//! install with streamed, piped output. Installer children are always piped:
//! inheriting the app's stdout would corrupt the UI and, in live mode, the
//! protocol channel.
//!
//! All probes are time-limited. The pure decision logic (rung ladder,
//! version gate, candidate enumeration) is separated from execution so it
//! can be unit-tested offline with a mock [`ProbeExec`]: no network, no
//! real interpreters.

use std::collections::VecDeque;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::process::Command;
use tokio::sync::oneshot;

mod ladder;
mod probe;
mod run;

pub use ladder::{
    applicable_rungs, first_applicable_rung, next_applicable_rung, resolve_installed_binary,
    rung_commands, venv_dir_for, verify_binary,
};
pub use probe::{discover, probe_python, python_candidates, python_names, search_dirs, version_ok};
pub use run::spawn_install;
/// Boxed owned future returned by [`ProbeExec::run`]. The std-built
/// equivalent of `futures_util::future::BoxFuture` (design-doc section 2.2
/// keeps futures-util out of this crate).
pub type ProbeFuture = Pin<Box<dyn Future<Output = Option<ProbeOutput>> + Send>>;

/// Host OS targeted by the installer ladder (design-doc section 2.2): moved
/// from chibi-tui's `setup_screen`, defined client-side so the desktop has
/// no setup-screen dependency.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetOs {
    Unix,
    Windows,
}

impl TargetOs {
    /// Host OS, resolved at compile time (single-binary builds).
    pub fn current() -> Self {
        if cfg!(windows) {
            TargetOs::Windows
        } else {
            TargetOs::Unix
        }
    }
}

/// Installer ladder rung, in authoritative order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rung {
    /// `pipx install --python <probed> chibi-bot`
    Pipx,
    /// App-owned venv under the storage root + pip inside.
    Venv,
    /// `pip install --user` (only when the interpreter is not
    /// externally-managed, e.g. pyenv).
    PipUser,
    /// `pip install --user --break-system-packages`: LAST resort, explicit
    /// warning, never silent.
    BreakSystemPackages,
}

impl Rung {
    pub fn label(self) -> &'static str {
        match self {
            Rung::Pipx => "pipx",
            Rung::Venv => "app venv",
            Rung::PipUser => "pip --user",
            Rung::BreakSystemPackages => "pip --user --break-system-packages",
        }
    }
}

/// Package installed by every rung of the ladder. `chibi` on PyPI is an
/// unrelated package; only `chibi-bot` provides the console script.
pub const PACKAGE: &str = "chibi-bot";

/// What to do to the package at the chosen rung. Only the pipx rung supports
/// the non-default modes (the Settings actions over an installed backend);
/// the remaining rungs always install.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum InstallMode {
    /// `install` (default): the current fresh-install behaviour.
    #[default]
    Install,
    /// `upgrade`: `pipx upgrade chibi-bot` over the already-installed venv.
    Upgrade,
    /// `reinstall`: `pipx install --force chibi-bot` over the existing venv.
    Reinstall,
}

impl InstallMode {
    /// Stable wire id: the `mode` field of `install_start` and of every
    /// progress event.
    pub fn id(self) -> &'static str {
        match self {
            InstallMode::Install => "install",
            InstallMode::Upgrade => "upgrade",
            InstallMode::Reinstall => "reinstall",
        }
    }

    /// Parse a mode id coming back from the frontend.
    pub fn from_id(id: &str) -> Option<Self> {
        match id {
            "install" => Some(InstallMode::Install),
            "upgrade" => Some(InstallMode::Upgrade),
            "reinstall" => Some(InstallMode::Reinstall),
            _ => None,
        }
    }
}

/// Whether the pipx venv of a package is an editable install (a local
/// checkout linked into the venv via a `.pth` file). `pipx upgrade` would
/// rebuild that venv from the recorded local path *without* `--editable`,
/// silently replacing the live checkout link with a frozen build of it, and
/// `pipx upgrade --all` skips editable venvs for exactly that reason. The
/// desktop therefore refuses the `upgrade` mode for editable venvs and points
/// at the `reinstall` mode (`pipx install --force`) instead.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PipxEditable {
    /// The venv's saved `pip_args` carry `--editable`.
    Yes,
    /// The venv exists and is not editable (a missing venv entry counts as
    /// not editable too: nothing is installed, and a later `pipx upgrade`
    /// surfaces pipx's own "not installed" error).
    No,
    /// `pipx list --json` failed or its output could not be parsed; the
    /// editable state cannot be determined.
    Unknown,
}

/// Ask pipx itself about the editable state of `package`'s venv (saved
/// `pipx_metadata.json`), time-limited like every probe.
pub async fn pipx_editable(exec: &dyn ProbeExec, package: &str) -> PipxEditable {
    let Some(out) = exec
        .run("pipx", &["list".to_owned(), "--json".to_owned()])
        .await
    else {
        return PipxEditable::Unknown;
    };
    if !out.success {
        return PipxEditable::Unknown;
    }
    let Ok(doc) = serde_json::from_str::<serde_json::Value>(out.stdout.trim()) else {
        return PipxEditable::Unknown;
    };
    let pip_args = doc
        .get("venvs")
        .and_then(|v| v.get(package))
        .and_then(|v| v.get("metadata"))
        .and_then(|m| m.get("main_package"))
        .and_then(|mp| mp.get("pip_args"))
        .and_then(|args| args.as_array());
    match pip_args {
        Some(args) if args.iter().any(|v| v.as_str() == Some("--editable")) => PipxEditable::Yes,
        Some(_) => PipxEditable::No,
        // The package is absent from the listing: not editable (see the
        // variant's docs).
        None => PipxEditable::No,
    }
}

/// Minimum required minor version of Python 3 (backend `requires_python`).
pub const MIN_PYTHON_MINOR: u32 = 11;

/// Default timeout for a single probe command.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Result of one probe execution.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProbeOutput {
    pub success: bool,
    pub stdout: String,
}

/// Injectable probe seam: run a program with args, return its result, or
/// `None` on timeout/spawn failure. Real implementation shells out via
/// tokio; tests substitute canned responses.
pub trait ProbeExec: Send + Sync {
    fn run(&self, program: &str, args: &[String]) -> ProbeFuture;
}

/// Real executor: tokio child with piped output and a hard timeout.
pub struct SysProbe {
    pub timeout: Duration,
}

impl Default for SysProbe {
    fn default() -> Self {
        Self {
            timeout: PROBE_TIMEOUT,
        }
    }
}

impl ProbeExec for SysProbe {
    fn run(&self, program: &str, args: &[String]) -> ProbeFuture {
        let program = program.to_owned();
        let args = args.to_vec();
        let timeout = self.timeout;
        Box::pin(async move {
            let mut cmd = Command::new(&program);
            cmd.args(&args)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped());
            let fut = async {
                let out = cmd.output().await.ok()?;
                Some(ProbeOutput {
                    success: out.status.success(),
                    stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                })
            };
            tokio::time::timeout(timeout, fut).await.unwrap_or_default()
        })
    }
}

// Python discovery

/// A Python interpreter that passed the version gate by execution.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PythonInfo {
    /// Program to invoke (full candidate path, or `py` for the launcher).
    pub program: String,
    /// Extra fixed args before user args (e.g. `["-3"]` for the `py` launcher).
    pub prefix_args: Vec<String>,
    /// Probed version string, e.g. "3.12.13".
    pub version: String,
}

/// A discovery candidate: a concrete interpreter path, or the Windows `py` launcher.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Candidate {
    Direct(PathBuf),
    PyLauncher,
}

const VERSION_CODE: &str = "import sys;print('%d.%d.%d' % sys.version_info[:3])";
const EXTERNALLY_MANAGED_CODE: &str = "import os,sysconfig;print(os.path.exists(os.path.join(sysconfig.get_path('stdlib'),'EXTERNALLY-MANAGED')))";

// Facts + ladder decision

/// Probed environment facts driving the ladder decision.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Facts {
    pub python: Option<PythonInfo>,
    pub pipx_ok: bool,
    pub pipx_bin_dir: Option<PathBuf>,
    pub externally_managed: bool,
}

// Installer commands + binary resolution

/// One install command to execute and stream.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandSpec {
    pub program: String,
    pub args: Vec<String>,
}

// Streaming install runner

/// Bounded tail of streamed installer output (ANSI-stripped, CR-split).
#[derive(Clone, Debug)]
pub struct LogTail {
    lines: VecDeque<String>,
    cap: usize,
}

impl LogTail {
    pub fn new(cap: usize) -> Self {
        Self {
            lines: VecDeque::with_capacity(cap),
            cap,
        }
    }

    pub fn push(&mut self, raw: &str) {
        for line in raw.replace('\r', "\n").split('\n') {
            let clean = strip_ansi(line).trim().to_owned();
            if clean.is_empty() {
                continue;
            }
            if self.lines.len() == self.cap {
                self.lines.pop_front();
            }
            self.lines.push_back(clean);
        }
    }

    pub fn tail(&self, n: usize) -> Vec<String> {
        self.lines.iter().rev().take(n).rev().cloned().collect()
    }

    pub fn is_empty(&self) -> bool {
        self.lines.is_empty()
    }
}

/// Strip ANSI escape sequences (CSI: ESC [ params letter) for readable tail.
pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                while let Some(&n) = chars.peek() {
                    chars.next();
                    if ('@'..='~').contains(&n) {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// Outcome of a full install attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InstallOutcome {
    /// Binary resolved and verified via `stdio --help` exit 0.
    Installed { binary: PathBuf, bin_dir: PathBuf },
    /// A command failed (or could not spawn). Includes last exit code.
    Failed {
        rung: Rung,
        reason: String,
        code: Option<i32>,
    },
    /// User cancelled (Esc).
    Cancelled,
}

/// Handle over a running install: shared log tail, cancel flag, completion.
pub struct InstallHandle {
    pub log: Arc<Mutex<LogTail>>,
    pub cancel_flag: Arc<AtomicBool>,
    pub done: oneshot::Receiver<InstallOutcome>,
}

impl InstallHandle {
    /// Request cancellation. The runner kills the child within one tick.
    pub fn cancel(&self) {
        self.cancel_flag.store(true, Ordering::SeqCst);
    }

    /// Await completion (call from a select arm with `&mut`).
    pub async fn finished(&mut self) -> InstallOutcome {
        match (&mut self.done).await {
            Ok(outcome) => outcome,
            Err(_) => InstallOutcome::Failed {
                rung: Rung::Venv,
                reason: "installer task ended unexpectedly".to_owned(),
                code: None,
            },
        }
    }
}

#[cfg(test)]
mod tests;
