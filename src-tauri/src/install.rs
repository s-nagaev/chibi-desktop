//! Installer bridge (design-doc sections 5.4 and 12): `chibi-client` owns the
//! pipx → venv → pip --user → break-system-packages ladder engine; this module
//! drives it for the frontend and streams progress as
//! `backend://install_progress` events (task 8 consumes them).
//!
//! The streaming discipline follows the proven chibi-tui setup screen: the
//! runner pipes every installer child into a bounded `LogTail`, and the desktop
//! polls that window (never the child's stdio) and emits it only when it
//! changed. A finished install persists the verified binary through
//! `backend_store`, so the next launch skips the wizard (section 5.4).
//!
//! The frontend never runs a probe, a command or a filesystem write itself: it
//! invokes a command and watches events, exactly like the chat surface.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use chibi_client::backend_install::{
    Facts, InstallOutcome, ProbeExec, Rung, SysProbe, TargetOs, applicable_rungs, discover,
    first_applicable_rung, spawn_install,
};
use serde::Serialize;
use tokio::task::JoinHandle;

use crate::bridge::EventSink;

/// Progress event of the installer ladder (probe, streamed output, outcome).
pub const EVENT_INSTALL_PROGRESS: &str = "backend://install_progress";

/// Phases carried in the event's `phase` field.
pub mod phase {
    /// A probe run finished: the environment facts and the applicable rungs.
    pub const PROBE: &str = "probe";
    /// A rung was chosen and is about to run.
    pub const STARTING: &str = "starting";
    /// Streamed installer output (only emitted when the log window changed).
    pub const RUNNING: &str = "running";
    /// Terminal: exactly one of these per install attempt.
    pub const FINISHED: &str = "finished";
}

/// Terminal statuses carried in the finished event's `status` field.
pub mod status {
    /// The binary was resolved and verified (`stdio --help` exit 0) and its
    /// path was persisted for the next launch.
    pub const INSTALLED: &str = "installed";
    /// A command failed or could not be started.
    pub const FAILED: &str = "failed";
    /// The user cancelled.
    pub const CANCELLED: &str = "cancelled";
}

/// How often the running installer's log window is polled for changes.
const LOG_POLL: Duration = Duration::from_millis(250);
/// Lines of installer output carried by one event (the TUI rendered the same
/// bounded window).
const LOG_WINDOW: usize = 12;

/// Wire form of a probed interpreter.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PythonWire {
    pub program: String,
    pub version: String,
}

/// Wire form of one ladder rung.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RungWire {
    /// Stable id the frontend passes back to `install_start` (`pipx`, `venv`,
    /// `pipUser`, `breakSystemPackages`).
    pub id: String,
    /// Human label the wizard displays.
    pub label: String,
    /// Whether the probed facts allow this rung at all.
    pub applicable: bool,
}

/// Wire form of the probed environment plus the ladder decision (returned by
/// `install_probe`, so the wizard can render its options without inventing
/// anything client-side).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallPlan {
    pub python: Option<PythonWire>,
    pub pipx_ok: bool,
    pub externally_managed: bool,
    pub rungs: Vec<RungWire>,
    /// First applicable rung, in authoritative ladder order (the wizard's
    /// default choice).
    pub recommended: Option<String>,
}

/// Stable wire id of a rung.
pub fn rung_id(rung: Rung) -> &'static str {
    match rung {
        Rung::Pipx => "pipx",
        Rung::Venv => "venv",
        Rung::PipUser => "pipUser",
        Rung::BreakSystemPackages => "breakSystemPackages",
    }
}

/// Parse a rung id coming back from the frontend.
pub fn rung_from_id(id: &str) -> Option<Rung> {
    match id {
        "pipx" => Some(Rung::Pipx),
        "venv" => Some(Rung::Venv),
        "pipUser" => Some(Rung::PipUser),
        "breakSystemPackages" => Some(Rung::BreakSystemPackages),
        _ => None,
    }
}

/// Project probed facts onto the wire plan (pure, so the decision is testable
/// without a probe).
pub fn plan_from_facts(facts: &Facts) -> InstallPlan {
    let applicable = applicable_rungs(facts);
    InstallPlan {
        python: facts.python.as_ref().map(|py| PythonWire {
            program: py.program.clone(),
            version: py.version.clone(),
        }),
        pipx_ok: facts.pipx_ok,
        externally_managed: facts.externally_managed,
        rungs: [
            Rung::Pipx,
            Rung::Venv,
            Rung::PipUser,
            Rung::BreakSystemPackages,
        ]
        .into_iter()
        .map(|rung| RungWire {
            id: rung_id(rung).to_owned(),
            label: rung.label().to_owned(),
            applicable: applicable.contains(&rung),
        })
        .collect(),
        recommended: first_applicable_rung(facts).map(|r| rung_id(r).to_owned()),
    }
}

