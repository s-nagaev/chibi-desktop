//! Tests for the origin fields `get_backend_info` reports: the four source
//! states, the venv spec origin and the probe budget (the host's pipx is never
//! shelled out to).

use std::path::{Path, PathBuf};
use std::time::Duration;

use chibi_client::backend_install::{ProbeExec, ProbeFuture, ProbeOutput};

use super::test_state;
use crate::commands::origin_fields;

/// A `pipx list --json` answer of a registry install.
const PIPX_LIST_PYPI: &str = r#"{"pipx_spec_version":"0.1","venvs":{"chibi-bot":{"metadata":{"main_package":{"app_paths":[{"__Path__":"/home/dev/.local/pipx/venvs/chibi-bot/bin/chibi","__type__":"Path"}],"package":"chibi-bot","package_or_url":"chibi-bot","package_version":"1.23.4","pip_args":[]}}}}}"#;

/// A `pipx list --json` answer of a venv frozen from a local checkout: the
/// spec names the path while `pip_args` is empty.
const PIPX_LIST_LOCAL: &str = r#"{"pipx_spec_version":"0.1","venvs":{"chibi-bot":{"metadata":{"main_package":{"app_paths":[{"__Path__":"/home/dev/.local/pipx/venvs/chibi-bot/bin/chibi","__type__":"Path"}],"package":"chibi-bot","package_or_url":"/home/dev/src/chibi","package_version":"1.23.3","pip_args":[]}}}}}"#;

/// Probe executor answering a canned `pipx` response after a fixed delay.
struct CannedPipx {
    answer: Option<ProbeOutput>,
    delay: Duration,
}

impl CannedPipx {
    fn answering(body: &str) -> Self {
        Self {
            answer: Some(ProbeOutput {
                success: true,
                stdout: body.to_owned(),
            }),
            delay: Duration::ZERO,
        }
    }

    fn failing() -> Self {
        Self {
            answer: None,
            delay: Duration::ZERO,
        }
    }
}

impl ProbeExec for CannedPipx {
    fn run(&self, _program: &str, _args: &[String]) -> ProbeFuture {
        let answer = self.answer.clone();
        let delay = self.delay;
        Box::pin(async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            answer
        })
    }
}

fn pipx_venv_fixture() -> chibi_client::backend_install::PipxVenv {
    chibi_client::backend_install::PipxVenv {
        package_or_url: "chibi-bot".to_owned(),
        package_version: Some("1.23.4".to_owned()),
        pip_args: Vec::new(),
        advertised_binary: Some(PathBuf::from(
            "/home/dev/.local/pipx/venvs/chibi-bot/bin/chibi",
        )),
    }
}

#[test]
fn origin_fields_classify_the_four_backend_sources() {
    let app_venv_binary = Path::new("/home/dev/.local/share/chibi-desktop/venv/bin/chibi");
    let venv = pipx_venv_fixture();
    let pipx_binary = venv
        .advertised_binary
        .clone()
        .expect("the fixture advertises its console script");

    let pipx = origin_fields(Some(&pipx_binary), false, app_venv_binary, Some(&venv));
    assert_eq!(pipx.backend_source, "pipxVenv");
    assert_eq!(pipx.spec.as_deref(), Some("chibi-bot"));
    assert_eq!(pipx.spec_origin, "pypi");
    assert_eq!(pipx.spec_version.as_deref(), Some("1.23.4"));

    let app = origin_fields(Some(app_venv_binary), false, app_venv_binary, Some(&venv));
    assert_eq!(app.backend_source, "appVenv");

    let system = origin_fields(
        Some(Path::new("/usr/local/bin/chibi")),
        false,
        app_venv_binary,
        Some(&venv),
    );
    assert_eq!(system.backend_source, "system");

    let bare = origin_fields(None, false, app_venv_binary, Some(&venv));
    assert_eq!(bare.backend_source, "unknown");
}

