use std::fmt;

use super::KeyDef;
use super::parser::{fold_multiline, serialize_value, split_physical, try_parse_key_line};

// Line model

/// Line terminator of a key record's last physical line (`None` = last line of
/// a file without a trailing newline).
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Eol {
    Lf,
    Crlf,
}

impl Eol {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Eol::Lf => "\n",
            Eol::Crlf => "\r\n",
        }
    }
}

/// One logical record of the settings file. Untouched records keep their raw
/// bytes (`raw`) and are written back verbatim; only edited records are
/// rebuilt from their fields.
///
/// The `Debug` impl is manual and redacts `value` (secrets invariant).
#[derive(Clone)]
pub struct KeyLine {
    /// Complete raw text of the record, including EOLs of all its physical
    /// lines (a double-quoted value may span several lines).
    pub(super) raw: String,
    /// Leading whitespace before the key or the `#` marker.
    pub indent: String,
    /// The line is commented out (`# KEY=…` / `#KEY=…`).
    pub commented: bool,
    /// Commented with a space after `#` (`# KEY=`) vs glued (`#KEY=`).
    pub hash_space: bool,
    /// The line uses the `export ` prefix.
    pub export: bool,
    pub key: String,
    /// Raw value text as it appears between `=` and the inline comment
    /// (unmodified; used for byte-minimal comment-out).
    pub(super) raw_value: String,
    /// Inline comment text (starts with `#`), if any.
    pub inline_comment: Option<String>,
    /// Decoded value (quotes stripped, escapes resolved, `export ` handled).
    pub value: String,
    /// EOL of the record's last physical line; `None` = no trailing newline.
    pub(super) eol: Option<Eol>,
}

impl fmt::Debug for KeyLine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeyLine")
            .field("key", &self.key)
            .field("commented", &self.commented)
            .field(
                "value",
                &if self.value.is_empty() {
                    "<empty>"
                } else {
                    "<redacted>"
                },
            )
            .finish_non_exhaustive()
    }
}

/// A line of the settings file. `Banner` marks the `# ====…` frame lines used
/// as section anchors; `Other` holds non-key, non-comment junk lines that
/// python-dotenv would ignore; they are preserved verbatim.
#[derive(Clone)]
pub enum Line {
    Blank { raw: String },
    Banner { raw: String },
    Comment { raw: String },
    Key(KeyLine),
    Other { raw: String },
}

impl fmt::Debug for Line {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Line::Blank { .. } => f.write_str("Blank"),
            Line::Banner { .. } => f.write_str("Banner"),
            Line::Comment { .. } => f.write_str("Comment"),
            Line::Key(k) => f.debug_tuple("Key").field(k).finish(),
            Line::Other { .. } => f.write_str("Other"),
        }
    }
}

/// State of a registry key in the file, as the loader sees it.
pub enum ValueState {
    /// An active `KEY=…` line exists (last one wins). `value` may be empty
    /// (empty ≠ absent for the backend: `KEY=` parses to `''`, which *is* set).
    Active { value: String },
    /// No active line; a commented-out `# KEY=…` line exists (its decoded
    /// value, when parseable, is carried for display).
    Commented { value: Option<String> },
    /// The key does not appear in the file at all.
    Absent,
}

impl fmt::Debug for ValueState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Redacted on purpose: the value may be a secret (secrets invariant).
        match self {
            ValueState::Active { value } => f
                .debug_struct("Active")
                .field(
                    "value",
                    &if value.is_empty() {
                        "<empty>"
                    } else {
                        "<redacted>"
                    },
                )
                .finish(),
            ValueState::Commented { value: Some(_) } => f
                .debug_struct("Commented")
                .field("value", &"<redacted>")
                .finish(),
            ValueState::Commented { value: None } => f.write_str("Commented { value: None }"),
            ValueState::Absent => f.write_str("Absent"),
        }
    }
}

impl PartialEq for ValueState {
    fn eq(&self, other: &ValueState) -> bool {
        match (self, other) {
            (ValueState::Active { value: a }, ValueState::Active { value: b }) => a == b,
            (ValueState::Commented { value: a }, ValueState::Commented { value: b }) => a == b,
            (ValueState::Absent, ValueState::Absent) => true,
            _ => false,
        }
    }
}
impl Eq for ValueState {}

/// Line-preserving document: parse → edit → render, with byte-exact
/// round-trips for untouched lines.
#[derive(Clone)]
pub struct SettingsDoc {
    lines: Vec<Line>,
    bom: bool,
}

impl fmt::Debug for SettingsDoc {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Redacted on purpose: `raw` bytes of key lines may hold secrets.
        f.debug_struct("SettingsDoc")
            .field("lines", &self.lines.len())
            .finish()
    }
}