/// One install attempt in flight.
struct Running {
    rung: Rung,
    cancel: Arc<AtomicBool>,
    watcher: JoinHandle<()>,
}

/// Owns the current install attempt and emits its progress events. Lives in the
/// app state (not in the connection actor): the ladder is independent of the
/// chat connection's lifecycle.
pub struct InstallManager {
    sink: Arc<dyn EventSink>,
    /// Facts of the last probe, reused so `install_start` never probes twice in
    /// a row.
    facts: Option<Facts>,
    running: Option<Running>,
}

impl InstallManager {
    pub fn new(sink: Arc<dyn EventSink>) -> Self {
        Self {
            sink,
            facts: None,
            running: None,
        }
    }

    /// Probe the environment (`python`, `pipx`, PEP 668 marker) and return the
    /// plan. Every probe is time-limited inside the engine (10 s per command).
    pub async fn probe(&mut self) -> InstallPlan {
        self.probe_with(&SysProbe::default()).await
    }

    /// [`InstallManager::probe`] with an injected probe executor (test seam:
    /// the ladder decision is covered without shelling out).
    pub async fn probe_with(&mut self, exec: &dyn ProbeExec) -> InstallPlan {
        let facts = discover(exec, TargetOs::current()).await;
        let plan = plan_from_facts(&facts);
        self.facts = Some(facts);
        self.sink.emit(
            EVENT_INSTALL_PROGRESS,
            serde_json::json!({
                "phase": phase::PROBE,
                "plan": plan,
            }),
        );
        plan
    }

    /// Current install attempt log window, when one is running: lets a
    /// late-loading settings screen paint without waiting for the next tick.
    pub fn is_running(&self) -> bool {
        self.running.is_some()
    }

    /// Start an install attempt. `rung` defaults to the recommended rung of the
    /// last probe (or of a fresh probe when none ran yet). Returns the chosen
    /// rung id; the outcome arrives as `backend://install_progress` events.
    pub async fn start(&mut self, rung: Option<Rung>) -> Result<String, String> {
        if self.running.is_some() {
            return Err("an install is already running".to_owned());
        }
        let rung = match rung {
            Some(rung) => rung,
            None => {
                if self.facts.is_none() {
                    let probed = discover(&SysProbe::default(), TargetOs::current()).await;
                    self.facts = Some(probed);
                }
                let facts = self.facts.clone().expect("facts were just probed");
                first_applicable_rung(&facts).ok_or_else(|| {
                    "no applicable install rung: python >= 3.11 not found".to_owned()
                })?
            }
        };
        if rung == Rung::BreakSystemPackages {
            // The last-resort rung rewrites system packages: it is only ever
            // reached by an explicit user choice in the wizard, never by the
            // recommended default above.
            chibi_client::diag::append_client_event(
                "install: break-system-packages rung chosen explicitly",
            );
        }
        let Some(facts) = self.facts.clone() else {
            return Err("no probed python interpreter: run probe first".to_owned());
        };
        if facts.python.is_none() {
            return Err("no probed python interpreter: run probe first".to_owned());
        }

        let id = rung_id(rung).to_owned();
        self.sink.emit(
            EVENT_INSTALL_PROGRESS,
            serde_json::json!({
                "phase": phase::STARTING,
                "rung": id,
                "label": rung.label(),
            }),
        );

        let venv_dir = chibi_client::backend_install::venv_dir_for(&install_root());
        let mut handle = spawn_install(&facts, rung, venv_dir);
        let cancel = Arc::clone(&handle.cancel_flag);
        let log = Arc::clone(&handle.log);
        let sink = Arc::clone(&self.sink);
        let watcher_rung = id.clone();
        let watcher = tokio::spawn(async move {
            let mut last_window: Vec<String> = Vec::new();
            let mut ticker = tokio::time::interval(LOG_POLL);
            loop {
                tokio::select! {
                    _ = ticker.tick() => {
                        let window = log.lock().map(|l| l.tail(LOG_WINDOW)).unwrap_or_default();
                        if window != last_window {
                            last_window = window.clone();
                            sink.emit(
                                EVENT_INSTALL_PROGRESS,
                                serde_json::json!({
                                    "phase": phase::RUNNING,
                                    "rung": watcher_rung,
                                    "tail": window,
                                }),
                            );
                        }
                    }
                    outcome = &mut handle.done => {
                        let tail = log.lock().map(|l| l.tail(LOG_WINDOW)).unwrap_or_default();
                        let (status, extra) = match outcome {
                            Ok(InstallOutcome::Installed { binary, bin_dir }) => {
                                // Persist the verified binary (section 5.4): the
                                // next launch resolves it without the wizard.
                                chibi_client::backend_store::save_backend_path(&binary);
                                (
                                    status::INSTALLED,
                                    serde_json::json!({
                                        "binary": binary.display().to_string(),
                                        "binDir": bin_dir.display().to_string(),
                                    }),
                                )
                            }
                            Ok(InstallOutcome::Failed { reason, code, .. }) => (
                                status::FAILED,
                                serde_json::json!({ "reason": reason, "code": code }),
                            ),
                            Ok(InstallOutcome::Cancelled) => {
                                (status::CANCELLED, serde_json::Value::Null)
                            }
                            Err(_) => (
                                status::FAILED,
                                serde_json::json!({
                                    "reason": "installer task ended unexpectedly",
                                }),
                            ),
                        };
                        sink.emit(
                            EVENT_INSTALL_PROGRESS,
                            crate::bridge::no_nulls(serde_json::json!({
                                "phase": phase::FINISHED,
                                "rung": watcher_rung,
                                "status": status,
                                "tail": tail,
                                "detail": extra,
                            })),
                        );
                        return;
                    }
                }
            }
        });
        self.running = Some(Running {
            rung,
            cancel,
            watcher,
        });
        Ok(id)
    }

