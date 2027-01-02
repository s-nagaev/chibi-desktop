//! Tests for the installer engine: the version gate, candidate enumeration,
//! rung applicability, command construction, log tailing and the discovery
//! probes driven through a mock [`super::ProbeExec`].

use super::*;
use std::collections::HashMap;
use std::path::Path;

struct MockProbe {
    responses: HashMap<String, ProbeOutput>,
}

fn key(program: &str, args: &[&str]) -> String {
    format!("{program} {}", args.join(" "))
}

impl ProbeExec for MockProbe {
    fn run(&self, program: &str, args: &[String]) -> ProbeFuture {
        let k = key(
            program,
            &args.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
        );
        let out = self.responses.get(&k).cloned();
        Box::pin(async move { out })
    }
}

fn mock_with(responses: Vec<(&str, Vec<&str>, bool, &str)>) -> MockProbe {
    let mut map = HashMap::new();
    for (program, args, success, stdout) in responses {
        map.insert(
            key(program, &args),
            ProbeOutput {
                success,
                stdout: stdout.to_owned(),
            },
        );
    }
    MockProbe { responses: map }
}

#[test]
fn version_gate_rejects_39_and_4_x_accepts_311_plus() {
    assert!(!version_ok("3.9.6"), "stock macOS python3 must be rejected");
    assert!(version_ok("3.11.9"));
    assert!(version_ok("3.12.13"));
    assert!(!version_ok("4.0.1"));
    assert!(!version_ok("2.7.18"));
    assert!(!version_ok("garbage"));
}

