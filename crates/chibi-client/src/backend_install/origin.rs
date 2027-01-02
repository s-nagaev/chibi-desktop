//! Origin of the pipx venv and of the binary the app spawns.
//!
//! `pipx list --json` records what the `chibi-bot` venv was installed from
//! (`package_or_url`), the version inside it (`package_version`) and the
//! console script it advertises (`app_paths[0].__Path__`). The app compares
//! that advertised binary, and the app-owned venv rung binary, against the
//! resolved program by whole path, so it can say which of them is actually
//! running instead of guessing.
//!
//! Two rules keep the answer honest:
//!
//! * a pipx that fails, times out or omits the venv leaves the origin
//!   [`VenvSpecOrigin::Unknown`] ("cannot tell"), never a default of "it came
//!   from PyPI";
//! * the spec origin is read from `package_or_url`, not from `pip_args`: a
//!   venv frozen from a local path carries an empty `pip_args` while
//!   `package_or_url` still names that path.

use std::path::{Path, PathBuf};

use super::ProbeExec;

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
    let Some(doc) = pipx_document(exec).await else {
        return PipxEditable::Unknown;
    };
    let pip_args = main_package(&doc, package)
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

/// What `pipx list --json` records for one package's venv.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PipxVenv {
    /// `package_or_url`: the bare package name for a registry install, or the
    /// local path / URL the venv was built from.
    pub package_or_url: String,
    /// `package_version` installed in the venv. This is the version an update
    /// would have to beat; the handshake version the backend reports is a
    /// separate fact (a backend may serve a hardcoded protocol-era version).
    pub package_version: Option<String>,
    /// Saved `pip_args` of the install.
    pub pip_args: Vec<String>,
    /// `app_paths[0].__Path__`: the console script inside the venv. `None`
    /// when the listing carries no app path.
    pub advertised_binary: Option<PathBuf>,
}

/// One `pipx list --json` read, parsed. `None` covers a missing pipx, a
/// failed command and a body that is not JSON: all three leave the caller
/// unable to tell.
async fn pipx_document(exec: &dyn ProbeExec) -> Option<serde_json::Value> {
    let out = exec
        .run("pipx", &["list".to_owned(), "--json".to_owned()])
        .await?;
    if !out.success {
        return None;
    }
    serde_json::from_str::<serde_json::Value>(out.stdout.trim()).ok()
}

/// One venv of the listing: `venvs.<package>.metadata.main_package`.
fn main_package<'a>(doc: &'a serde_json::Value, package: &str) -> Option<&'a serde_json::Value> {
    doc.get("venvs")?
        .get(package)?
        .get("metadata")?
        .get("main_package")
}

/// Parse a `pipx list --json` document into the venv facts of `package`
/// (`None` when the document names no such venv).
pub fn parse_pipx_venv(document: &str, package: &str) -> Option<PipxVenv> {
    let doc: serde_json::Value = serde_json::from_str(document).ok()?;
    parse_pipx_venv_doc(&doc, package)
}

/// [`parse_pipx_venv`] over an already parsed document.
fn parse_pipx_venv_doc(doc: &serde_json::Value, package: &str) -> Option<PipxVenv> {
    let main = main_package(doc, package)?;
    let package_or_url = main.get("package_or_url")?.as_str()?.to_owned();
    let package_version = main
        .get("package_version")
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let pip_args = main
        .get("pip_args")
        .and_then(|v| v.as_array())
        .map(|args| {
            args.iter()
                .filter_map(|arg| arg.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let advertised_binary = main
        .get("app_paths")
        .and_then(|v| v.as_array())
        .and_then(|paths| paths.first())
        .and_then(|entry| entry.get("__Path__"))
        .and_then(|path| path.as_str())
        .map(PathBuf::from);
    Some(PipxVenv {
        package_or_url,
        package_version,
        pip_args,
        advertised_binary,
    })
}

/// Ask pipx what the venv of `package` was installed from (one time-limited
/// `pipx list --json` read). `None` when pipx gave no usable answer.
pub async fn pipx_venv(exec: &dyn ProbeExec, package: &str) -> Option<PipxVenv> {
    let doc = pipx_document(exec).await?;
    parse_pipx_venv_doc(&doc, package)
}

/// Where the pipx venv's package came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VenvSpecOrigin {
    /// The registry: `package_or_url` names the package itself, so
    /// `pipx upgrade` reaches PyPI.
    PyPi,
    /// A local path (a checkout or a local archive): pipx rebuilds the venv
    /// from that path, it never reaches the registry.
    LocalPath,
    /// A remote spec that is not PyPI (a VCS or direct archive URL).
    Url,
    /// No usable answer: the origin cannot be told.
    Unknown,
}

impl VenvSpecOrigin {
    /// Stable wire id (`venvSpecOrigin`).
    pub fn id(self) -> &'static str {
        match self {
            VenvSpecOrigin::PyPi => "pypi",
            VenvSpecOrigin::LocalPath => "localPath",
            VenvSpecOrigin::Url => "url",
            VenvSpecOrigin::Unknown => "unknown",
        }
    }
}

/// Classify a saved `package_or_url` (pure). `package` is the name a registry
/// install would carry; anything that is not that name is a non-registry spec.
pub fn spec_origin(package_or_url: Option<&str>, package: &str) -> VenvSpecOrigin {
    let Some(spec) = package_or_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return VenvSpecOrigin::Unknown;
    };
    // PEP 508 direct reference: `<name> @ <url-or-path>`.
    if let Some((_, reference)) = spec.split_once(" @ ") {
        return spec_origin(Some(reference), package);
    }
    if spec.contains("://") {
        return if spec.starts_with("file://") {
            VenvSpecOrigin::LocalPath
        } else {
            VenvSpecOrigin::Url
        };
    }
    for prefix in ["git+", "hg+", "svn+", "bzr+"] {
        if spec.starts_with(prefix) {
            return VenvSpecOrigin::Url;
        }
    }
    if looks_like_a_path(spec) {
        return VenvSpecOrigin::LocalPath;
    }
    if normalized_name(spec_name(spec)) == normalized_name(package) {
        VenvSpecOrigin::PyPi
    } else {
        VenvSpecOrigin::Unknown
    }
}