impl SettingsDoc {
    /// Parse a settings file body. Infallible: every physical line lands in
    /// some variant, so a render of an unedited document is byte-identical to
    /// the input (BOM, CRLF and trailing-newline included).
    pub fn parse(text: &str) -> SettingsDoc {
        let (bom, rest) = match text.strip_prefix('\u{feff}') {
            Some(r) => (true, r),
            None => (false, text),
        };
        let phys = split_physical(rest);
        let mut lines = Vec::with_capacity(phys.len());
        let mut i = 0;
        while i < phys.len() {
            let pl = &phys[i];
            let trimmed = pl.text.trim();
            if trimmed.is_empty() {
                lines.push(Line::Blank {
                    raw: pl.raw.clone(),
                });
                i += 1;
                continue;
            }
            if trimmed.starts_with('#') {
                let content = trimmed.trim_start_matches('#').trim();
                if !content.is_empty() && content.chars().all(|c| c == '=') {
                    lines.push(Line::Banner {
                        raw: pl.raw.clone(),
                    });
                } else if let Some(start) = try_parse_key_line(&pl.text, pl.eol, true) {
                    lines.push(Line::Key(start.line));
                } else {
                    lines.push(Line::Comment {
                        raw: pl.raw.clone(),
                    });
                }
                i += 1;
                continue;
            }
            match try_parse_key_line(&pl.text, pl.eol, false) {
                Some(start) if start.multiline_open => {
                    let (record, consumed) = fold_multiline(&phys, i, start);
                    lines.push(Line::Key(record));
                    i += consumed;
                }
                Some(kl) => {
                    lines.push(Line::Key(kl.line));
                    i += 1;
                }
                None => {
                    lines.push(Line::Other {
                        raw: pl.raw.clone(),
                    });
                    i += 1;
                }
            }
        }
        SettingsDoc { lines, bom }
    }

    /// Serialize back. Untouched lines contribute their raw bytes verbatim.
    pub fn render(&self) -> String {
        let mut out = String::new();
        if self.bom {
            out.push('\u{feff}');
        }
        for line in &self.lines {
            match line {
                Line::Blank { raw }
                | Line::Banner { raw }
                | Line::Comment { raw }
                | Line::Other { raw } => out.push_str(raw),
                Line::Key(k) => out.push_str(&k.raw),
            }
        }
        out
    }

    /// Loader-visible state of `key` (last active occurrence wins; commented
    /// lines are only reported when no active line exists).
    pub fn get(&self, key: &str) -> ValueState {
        let mut last_active: Option<String> = None;
        let mut last_commented: Option<String> = None;
        for line in &self.lines {
            if let Line::Key(k) = line {
                if k.key == key {
                    if k.commented {
                        last_commented.get_or_insert_with(|| k.value.clone());
                    } else {
                        last_active = Some(k.value.clone());
                    }
                }
            }
        }
        if let Some(value) = last_active {
            return ValueState::Active { value };
        }
        match last_commented {
            Some(value) => ValueState::Commented { value: Some(value) },
            None => ValueState::Absent,
        }
    }

    /// All keys that appear in the file (including commented ones), in file
    /// order, first occurrence only.
    pub fn file_keys(&self) -> Vec<&str> {
        let mut seen = Vec::new();
        for line in &self.lines {
            if let Line::Key(k) = line {
                if !seen.contains(&k.key.as_str()) {
                    seen.push(k.key.as_str());
                }
            }
        }
        seen
    }

    /// Set the value of `key`. Patch the active record if present, else
    /// uncomment the commented record in place, else append it (with
    /// `section`/`description` metadata when available).
    pub fn set_key(
        &mut self,
        key: &str,
        value: &str,
        section: Option<&str>,
        description: Option<&str>,
    ) {
        // 1. Patch the last active occurrence.
        let active = self.last_key_index(key, false);
        if let Some(idx) = active {
            self.patch_line(idx, false, value);
            return;
        }
        // 2. Uncomment-in-place the last commented occurrence.
        let commented = self.last_key_index(key, true);
        if let Some(idx) = commented {
            self.patch_line(idx, true, value);
            return;
        }
        // 3. Append under the matching section banner, else at EOF.
        self.append_key(key, value, section, description);
    }

    /// Registry-shaped convenience wrapper for [`SettingsDoc::set_key`].
    pub fn set(&mut self, def: &KeyDef, value: &str) {
        self.set_key(def.key, value, Some(def.section), Some(def.description));
    }