#[test]
fn origin_fields_report_a_local_venv_spec() {
    let venv = chibi_client::backend_install::PipxVenv {
        package_or_url: "/Users/sergio/Develop/personal/chibi".to_owned(),
        package_version: Some("1.23.3".to_owned()),
        pip_args: Vec::new(),
        advertised_binary: Some(PathBuf::from(
            "/Users/sergio/.local/pipx/venvs/chibi-bot/bin/chibi",
        )),
    };
    let fields = origin_fields(
        Some(Path::new("/Users/sergio/.pyenv/versions/3.11.9/bin/chibi")),
        false,
        Path::new("/data/chibi-desktop/venv/bin/chibi"),
        Some(&venv),
    );
    assert_eq!(fields.spec_origin, "localPath");
    assert_eq!(
        fields.spec.as_deref(),
        Some("/Users/sergio/Develop/personal/chibi"),
        "the UI names the path the venv was built from"
    );
    assert_eq!(fields.spec_version.as_deref(), Some("1.23.3"));
    assert_eq!(fields.backend_source, "system");
}

#[test]
fn origin_fields_tell_nothing_when_pipx_did_not_answer() {
    let app_venv_binary = Path::new("/data/chibi-desktop/venv/bin/chibi");
    let fields = origin_fields(None, false, app_venv_binary, None);
    assert_eq!(fields.spec, None);
    assert_eq!(
        fields.spec_origin, "unknown",
        "no answer is never read as a registry install"
    );
    assert_eq!(fields.spec_version, None);
    assert_eq!(fields.backend_source, "unknown");
}

#[test]
fn origin_fields_read_the_env_override_as_unknown() {
    let app_venv_binary = Path::new("/data/chibi-desktop/venv/bin/chibi");
    let venv = pipx_venv_fixture();
    let pipx_binary = venv.advertised_binary.clone().expect("fixture binary");
    let fields = origin_fields(Some(&pipx_binary), true, app_venv_binary, Some(&venv));
    assert_eq!(
        fields.backend_source, "unknown",
        "an override outranks the persisted path, so its origin cannot be repointed"
    );
}

#[tokio::test]
async fn backend_info_carries_the_origin_probe_fields() {
    let (state, root) = test_state("backend-info-origin").await;
    let info = state
        .backend_info_within(
            &CannedPipx::answering(PIPX_LIST_PYPI),
            Duration::from_secs(1),
        )
        .await;
    assert_eq!(info.venv_spec.as_deref(), Some("chibi-bot"));
    assert_eq!(info.venv_spec_origin, "pypi");
    assert_eq!(info.venv_spec_version.as_deref(), Some("1.23.4"));
    assert!(
        ["pipxVenv", "appVenv", "system", "unknown"].contains(&info.backend_source.as_str()),
        "the source is one of the four wire ids, got {}",
        info.backend_source
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn backend_info_reads_a_frozen_local_venv_as_a_local_spec() {
    let (state, root) = test_state("backend-info-local").await;
    let info = state
        .backend_info_within(
            &CannedPipx::answering(PIPX_LIST_LOCAL),
            Duration::from_secs(1),
        )
        .await;
    assert_eq!(
        info.venv_spec.as_deref(),
        Some("/home/dev/src/chibi"),
        "the frozen venv keeps naming the checkout it was built from"
    );
    assert_eq!(info.venv_spec_origin, "localPath");
    assert_eq!(info.venv_spec_version.as_deref(), Some("1.23.3"));
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn backend_info_tells_nothing_when_the_probe_fails() {
    let (state, root) = test_state("backend-info-failed").await;
    let info = state
        .backend_info_within(&CannedPipx::failing(), Duration::from_secs(1))
        .await;
    assert_eq!(info.venv_spec, None);
    assert_eq!(info.venv_spec_origin, "unknown");
    assert_eq!(info.venv_spec_version, None);
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn backend_info_is_bounded_by_the_probe_budget() {
    let (state, root) = test_state("backend-info-timeout").await;
    let slow = CannedPipx {
        answer: Some(ProbeOutput {
            success: true,
            stdout: PIPX_LIST_PYPI.to_owned(),
        }),
        delay: Duration::from_secs(30),
    };
    let info = state
        .backend_info_within(&slow, Duration::from_millis(20))
        .await;
    assert_eq!(
        info.venv_spec, None,
        "a probe that outruns the budget counts as no answer"
    );
    assert_eq!(info.venv_spec_origin, "unknown");
    std::fs::remove_dir_all(&root).unwrap();
}
