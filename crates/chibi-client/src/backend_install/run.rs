//! Streaming install runner: spawns the rung commands with piped output,
//! pumps their lines into the shared log tail, and reports one outcome.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::{
    Facts, InstallHandle, InstallMode, InstallOutcome, LogTail, Rung, SysProbe,
    resolve_installed_binary, rung_commands, verify_binary,
};

/// Spawn the installer for a rung in the given mode as a detached task that
/// streams output into the shared log tail and reports one final outcome.
/// Children are always piped, never inheriting the app's stdio.
pub fn spawn_install(
    facts: &Facts,
    rung: Rung,
    mode: InstallMode,
    venv_dir: PathBuf,
) -> InstallHandle {
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let log = Arc::new(Mutex::new(LogTail::new(400)));
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let python = facts
        .python
        .clone()
        .expect("spawn_install requires a probed python");
    let em = facts.externally_managed;
    let pipx_bin_dir = facts.pipx_bin_dir.clone();

    let log_task = Arc::clone(&log);
    let cancel_task = Arc::clone(&cancel_flag);

    tokio::spawn(async move {
        let exec = SysProbe::default();
        let owned_facts = Facts {
            python: Some(python),
            pipx_ok: true,
            pipx_bin_dir,
            externally_managed: em,
        };
        let outcome = run_rung(
            &exec,
            rung,
            mode,
            &venv_dir,
            &owned_facts,
            log_task,
            cancel_task,
        )
        .await;
        let _ = done_tx.send(outcome);
    });

    InstallHandle {
        log,
        cancel_flag,
        done: done_rx,
    }
}

async fn run_rung(
    exec: &SysProbe,
    rung: Rung,
    mode: InstallMode,
    venv_dir: &Path,
    facts: &Facts,
    log: Arc<Mutex<LogTail>>,
    cancel: Arc<AtomicBool>,
) -> InstallOutcome {
    if mode != InstallMode::Install && rung != Rung::Pipx {
        return InstallOutcome::Failed {
            rung,
            reason: format!("mode '{}' is only supported for the pipx rung", mode.id()),
            code: None,
        };
    }
    let python = facts
        .python
        .as_ref()
        .expect("spawn_install requires a probed python");
    let commands = rung_commands(rung, mode, python, venv_dir);
    for cmd in &commands {
        if cancel.load(Ordering::SeqCst) {
            return InstallOutcome::Cancelled;
        }
        let mut child = match Command::new(&cmd.program)
            .args(&cmd.args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                return InstallOutcome::Failed {
                    rung,
                    reason: format!("could not start {}: {e}", cmd.program),
                    code: None,
                };
            }
        };

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let mut readers = Vec::new();
        if let Some(s) = stdout {
            readers.push(tokio::spawn(pump_lines(s, Arc::clone(&log))));
        }
        if let Some(s) = stderr {
            readers.push(tokio::spawn(pump_lines(s, Arc::clone(&log))));
        }

        let status = tokio::select! {
            st = child.wait() => st.ok(),
            _ = cancel_poll(Arc::clone(&cancel)) => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                for r in readers {
                    let _ = r.await;
                }
                return InstallOutcome::Cancelled;
            }
        };

        for r in readers {
            let _ = r.await;
        }

        match status {
            Some(st) if st.success() => {}
            Some(st) => {
                let tail = log
                    .lock()
                    .map(|l| l.tail(3).join(" | "))
                    .unwrap_or_default();
                return InstallOutcome::Failed {
                    rung,
                    reason: if tail.is_empty() {
                        format!("{} exited with failure", cmd.program)
                    } else {
                        tail
                    },
                    code: st.code(),
                };
            }
            None => {
                return InstallOutcome::Failed {
                    rung,
                    reason: format!("{} terminated abnormally", cmd.program),
                    code: None,
                };
            }
        }
    }

    if cancel.load(Ordering::SeqCst) {
        return InstallOutcome::Cancelled;
    }

    let binary = match resolve_installed_binary(exec, rung, facts, venv_dir).await {
        Some(b) => b,
        None => {
            return InstallOutcome::Failed {
                rung,
                reason: "could not resolve installed binary location".to_owned(),
                code: None,
            };
        }
    };

    if verify_binary(exec, &binary).await {
        let bin_dir = binary
            .parent()
            .map(|d| d.to_path_buf())
            .unwrap_or_else(|| PathBuf::from("."));
        InstallOutcome::Installed { binary, bin_dir }
    } else {
        InstallOutcome::Failed {
            rung,
            reason: "installed binary failed the `stdio --help` verification".to_owned(),
            code: None,
        }
    }
}

async fn cancel_poll(cancel: Arc<AtomicBool>) {
    loop {
        if cancel.load(Ordering::SeqCst) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn pump_lines<R>(mut stream: R, log: Arc<Mutex<LogTail>>)
where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut chunk = [0u8; 4096];
    let mut pending = String::new();
    loop {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                pending.push_str(&String::from_utf8_lossy(&chunk[..n]));
                if let Some(last_nl) = pending.rfind('\n') {
                    let complete: String = pending.drain(..=last_nl).collect();
                    if let Ok(mut l) = log.lock() {
                        l.push(&complete);
                    }
                }
            }
        }
    }
    if !pending.trim().is_empty() {
        if let Ok(mut l) = log.lock() {
            l.push(&pending);
        }
    }
}