    /// Clear `key`: comment the active line out in place, preserving the old
    /// value text for the user's reference. Never writes `KEY=` (which would
    /// parse as the empty string, i.e. *set*). No-op when the key has no
    /// active line.
    pub fn clear(&mut self, key: &str) {
        if let Some(idx) = self.last_key_index(key, false) {
            if let Line::Key(k) = &mut self.lines[idx] {
                let body = k.rebuild_body();
                let eol = k.eol.map(|e| e.as_str()).unwrap_or("");
                k.raw = format!("{}# {}{}", k.indent, body, eol);
                k.commented = true;
                k.hash_space = true;
            }
        }
    }

    fn last_key_index(&self, key: &str, commented: bool) -> Option<usize> {
        self.lines.iter().rposition(|line| match line {
            Line::Key(k) => k.key == key && k.commented == commented,
            _ => false,
        })
    }

    fn patch_line(&mut self, idx: usize, uncomment: bool, value: &str) {
        if let Line::Key(k) = &mut self.lines[idx] {
            let serialized = serialize_value(value);
            if uncomment {
                k.commented = false;
            }
            k.raw_value = serialized.clone();
            k.value = value.to_string();
            let body = k.rebuild_body();
            k.raw = format!(
                "{}{}{}",
                k.indent,
                body,
                k.eol.map(|e| e.as_str()).unwrap_or("")
            );
        }
    }

    fn append_key(
        &mut self,
        key: &str,
        value: &str,
        section: Option<&str>,
        description: Option<&str>,
    ) {
        // Normalize: appended records need the previous last line to end with
        // a newline.
        if let Some(last) = self.lines.last_mut() {
            let raw = match last {
                Line::Blank { raw }
                | Line::Banner { raw }
                | Line::Comment { raw }
                | Line::Other { raw } => raw,
                Line::Key(k) => &mut k.raw,
            };
            if !raw.ends_with('\n') {
                raw.push('\n');
            }
        }
        let serialized = serialize_value(value);
        let record = KeyLine {
            raw: format!("{}={}\n", key, serialized),
            indent: String::new(),
            commented: false,
            hash_space: false,
            export: false,
            key: key.to_string(),
            raw_value: serialized,
            inline_comment: None,
            value: value.to_string(),
            eol: Some(Eol::Lf),
        };
        let mut block: Vec<Line> = Vec::new();
        let insertion = section.and_then(|title| self.section_insert_index(title));
        let need_blank = match insertion {
            Some(at) => at > 0 && !matches!(self.lines[at - 1], Line::Blank { .. }),
            None => self
                .lines
                .last()
                .map(|l| !matches!(l, Line::Blank { .. }))
                .unwrap_or(false),
        };
        if need_blank {
            block.push(Line::Blank {
                raw: "\n".to_string(),
            });
        }
        if let Some(desc) = description {
            block.push(Line::Comment {
                raw: format!("# {}\n", desc),
            });
        }
        block.push(Line::Key(record));
        match insertion {
            Some(at) => {
                self.lines.splice(at..at, block);
            }
            None => {
                self.lines.extend(block);
            }
        }
    }

    /// Index of the line *before which* a new key for `section` should be
    /// inserted: just after the last content line of the matching section
    /// (i.e. before the blank run that precedes the next section banner).
    fn section_insert_index(&self, title: &str) -> Option<usize> {
        let start = self.lines.iter().position(|line| {
            matches!(line, Line::Comment { raw } | Line::Banner { raw } | Line::Other { raw } if raw.contains(title))
        })?;
        // The title line sits between two frame banners; the next section
        // boundary is the banner *after* the closing frame.
        let closing_frame = self.lines[start + 1..]
            .iter()
            .position(|line| matches!(line, Line::Banner { .. }))
            .map(|off| start + 1 + off)
            .unwrap_or(self.lines.len());
        let next_banner = self.lines[closing_frame + 1..]
            .iter()
            .position(|line| matches!(line, Line::Banner { .. }))
            .map(|off| closing_frame + 1 + off)
            .unwrap_or(self.lines.len());
        let mut at = next_banner;
        while at > start + 1 && matches!(self.lines[at - 1], Line::Blank { .. }) {
            at -= 1;
        }
        Some(at)
    }
}

impl KeyLine {
    /// Body text (everything after the leading whitespace, without the `#`
    /// marker for commented records): `export KEY=value # comment`.
    fn rebuild_body(&self) -> String {
        let hash = if self.commented {
            if self.hash_space { "# " } else { "#" }
        } else {
            ""
        };
        format!(
            "{}{}{}={}{}",
            hash,
            if self.export { "export " } else { "" },
            self.key,
            self.raw_value,
            self.inline_comment
                .as_deref()
                .map(|c| format!(" {}", c))
                .unwrap_or_default(),
        )
    }
}