/// Absolute, home-relative or explicitly relative filesystem path.
fn looks_like_a_path(spec: &str) -> bool {
    let bytes = spec.as_bytes();
    spec.starts_with('/')
        || spec.starts_with('~')
        || spec.starts_with("./")
        || spec.starts_with("../")
        || spec.starts_with('\\')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

/// The name part of a spec without extras or version specifiers:
/// `chibi-bot[voice]==1.23.4` names `chibi-bot`.
fn spec_name(spec: &str) -> &str {
    let end = spec
        .find(['[', '<', '>', '=', '!', '~', ';', ' ', '\t'])
        .unwrap_or(spec.len());
    &spec[..end]
}

/// PEP 503 name normalization: lowercase, every run of `-`, `_` and `.`
/// collapsed to a single `-`.
fn normalized_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut in_separator = false;
    for ch in name.trim().chars() {
        if matches!(ch, '-' | '_' | '.') {
            if !in_separator {
                out.push('-');
            }
            in_separator = true;
        } else {
            out.extend(ch.to_lowercase());
            in_separator = false;
        }
    }
    out
}

/// Where the binary the app resolves comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackendSource {
    /// The pipx venv binary: the console script the `chibi-bot` venv
    /// advertises in `pipx list --json`.
    PipxVenv,
    /// The app-owned venv rung: `<data_root>/venv/bin/chibi`.
    AppVenv,
    /// A path neither of those: a system or pyenv install the app does not
    /// manage.
    System,
    /// Cannot tell: a bare `chibi` from `PATH`, a `CHIBI_BACKEND_BIN`
    /// override (which outranks the persisted path, so repointing
    /// `backend.json` would change nothing), or a pipx probe that failed.
    Unknown,
}

impl BackendSource {
    /// Stable wire id (`backendSource`).
    pub fn id(self) -> &'static str {
        match self {
            BackendSource::PipxVenv => "pipxVenv",
            BackendSource::AppVenv => "appVenv",
            BackendSource::System => "system",
            BackendSource::Unknown => "unknown",
        }
    }
}

/// Classify the resolved backend program by whole-path comparison against the
/// two binaries the app manages.
///
/// A `CHIBI_BACKEND_BIN` override answers [`BackendSource::Unknown`]: it
/// outranks the persisted path, so repointing `backend.json` would change
/// nothing and the caller must not offer it. Without a pipx answer the pipx
/// binary is unknown, so a path that is not the app venv binary cannot be
/// told apart from it and the answer stays `Unknown` too.
pub fn classify_backend_source(
    resolved_program: Option<&Path>,
    env_override: bool,
    pipx_binary: Option<&Path>,
    app_venv_binary: &Path,
) -> BackendSource {
    if env_override {
        return BackendSource::Unknown;
    }
    let Some(resolved) = resolved_program else {
        return BackendSource::Unknown;
    };
    if same_binary(resolved, app_venv_binary) {
        return BackendSource::AppVenv;
    }
    match pipx_binary {
        Some(pipx) if same_binary(resolved, pipx) => BackendSource::PipxVenv,
        Some(_) => BackendSource::System,
        None => BackendSource::Unknown,
    }
}

/// Whole-path equality of two binaries. A symlink is resolved first: pipx
/// links its console script into the pipx bin dir, and that link is the path
/// the installer persists, so the link and the venv script are one binary.
fn same_binary(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    match (left.canonicalize(), right.canonicalize()) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}