    /// Request cancellation of the running attempt. The runner kills its child
    /// within one tick and emits the cancelled terminal event. Returns whether
    /// an attempt was actually running.
    pub fn cancel(&mut self) -> bool {
        match self.running.take() {
            Some(running) => {
                running.cancel.store(true, Ordering::SeqCst);
                // The watcher stays alive: it owns the terminal event and the
                // log window of the attempt it is winding down.
                tokio::spawn(async move {
                    let _ = running.watcher.await;
                });
                true
            }
            None => false,
        }
    }

    /// The rung of the attempt in flight, when any.
    pub fn running_rung(&self) -> Option<Rung> {
        self.running.as_ref().map(|r| r.rung)
    }

    /// Stop the watcher of a finished attempt (called from the finished event's
    /// own task via the manager's next command, or at app shutdown).
    pub fn shutdown(&mut self) {
        if let Some(running) = self.running.take() {
            running.watcher.abort();
        }
    }
}

impl Drop for InstallManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Test/inspection helper: the desktop data root the installer persists into.
pub fn install_root() -> PathBuf {
    chibi_client::backend_store::resolve_root()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chibi_client::backend_install::{ProbeFuture, ProbeOutput};

    /// Rule-based probe executor: answers by the shape of the probe command
    /// (`python … -c <version|marker code>`, `pipx --version`), so the ladder
    /// decision is covered without touching or depending on the host's real
    /// interpreters.
    struct RuleProbe {
        python_version: String,
        pipx_ok: bool,
        pipx_bin_dir: Option<String>,
        externally_managed: bool,
    }

    impl RuleProbe {
        fn found() -> Self {
            Self {
                python_version: "3.12.1".to_owned(),
                pipx_ok: true,
                pipx_bin_dir: Some("/home/dev/.local/bin".to_owned()),
                externally_managed: false,
            }
        }
    }

    impl ProbeExec for RuleProbe {
        fn run(&self, program: &str, args: &[String]) -> ProbeFuture {
            let name = std::path::Path::new(program)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| program.to_owned());
            let code = args.iter().find(|a| a.contains("import ")).cloned();
            let out = if name.starts_with("python") || name == "py" {
                match code {
                    Some(code) if code.contains("sys.version_info") => Some(ProbeOutput {
                        success: true,
                        stdout: format!("{}\n", self.python_version),
                    }),
                    Some(code) if code.contains("EXTERNALLY-MANAGED") => Some(ProbeOutput {
                        success: true,
                        stdout: format!("{}\n", self.externally_managed),
                    }),
                    _ => None,
                }
            } else if name == "pipx" && args == ["--version"] {
                self.pipx_ok.then(|| ProbeOutput {
                    success: true,
                    stdout: "1.4.3\n".to_owned(),
                })
            } else if name == "pipx" && args.len() == 3 && args[0] == "environment" {
                self.pipx_bin_dir.as_ref().map(|dir| ProbeOutput {
                    success: true,
                    stdout: format!("{dir}\n"),
                })
            } else {
                None
            };
            Box::pin(async move { out })
        }
    }

    #[test]
    fn rung_ids_round_trip() {
        for rung in [
            Rung::Pipx,
            Rung::Venv,
            Rung::PipUser,
            Rung::BreakSystemPackages,
        ] {
            assert_eq!(rung_from_id(rung_id(rung)), Some(rung));
        }
        assert_eq!(rung_from_id("nope"), None);
    }

    #[test]
    fn plan_lists_all_four_rungs_and_recommends_the_first_applicable() {
        let facts = Facts {
            python: Some(chibi_client::backend_install::PythonInfo {
                program: "/usr/bin/python3".to_owned(),
                prefix_args: Vec::new(),
                version: "3.12.1".to_owned(),
            }),
            pipx_ok: true,
            pipx_bin_dir: Some(PathBuf::from("/home/dev/.local/bin")),
            externally_managed: false,
        };
        let plan = plan_from_facts(&facts);
        assert_eq!(plan.rungs.len(), 4);
        assert!(plan.rungs.iter().all(|r| r.applicable), "all four fit");
        assert_eq!(plan.recommended.as_deref(), Some("pipx"));
        assert_eq!(
            plan.python.as_ref().map(|p| p.version.as_str()),
            Some("3.12.1")
        );
    }

    #[test]
    fn plan_without_python_recommends_nothing() {
        let plan = plan_from_facts(&Facts::default());
        assert_eq!(plan.python, None);
        assert_eq!(plan.recommended, None);
        assert!(plan.rungs.iter().all(|r| !r.applicable));
    }

    #[test]
    fn plan_marks_a_venv_only_host() {
        let facts = Facts {
            python: Some(chibi_client::backend_install::PythonInfo {
                program: "/usr/bin/python3.12".to_owned(),
                prefix_args: Vec::new(),
                version: "3.12.1".to_owned(),
            }),
            pipx_ok: false,
            pipx_bin_dir: None,
            externally_managed: true,
        };
        let plan = plan_from_facts(&facts);
        let applicable: Vec<&str> = plan
            .rungs
            .iter()
            .filter(|r| r.applicable)
            .map(|r| r.id.as_str())
            .collect();
        assert_eq!(
            applicable,
            ["venv", "breakSystemPackages"],
            "pipx absent and pip --user refused on an externally managed interpreter; \
             --break-system-packages stays offered as the explicit last resort"
        );
        assert_eq!(plan.recommended.as_deref(), Some("venv"));
    }

    #[tokio::test]
    async fn probe_records_facts_and_emits_the_probe_phase() {
        let sink = crate::bridge::RecordingSink::new();
        let mut manager = InstallManager::new(Arc::new(sink.clone()));
        let plan = manager.probe_with(&RuleProbe::found()).await;
        assert_eq!(
            plan.python.as_ref().map(|p| p.version.as_str()),
            Some("3.12.1")
        );
        assert_eq!(plan.recommended.as_deref(), Some("pipx"));
        let events = sink.events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, EVENT_INSTALL_PROGRESS);
        assert_eq!(events[0].1["phase"], serde_json::json!(phase::PROBE));
        assert_eq!(
            events[0].1["plan"]["rungs"][0]["id"],
            serde_json::json!("pipx")
        );
    }

    #[tokio::test]
    async fn start_without_a_probed_python_fails_fast() {
        let sink = crate::bridge::RecordingSink::new();
        let mut manager = InstallManager::new(Arc::new(sink));
        manager.facts = Some(Facts::default());
        let err = manager.start(Some(Rung::Pipx)).await.unwrap_err();
        assert!(err.contains("no probed python"), "got: {err}");
        assert!(!manager.is_running());
    }

    #[tokio::test]
    async fn a_second_start_is_refused_while_one_runs() {
        let sink = crate::bridge::RecordingSink::new();
        let mut manager = InstallManager::new(Arc::new(sink));
        // A fake "running" marker: no child is spawned, only the guard is
        // exercised.
        manager.running = Some(Running {
            rung: Rung::Pipx,
            cancel: Arc::new(AtomicBool::new(false)),
            watcher: tokio::spawn(async {}),
        });
        let err = manager.start(Some(Rung::Venv)).await.unwrap_err();
        assert!(err.contains("already running"), "got: {err}");
        assert_eq!(manager.running_rung(), Some(Rung::Pipx));
        manager.shutdown();
        assert!(!manager.is_running());
    }

    #[tokio::test]
    async fn cancel_reports_whether_an_attempt_was_running() {
        let sink = crate::bridge::RecordingSink::new();
        let mut manager = InstallManager::new(Arc::new(sink));
        assert!(!manager.cancel(), "nothing to cancel");
        let flag = Arc::new(AtomicBool::new(false));
        manager.running = Some(Running {
            rung: Rung::Venv,
            cancel: Arc::clone(&flag),
            watcher: tokio::spawn(async {}),
        });
        assert!(manager.cancel(), "a running attempt is cancellable");
        assert!(flag.load(Ordering::SeqCst), "the runner saw the flag");
        manager.shutdown();
    }

    #[test]
    fn install_root_is_the_desktop_data_root() {
        assert!(install_root().ends_with("chibi-desktop"));
    }
}
