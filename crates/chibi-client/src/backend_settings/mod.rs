//! Lossless dotenv engine + key registry for the backend settings file
//! (`~/chibi-bot/settings`, the file the Python backend reads with
//! `python-dotenv`'s `dotenv_values()` at startup).
//!
//! This is the pure core consumed by both the pre-loop config screen and the
//! in-app config modal. It has no App/TUI/IO-side dependencies.
//!
//! # Why hand-rolled
//!
//! The file's comments *are* the user's documentation (~520 lines of prose vs
//! ~100 data lines), so a parse→re-serialize crate would destroy information.
//! The engine keeps a line-preserving model: untouched lines are written back
//! byte-exact, only edited records are rebuilt (see [`SettingsDoc`]).
//!
//! # Parse semantics
//!
//! Semantics mirror `python-dotenv` (the exact reader the backend uses):
//! `export ` prefix, whitespace trimming around key/`=`/value, double-quoted
//! values with escapes (which may span physical lines), single quotes literal,
//! inline comments stripped only when `#` follows whitespace, bare `#` glued
//! to a value survives, `${VAR}` passed through verbatim (we never
//! interpolate), `KEY=` parses to an *empty-but-set* value, duplicate keys
//! resolve last-wins. Original EOL kind, BOM and trailing-newline presence are
//! preserved; CRLF is tolerated.
//!
//! # Edit semantics
//!
//! * Set: patch the specific record, re-quoting the value when it contains
//!   ` #`, `"`, `\`, `${`, `=`, a newline, or leading/trailing whitespace.
//! * A commented-out key is **uncommented in place** on edit (the template
//!   header contract: a changed setting must be uncommented).
//! * Clear: comment the line out (`# KEY=old-value`), never write `KEY=`
//!   (which would parse as the empty string, i.e. *set*).
//! * Append (key absent): under the matching section banner when
//!   identifiable, else at EOF, preceded by a `# <description>` comment line.
//! * Unknown file keys are tolerated, preserved verbatim and never rewritten.
//!
//! # Secrets invariant
//!
//! Values of secret keys are plaintext on disk and live in this model.
//! **No `Debug`/`Display` implementation in this module ever exposes a
//! value**: `KeyLine`, `Line` and `SettingsDoc` implement redacted manual
//! `Debug` impls, and nothing here writes to the diagnostics ring buffer or
//! any log sink. Callers must not log rendered documents either.

mod doc;
mod io;
mod parser;
mod registry;
#[cfg(test)]
mod tests;

pub use doc::{Eol, KeyLine, Line, SettingsDoc, ValueState};
pub use io::{
    VENDORED_TEMPLATE, ensure_chibi_bot_dirs, generate_settings_text, load_settings, save_settings,
    settings_base_dir, settings_path, stat_settings, write_generated_settings,
};
pub use registry::{
    REGISTRY, TEMPLATE_ONLY_FORCED_DEFAULTS, registry_get, validate_doc, validate_value,
};

#[cfg(test)]
use io::strip_provenance_header;
#[cfg(test)]
use parser::serialize_value;
#[cfg(test)]
use registry::S12;
#[cfg(test)]
use std::path::Path;

use std::time::SystemTime;

use thiserror::Error;

// Errors

#[derive(Debug, Error)]
pub enum SettingsError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("settings file is not valid UTF-8")]
    NotUtf8,
    #[error("settings file changed on disk since it was loaded")]
    ChangedOnDisk,
    #[error("cannot determine the user home directory")]
    NoHomeDir,
}

/// File fingerprint captured on load and re-checked before save, so external
/// edits (user touching the file while the TUI is open) are never silently
/// overwritten.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileMeta {
    pub mtime: SystemTime,
    pub len: u64,
}

/// Value kind of a registry key, driving client-side validation and the UI
/// editor shape. The backend validates nothing at startup and type violations
/// are fatal at import (handshake "status 1"), so validation happens here.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    Secret,
    PlainStr,
    Bool,
    Enum(&'static [&'static str]),
    Int { min: i64, max: i64 },
    Float { min: f64, max: f64 },
    Path,
    Csv,
}

/// Registry group (mirrors the template's section layout).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Group {
    /// Template §2: provider API keys.
    ProviderKeys,
    /// Template §3: Suno / ElevenLabs.
    MediaProviders,
    /// Template §12: web/search integration keys (Jina, Google Custom Search).
    Integrations,
    /// Template §10 (+ DEFAULT_* from §8): model & role routing.
    ModelRouting,
    /// Core behaviour toggles & limits (§5/§6/§8/§11/§13/§16/§17/§18/§4.1).
    CoreBehaviour,
    /// Template §7: model/tool restriction lists.
    Restrictions,
    /// Template §5: agent filesystem paths.
    AgentPaths,
    /// Storage & metrics services (§4/§15): Redis, InfluxDB.
    Service,
}

impl Group {
    pub const ALL: [Group; 8] = [
        Group::ProviderKeys,
        Group::MediaProviders,
        Group::Integrations,
        Group::ModelRouting,
        Group::Restrictions,
        Group::CoreBehaviour,
        Group::AgentPaths,
        Group::Service,
    ];

    pub fn title(self) -> &'static str {
        match self {
            Group::ProviderKeys => "LLM Providers",
            Group::MediaProviders => "Media providers",
            Group::Integrations => "Integrations",
            Group::ModelRouting => "Model Routing",
            Group::CoreBehaviour => "Core behaviour",
            Group::Restrictions => "Model Restrictions",
            Group::AgentPaths => "Agent paths",
            Group::Service => "Service",
        }
    }

    pub fn keys(self) -> impl Iterator<Item = &'static KeyDef> {
        REGISTRY.iter().filter(move |d| d.group == self)
    }
}

/// One registry row: `(env_key, group, kind, default, description, secret,
/// commented_in_template, section)`.
#[derive(Clone, Copy)]
pub struct KeyDef {
    pub key: &'static str,
    pub group: Group,
    pub kind: Kind,
    /// Default as shipped by the template (empty string = unset).
    pub default: &'static str,
    pub description: &'static str,
    /// Rendered as a secret in the UI (masked, reveal-on-edit only).
    pub secret: bool,
    /// The key ships commented out in the template → must be uncommented on
    /// first edit.
    pub commented: bool,
    /// Template section title used to place appended keys.
    pub section: &'static str,
}

/// A per-row validation failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidationError {
    pub key: &'static str,
    pub message: String,
}