#[test]
fn candidate_enumeration_orders_versioned_names_first() {
    let dirs = std::env::join_paths([
        PathBuf::from("/usr/bin"),
        PathBuf::from("/opt/homebrew/bin"),
    ])
    .unwrap();
    let cands = python_candidates(TargetOs::Unix, Some(&dirs));
    let names: Vec<String> = cands
        .iter()
        .filter_map(|c| match c {
            Candidate::Direct(p) => p.file_name().map(|n| n.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    assert_eq!(&names[0], "python3.14");
    assert_eq!(&names[3], "python3.11");
    assert_eq!(&names[4], "python3");
    assert!(!names.contains(&"chibi".to_owned()));
}

#[test]
fn windows_candidates_end_with_py_launcher() {
    let cands = python_candidates(TargetOs::Windows, Some(&std::ffi::OsString::from("")));
    assert!(matches!(cands.last(), Some(Candidate::PyLauncher)));
}

fn facts(python: bool, pipx: bool, em: bool) -> Facts {
    Facts {
        python: python.then(|| PythonInfo {
            program: "/usr/local/bin/python3.12".to_owned(),
            prefix_args: vec![],
            version: "3.12.13".to_owned(),
        }),
        pipx_ok: pipx,
        pipx_bin_dir: None,
        externally_managed: em,
    }
}

#[test]
fn ladder_prefers_pipx_then_venv() {
    assert_eq!(
        first_applicable_rung(&facts(true, true, true)),
        Some(Rung::Pipx)
    );
    assert_eq!(
        first_applicable_rung(&facts(true, false, true)),
        Some(Rung::Venv)
    );
}

#[test]
fn ladder_requires_python() {
    assert_eq!(first_applicable_rung(&Facts::default()), None);
    assert!(applicable_rungs(&Facts::default()).is_empty());
}

#[test]
fn pip_user_only_when_not_externally_managed() {
    let em = facts(true, false, true);
    assert!(!applicable_rungs(&em).contains(&Rung::PipUser));
    let not_em = facts(true, false, false);
    assert!(applicable_rungs(&not_em).contains(&Rung::PipUser));
}

#[test]
fn break_system_packages_is_always_last() {
    let f = facts(true, false, false);
    let rungs = applicable_rungs(&f);
    assert_eq!(rungs.last(), Some(&Rung::BreakSystemPackages));
    assert_eq!(
        next_applicable_rung(Rung::PipUser, &f),
        Some(Rung::BreakSystemPackages)
    );
}

#[test]
fn fallback_chain_skips_inapplicable_rungs() {
    let with_pipx = facts(true, true, true);
    assert_eq!(
        next_applicable_rung(Rung::Pipx, &with_pipx),
        Some(Rung::Venv)
    );
    let em = facts(true, false, true);
    assert_eq!(
        next_applicable_rung(Rung::Venv, &em),
        Some(Rung::BreakSystemPackages),
        "externally-managed: pip --user is skipped"
    );
    let not_em = facts(true, false, false);
    assert_eq!(
        next_applicable_rung(Rung::Venv, &not_em),
        Some(Rung::PipUser)
    );
}

#[test]
fn rung_commands_use_package_chibi_bot() {
    let py = PythonInfo {
        program: "/usr/local/bin/python3.12".to_owned(),
        prefix_args: vec![],
        version: "3.12.13".to_owned(),
    };
    let venv = PathBuf::from("/data/chibi-tui/venv");
    let pipx = rung_commands(Rung::Pipx, InstallMode::Install, &py, &venv);
    assert!(pipx[0].args.contains(&PACKAGE.to_owned()));
    assert_eq!(pipx[0].program, "pipx");
    let venv_cmds = rung_commands(Rung::Venv, InstallMode::Install, &py, &venv);
    assert_eq!(
        venv_cmds.len(),
        2,
        "venv rung creates venv then pips inside"
    );
    assert!(venv_cmds[0].args.contains(&venv.display().to_string()));
    assert!(venv_cmds[1].program.starts_with("/data/chibi-tui/venv"));
    assert!(venv_cmds[1].args.contains(&PACKAGE.to_owned()));
    let user = rung_commands(Rung::PipUser, InstallMode::Install, &py, &venv);
    assert!(user[0].args.contains(&"--user".to_owned()));
    assert!(!user[0].args.contains(&"--break-system-packages".to_owned()));
    let bsp = rung_commands(Rung::BreakSystemPackages, InstallMode::Install, &py, &venv);
    assert!(bsp[0].args.contains(&"--break-system-packages".to_owned()));
    assert!(bsp[0].args.contains(&PACKAGE.to_owned()));
}

#[test]
fn pipx_mode_argv_covers_install_upgrade_reinstall() {
    let py = PythonInfo {
        program: "/usr/local/bin/python3.12".to_owned(),
        prefix_args: vec![],
        version: "3.12.13".to_owned(),
    };
    let venv = PathBuf::from("/data/chibi-desktop/venv");
    let upgrade = rung_commands(Rung::Pipx, InstallMode::Upgrade, &py, &venv);
    assert_eq!(upgrade.len(), 1);
    assert_eq!(
        upgrade[0].args,
        vec![
            "upgrade".to_owned(),
            "--python".to_owned(),
            "/usr/local/bin/python3.12".to_owned(),
            PACKAGE.to_owned(),
        ]
    );
    let reinstall = rung_commands(Rung::Pipx, InstallMode::Reinstall, &py, &venv);
    assert_eq!(
        reinstall[0].args,
        vec![
            "install".to_owned(),
            "--force".to_owned(),
            "--python".to_owned(),
            "/usr/local/bin/python3.12".to_owned(),
            PACKAGE.to_owned(),
        ]
    );
    // Non-pipx rungs ignore the mode: the manager refuses non-install modes
    // for them before any command is built.
    let venv_reinstall = rung_commands(Rung::Venv, InstallMode::Reinstall, &py, &venv);
    assert_eq!(
        venv_reinstall,
        rung_commands(Rung::Venv, InstallMode::Install, &py, &venv)
    );
}

#[test]
fn install_mode_ids_round_trip() {
    for mode in [
        InstallMode::Install,
        InstallMode::Upgrade,
        InstallMode::Reinstall,
    ] {
        assert_eq!(InstallMode::from_id(mode.id()), Some(mode));
    }
    assert_eq!(InstallMode::from_id("nope"), None);
    assert_eq!(InstallMode::default(), InstallMode::Install);
}

#[tokio::test]
async fn pipx_editable_reads_the_saved_pip_args() {
    let editable = mock_with(vec![(
        "pipx",
        vec!["list", "--json"],
        true,
        r#"{"pipx_spec_version":"1.6","venvs":{"chibi-bot":{"metadata":{"main_package":{"package":"chibi-bot","package_or_url":"/src/chibi","pip_args":["--force-reinstall","--editable"]}}}}}"#,
    )]);
    assert_eq!(
        pipx_editable(&editable, PACKAGE).await,
        PipxEditable::Yes,
        "an editable local checkout is reported honestly"
    );
    let plain = mock_with(vec![(
        "pipx",
        vec!["list", "--json"],
        true,
        r#"{"pipx_spec_version":"1.6","venvs":{"chibi-bot":{"metadata":{"main_package":{"package":"chibi-bot","package_or_url":"chibi-bot","pip_args":[]}}}}}"#,
    )]);
    assert_eq!(pipx_editable(&plain, PACKAGE).await, PipxEditable::No);
}

#[tokio::test]
async fn pipx_editable_reports_unknown_on_failure_and_garbage() {
    let failed = mock_with(vec![("pipx", vec!["list", "--json"], false, "")]);
    assert_eq!(pipx_editable(&failed, PACKAGE).await, PipxEditable::Unknown);
    let garbage = mock_with(vec![("pipx", vec!["list", "--json"], true, "not json")]);
    assert_eq!(
        pipx_editable(&garbage, PACKAGE).await,
        PipxEditable::Unknown
    );
    let missing = mock_with(vec![(
        "pipx",
        vec!["list", "--json"],
        true,
        r#"{"venvs":{}}"#,
    )]);
    assert_eq!(pipx_editable(&missing, PACKAGE).await, PipxEditable::No);
}

#[tokio::test]
async fn pipx_editable_without_a_pipx_answer_is_unknown() {
    let silent = mock_with(vec![]);
    assert_eq!(pipx_editable(&silent, PACKAGE).await, PipxEditable::Unknown);
}

/// `pipx list --json` as the owner's machine answered it: the venv was frozen
/// from a local checkout (`package_or_url` names the path, `pip_args` is
/// empty, so the origin must be read from `package_or_url`).
const REAL_PIPX_LIST: &str = include_str!("../../tests/fixtures/pipx_list_chibi_bot.json");

#[test]
fn parse_pipx_venv_reads_the_real_machine_payload() {
    let venv = parse_pipx_venv(REAL_PIPX_LIST, PACKAGE).expect("the real listing names chibi-bot");
    assert_eq!(
        venv.package_or_url, "/Users/sergio/Develop/personal/chibi",
        "the frozen venv records the local checkout it was built from"
    );
    assert_eq!(venv.package_version.as_deref(), Some("1.23.3"));
    assert!(
        venv.pip_args.is_empty(),
        "a frozen local install carries no pip args: the spec, not the args, says where it came from"
    );
    assert_eq!(
        venv.advertised_binary.as_deref(),
        Some(Path::new(
            "/Users/sergio/.local/pipx/venvs/chibi-bot/bin/chibi"
        )),
        "app_paths[0].__Path__ is the venv console script"
    );
}

#[test]
fn parse_pipx_venv_names_no_other_package() {
    assert_eq!(parse_pipx_venv(REAL_PIPX_LIST, "chibi"), None);
    assert_eq!(parse_pipx_venv("not json", PACKAGE), None);
}

#[tokio::test]
async fn pipx_venv_reads_the_venv_through_the_probe() {
    let exec = mock_with(vec![("pipx", vec!["list", "--json"], true, REAL_PIPX_LIST)]);
    let venv = pipx_venv(&exec, PACKAGE).await.expect("pipx answered");
    assert_eq!(venv.package_version.as_deref(), Some("1.23.3"));
    let failed = mock_with(vec![("pipx", vec!["list", "--json"], false, "")]);
    assert_eq!(
        pipx_venv(&failed, PACKAGE).await,
        None,
        "a failed pipx cannot tell where the venv came from"
    );
    let silent = mock_with(vec![]);
    assert_eq!(pipx_venv(&silent, PACKAGE).await, None);
}

#[test]
fn spec_origin_reads_the_registry_name_and_local_paths_apart() {
    assert_eq!(
        spec_origin(Some("/Users/sergio/Develop/personal/chibi"), PACKAGE),
        VenvSpecOrigin::LocalPath
    );
    assert_eq!(
        spec_origin(Some("chibi-bot"), PACKAGE),
        VenvSpecOrigin::PyPi
    );
    for registry_spec in [
        "chibi_bot",
        "chibi.bot",
        "chibi-bot[voice]",
        "chibi-bot==1.23.4",
    ] {
        assert_eq!(
            spec_origin(Some(registry_spec), PACKAGE),
            VenvSpecOrigin::PyPi,
            "{registry_spec} names the registry package"
        );
    }
    for remote_spec in [
        "https://example.test/chibi_bot-1.0.whl",
        "git+https://github.test/s-nagaev/chibi.git",
        "chibi-bot @ git+https://github.test/s-nagaev/chibi.git",
    ] {
        assert_eq!(
            spec_origin(Some(remote_spec), PACKAGE),
            VenvSpecOrigin::Url,
            "{remote_spec} is not the registry and not a local path"
        );
    }
    assert_eq!(
        spec_origin(Some("file:///Users/sergio/Develop/personal/chibi"), PACKAGE),
        VenvSpecOrigin::LocalPath
    );
    assert_eq!(
        spec_origin(Some(r"C:\src\chibi"), PACKAGE),
        VenvSpecOrigin::LocalPath
    );
    assert_eq!(
        spec_origin(Some("~/src/chibi"), PACKAGE),
        VenvSpecOrigin::LocalPath
    );
    assert_eq!(spec_origin(None, PACKAGE), VenvSpecOrigin::Unknown);
    assert_eq!(spec_origin(Some("   "), PACKAGE), VenvSpecOrigin::Unknown);
    assert_eq!(
        spec_origin(Some("some-other-package"), PACKAGE),
        VenvSpecOrigin::Unknown,
        "a spec that names neither the package nor a path is not a registry install"
    );
}

#[test]
fn spec_origin_ids_are_the_wire_values() {
    assert_eq!(VenvSpecOrigin::PyPi.id(), "pypi");
    assert_eq!(VenvSpecOrigin::LocalPath.id(), "localPath");
    assert_eq!(VenvSpecOrigin::Url.id(), "url");
    assert_eq!(VenvSpecOrigin::Unknown.id(), "unknown");
}

#[test]
fn classify_backend_source_reads_the_resolved_binary_whole_path() {
    let pipx_binary = Path::new("/Users/sergio/.local/pipx/venvs/chibi-bot/bin/chibi");
    let app_venv_binary =
        Path::new("/Users/sergio/Library/Application Support/chibi-desktop/venv/bin/chibi");
    let pyenv_binary = Path::new("/Users/sergio/.pyenv/versions/3.11.9/bin/chibi");

    assert_eq!(
        classify_backend_source(Some(pipx_binary), false, Some(pipx_binary), app_venv_binary),
        BackendSource::PipxVenv
    );
    assert_eq!(
        classify_backend_source(
            Some(app_venv_binary),
            false,
            Some(pipx_binary),
            app_venv_binary
        ),
        BackendSource::AppVenv
    );
    assert_eq!(
        classify_backend_source(
            Some(pyenv_binary),
            false,
            Some(pipx_binary),
            app_venv_binary
        ),
        BackendSource::System,
        "a pyenv install is neither of the two binaries the app manages"
    );
    assert_eq!(
        classify_backend_source(None, false, Some(pipx_binary), app_venv_binary),
        BackendSource::Unknown,
        "a bare `chibi` from PATH has no path to compare"
    );
    assert_eq!(
        classify_backend_source(Some(pipx_binary), true, Some(pipx_binary), app_venv_binary),
        BackendSource::Unknown,
        "a CHIBI_BACKEND_BIN override outranks the persisted path: repointing changes nothing"
    );
}

#[test]
fn classify_backend_source_never_assumes_pyenv_when_pipx_did_not_answer() {
    let app_venv_binary = Path::new("/data/chibi-desktop/venv/bin/chibi");
    let pyenv_binary = Path::new("/Users/sergio/.pyenv/versions/3.11.9/bin/chibi");
    assert_eq!(
        classify_backend_source(Some(pyenv_binary), false, None, app_venv_binary),
        BackendSource::Unknown,
        "without the pipx answer an unmanaged-looking path could still be the pipx venv binary"
    );
    assert_eq!(
        classify_backend_source(Some(app_venv_binary), false, None, app_venv_binary),
        BackendSource::AppVenv,
        "the app venv binary is a path this app knows without asking pipx"
    );
}

#[cfg(unix)]
#[test]
fn classify_backend_source_resolves_the_pipx_bin_dir_symlink() {
    let root = std::env::temp_dir().join(format!("chibi-origin-{}", uuid::Uuid::new_v4()));
    let venv_bin = root.join("venvs").join("chibi-bot").join("bin");
    let link_dir = root.join("bin");
    std::fs::create_dir_all(&venv_bin).unwrap();
    std::fs::create_dir_all(&link_dir).unwrap();
    let script = venv_bin.join("chibi");
    std::fs::write(&script, "#!/bin/sh\n").unwrap();
    let link = link_dir.join("chibi");
    std::os::unix::fs::symlink(&script, &link).unwrap();

    assert_eq!(
        classify_backend_source(
            Some(&link),
            false,
            Some(&script),
            &root.join("app-venv").join("bin").join("chibi"),
        ),
        BackendSource::PipxVenv,
        "pipx links its console script into the pipx bin dir, and that link is what the installer persists"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn backend_source_ids_are_the_wire_values() {
    assert_eq!(BackendSource::PipxVenv.id(), "pipxVenv");
    assert_eq!(BackendSource::AppVenv.id(), "appVenv");
    assert_eq!(BackendSource::System.id(), "system");
    assert_eq!(BackendSource::Unknown.id(), "unknown");
}

#[test]
fn log_tail_strips_ansi_and_splits_carriage_returns() {
    let mut tail = LogTail::new(10);
    tail.push("\u{1b}[31mCollecting chibi-bot\u{1b}[0m\r  Downloading pkg-1.0.whl (2 MB)\r");
    let lines = tail.tail(10);
    assert!(lines.iter().all(|l| !l.contains('\u{1b}')));
    assert!(lines.iter().any(|l| l.contains("Collecting chibi-bot")));
    assert!(lines.iter().any(|l| l.contains("Downloading pkg-1.0.whl")));
}

#[test]
fn log_tail_is_bounded() {
    let mut tail = LogTail::new(5);
    for i in 0..20 {
        tail.push(&format!("line {i}"));
    }
    assert_eq!(tail.tail(100).len(), 5);
    assert!(tail.tail(1)[0].contains("line 19"));
}

#[tokio::test]
async fn mock_discovery_finds_pipx_and_rejects_old_python() {
    let exec = mock_with(vec![
        (
            "/usr/bin/python3",
            vec!["-c", VERSION_CODE],
            true,
            "3.9.6\n",
        ),
        (
            "/opt/homebrew/bin/python3.12",
            vec!["-c", VERSION_CODE],
            true,
            "3.12.13\n",
        ),
        ("pipx", vec!["--version"], true, "1.6.0\n"),
        (
            "pipx",
            vec!["environment", "--value", "PIPX_BIN_DIR"],
            true,
            "/Users/u/.local/bin\n",
        ),
        (
            "/opt/homebrew/bin/python3.12",
            vec!["-c", EXTERNALLY_MANAGED_CODE],
            true,
            "True\n",
        ),
    ]);
    let f = discover(&exec, TargetOs::Unix).await;
    let py = f.python.clone().expect("3.12 candidate must be found");
    assert_eq!(py.version, "3.12.13");
    assert!(f.pipx_ok);
    assert!(f.externally_managed);
    assert_eq!(first_applicable_rung(&f), Some(Rung::Pipx));
}

#[tokio::test]
async fn mock_discovery_reports_no_python_when_all_fail() {
    let exec = mock_with(vec![]);
    let f = discover(&exec, TargetOs::Unix).await;
    assert!(f.python.is_none());
    assert_eq!(first_applicable_rung(&f), None);
}

/// Probe mock that answers the canned `-c` probe codes for ANY program,
/// so `discover` is testable without knowing the host's candidate paths
/// (PATH-dependent enumeration stays opaque; only the canned answers
/// matter). `versions` are handed out in order, one per interpreter
/// probe, so the version gate's skip-to-next-candidate path is
/// observable too.
struct AnyProbe {
    versions: std::sync::Arc<std::sync::Mutex<Vec<&'static str>>>,
    externally_managed: Option<&'static str>,
    pipx_version_ok: bool,
    pipx_bin_dir: Option<&'static str>,
}

impl AnyProbe {
    fn new(versions: Vec<&'static str>, externally_managed: Option<&'static str>) -> Self {
        Self {
            versions: std::sync::Arc::new(std::sync::Mutex::new(versions)),
            externally_managed,
            pipx_version_ok: false,
            pipx_bin_dir: None,
        }
    }

    fn with_pipx(mut self, bin_dir: Option<&'static str>) -> Self {
        self.pipx_version_ok = true;
        self.pipx_bin_dir = bin_dir;
        self
    }
}

impl ProbeExec for AnyProbe {
    fn run(&self, program: &str, args: &[String]) -> ProbeFuture {
        let pipx_version_ok = self.pipx_version_ok;
        let pipx_bin_dir = self.pipx_bin_dir;
        let externally_managed = self.externally_managed;
        // Version answers are handed out one per interpreter probe; the
        // queue lives behind a shared mutex because the trait takes
        // `&self` and returns a `'static` future (discovery is
        // sequential, so the lock is never contended).
        let versions = std::sync::Arc::clone(&self.versions);
        // Match keys are computed OUTSIDE the future: the future must be
        // 'static, and `program`/`args` only borrow the call site.
        let is_version_probe = args.last().is_some_and(|a| a == VERSION_CODE);
        let is_em_probe = args.last().is_some_and(|a| a == EXTERNALLY_MANAGED_CODE);
        let is_pipx_version = program == "pipx" && args == ["--version".to_owned()];
        let is_pipx_env = program == "pipx"
            && args
                == [
                    "environment".to_owned(),
                    "--value".to_owned(),
                    "PIPX_BIN_DIR".to_owned(),
                ];
        Box::pin(async move {
            let out = if is_version_probe {
                let mut q = versions.lock().unwrap();
                if q.is_empty() {
                    None
                } else {
                    Some(ProbeOutput {
                        success: true,
                        stdout: format!("{}\n", q.remove(0)),
                    })
                }
            } else if is_em_probe {
                Some(match externally_managed {
                    Some(flag) => ProbeOutput {
                        success: true,
                        stdout: format!("{flag}\n"),
                    },
                    // Probe failure (spawn error / timeout) must read
                    // exactly like "not externally managed".
                    None => ProbeOutput {
                        success: false,
                        stdout: String::new(),
                    },
                })
            } else if is_pipx_version {
                Some(ProbeOutput {
                    success: pipx_version_ok,
                    stdout: if pipx_version_ok {
                        "1.6.0\n".into()
                    } else {
                        String::new()
                    },
                })
            } else if is_pipx_env {
                pipx_bin_dir.map(|d| ProbeOutput {
                    success: true,
                    stdout: format!("{d}\n"),
                })
            } else {
                None
            };
            out
        })
    }
}

#[tokio::test]
async fn discover_pep668_marker_drives_the_pip_user_rung() {
    // Externally-managed interpreter (PEP 668 marker present): the
    // `pip --user` rung is never offered, even as a fallback.
    let mut exec = AnyProbe::new(vec!["3.12.4"], Some("True"));
    let f = discover(&exec, TargetOs::Unix).await;
    assert!(f.python.is_some());
    assert!(f.externally_managed, "marker=True must be reported");
    assert!(!applicable_rungs(&f).contains(&Rung::PipUser));
    assert_eq!(
        next_applicable_rung(Rung::Venv, &f),
        Some(Rung::BreakSystemPackages)
    );

    // Marker absent (`False`): `pip --user` becomes a legal fallback.
    *exec.versions.lock().unwrap() = vec!["3.12.4"];
    exec.externally_managed = Some("False");
    let f = discover(&exec, TargetOs::Unix).await;
    assert!(!f.externally_managed);
    assert_eq!(next_applicable_rung(Rung::Venv, &f), Some(Rung::PipUser));

    // Marker probe itself fails (no output): the safe reading is
    // "not externally managed": the rung stays available.
    *exec.versions.lock().unwrap() = vec!["3.12.4"];
    exec.externally_managed = None;
    let f = discover(&exec, TargetOs::Unix).await;
    assert!(!f.externally_managed);
    assert!(applicable_rungs(&f).contains(&Rung::PipUser));
}

#[tokio::test]
async fn discover_rejects_too_old_interpreter_and_takes_the_next_candidate() {
    let exec = AnyProbe::new(vec!["3.9.6", "3.13.1"], Some("False"));
    let f = discover(&exec, TargetOs::Unix).await;
    let py = f.python.expect("second candidate must pass the gate");
    assert_eq!(py.version, "3.13.1", "3.9.6 must be skipped by the gate");
}

#[tokio::test]
async fn pipx_shim_without_backing_install_falls_through_to_venv() {
    // A pyenv-style shim that exits nonzero on `pipx --version` is NOT a
    // working pipx: the ladder must not offer the pipx rung.
    let exec = AnyProbe::new(vec!["3.12.4"], Some("False"));
    let f = discover(&exec, TargetOs::Unix).await;
    assert!(!f.pipx_ok);
    assert_eq!(first_applicable_rung(&f), Some(Rung::Venv));
    assert!(!applicable_rungs(&f).contains(&Rung::Pipx));
}

#[tokio::test]
async fn pipx_bin_dir_query_failure_keeps_the_pipx_rung() {
    // pipx works but the PIPX_BIN_DIR query failed: the rung stays
    // applicable, binary resolution later degrades to ~/.local/bin.
    let exec = AnyProbe::new(vec!["3.12.4"], Some("False")).with_pipx(None);
    let f = discover(&exec, TargetOs::Unix).await;
    assert!(f.pipx_ok);
    assert_eq!(f.pipx_bin_dir, None);
    assert_eq!(first_applicable_rung(&f), Some(Rung::Pipx));
}

/// Full ladder-transition matrix: every (pipx availability × PEP 668)
/// combination, walked from the first rung to exhaustion. This pins the
/// complete branch surface of the fallback chain.
#[test]
fn ladder_transition_matrix_walks_every_rung_branch() {
    let scenarios: [(bool, bool); 4] = [
        (true, true),   // pipx + externally-managed
        (true, false),  // pipx + not externally-managed
        (false, true),  // no pipx + externally-managed
        (false, false), // no pipx + not externally-managed
    ];
    for (pipx, em) in scenarios {
        let f = facts(true, pipx, em);
        let mut chain = Vec::new();
        let mut current = first_applicable_rung(&f);
        while let Some(rung) = current {
            chain.push(rung);
            current = next_applicable_rung(rung, &f);
        }
        // pipx first only when the probe passed; venv always present;
        // bsp always last; pip --user only when not externally-managed.
        assert_eq!(
            chain.last(),
            Some(&Rung::BreakSystemPackages),
            "{pipx}/{em}"
        );
        assert!(chain.contains(&Rung::Venv), "{pipx}/{em}");
        assert_eq!(chain.contains(&Rung::Pipx), pipx, "{pipx}/{em}");
        assert_eq!(chain.contains(&Rung::PipUser), !em, "{pipx}/{em}");
        assert_eq!(
            chain.first(),
            Some(if pipx { &Rung::Pipx } else { &Rung::Venv })
        );
        // Rung 4 (`--break-system-packages`) is reachable ONLY as an
        // explicit next-step after a failed earlier rung, never as the
        // initial offer.
        assert_ne!(first_applicable_rung(&f), Some(Rung::BreakSystemPackages));
    }
    // Explicit opt-in walk: venv fails on an externally-managed
    // interpreter → the ONLY next offer is the warned last resort.
    let em = facts(true, false, true);
    assert_eq!(
        next_applicable_rung(Rung::Venv, &em),
        Some(Rung::BreakSystemPackages)
    );
}

#[tokio::test]
async fn verify_binary_requires_a_successful_stdio_help_run() {
    let bin = Path::new("/fake/bin/chibi");
    let ok = mock_with(vec![(
        "/fake/bin/chibi",
        vec!["stdio", "--help"],
        true,
        "usage: chibi stdio\n",
    )]);
    assert!(verify_binary(&ok, bin).await);

    let failing = mock_with(vec![(
        "/fake/bin/chibi",
        vec!["stdio", "--help"],
        false,
        "",
    )]);
    assert!(!verify_binary(&failing, bin).await, "exit != 0 must fail");

    let unreachable = mock_with(vec![]);
    assert!(
        !verify_binary(&unreachable, bin).await,
        "spawn failure must fail"
    );
}
