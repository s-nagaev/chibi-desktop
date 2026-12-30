use super::doc::{Eol, KeyLine};

// Physical line splitting & dotenv parsing

pub(super) struct PhysLine {
    /// Raw bytes of the line including its EOL (absent for a final line
    /// without trailing newline).
    pub(super) raw: String,
    /// Line content without the EOL.
    pub(super) text: String,
    /// EOL kind; `None` for a final line without trailing newline.
    pub(super) eol: Option<Eol>,
}

pub(super) fn split_physical(text: &str) -> Vec<PhysLine> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(pos) = rest.find('\n') {
        let (line, tail) = rest.split_at(pos);
        let eol = if line.ends_with('\r') {
            Eol::Crlf
        } else {
            Eol::Lf
        };
        out.push(PhysLine {
            raw: format!("{}\n", line),
            text: line.to_string(),
            eol: Some(eol),
        });
        rest = &tail[1..];
    }
    if !rest.is_empty() {
        out.push(PhysLine {
            raw: rest.to_string(),
            text: rest.to_string(),
            eol: None,
        });
    }
    out
}

/// Successul single-line key parse. `multiline_open` marks a double-quoted
/// value whose closing quote is on a later physical line.
pub(super) struct KeyStart {
    pub(super) line: KeyLine,
    pub(super) multiline_open: bool,
}

/// Try to parse one physical line as a key record (`# KEY=…` style included).
/// Returns `None` when the line is not a key line (comment prose, junk, …).
pub(super) fn try_parse_key_line(
    text: &str,
    eol: Option<Eol>,
    allow_commented: bool,
) -> Option<KeyStart> {
    let trimmed = text.trim_end_matches(['\r', '\n']);
    let indent_len = trimmed.len() - trimmed.trim_start().len();
    let indent = &trimmed[..indent_len];
    let rest = &trimmed[indent_len..];

    let (commented, hash_space, content) = if let Some(after_hash) = rest.strip_prefix('#') {
        if !allow_commented {
            return None;
        }
        let hash_space = after_hash.starts_with(' ');
        let content = if hash_space {
            &after_hash[1..]
        } else {
            after_hash
        };
        (true, hash_space, content)
    } else {
        (false, false, rest)
    };

    // Optional `export ` prefix.
    let (export, body) = match content.strip_prefix("export") {
        Some(after) if after.starts_with(' ') || after.starts_with('\t') => {
            (true, after.trim_start())
        }
        _ => (false, content),
    };

    // Key token: [A-Za-z_][A-Za-z0-9_]*, optional surrounding whitespace, `=`.
    let body_trimmed = body.trim_start();
    let key_end = body_trimmed
        .char_indices()
        .take_while(|(_, c)| c.is_ascii_alphanumeric() || *c == '_')
        .map(|(i, c)| i + c.len_utf8())
        .last()?;
    if key_end == 0 || !body_trimmed.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
        return None;
    }
    let key = &body_trimmed[..key_end];
    let after_key = body_trimmed[key_end..].trim_start();
    let raw_after_eq = after_key.strip_prefix('=')?;

    // Inline comment: `#` following whitespace, outside quotes.
    let (raw_value, inline_comment) = split_inline_comment(raw_after_eq);
    let raw_value = raw_value.trim();

    let multiline_open = raw_value.starts_with('"') && find_unescaped_quote(raw_value, 1).is_none();
    let value = if multiline_open {
        String::new() // filled by `fold_multiline`
    } else {
        decode_value(raw_value)
    };

    let line = KeyLine {
        raw: format!("{}{}", trimmed, eol.map(|e| e.as_str()).unwrap_or("")),
        indent: indent.to_string(),
        commented,
        hash_space,
        export,
        key: key.to_string(),
        raw_value: raw_value.to_string(),
        inline_comment: inline_comment.map(|s| s.trim().to_string()),
        value,
        eol,
    };
    Some(KeyStart {
        line,
        multiline_open,
    })
}

/// Fold a multiline double-quoted record starting at `phys[start]` (the
/// physical line whose value opened a `"` that never closed). Consumes
/// physical lines until the closing quote; physical line breaks inside the
/// quotes become `\n` in the decoded value, matching python-dotenv.
pub(crate) fn fold_multiline(
    phys: &[PhysLine],
    start: usize,
    opened: KeyStart,
) -> (KeyLine, usize) {
    let mut raw = opened.line.raw.clone();
    let mut inner = opened.line.raw_value[1..].to_string();
    let mut inline_comment = None;
    let mut eol = opened.line.eol;
    let mut j = start + 1;
    while j < phys.len() {
        let pl = &phys[j];
        raw.push_str(&pl.raw);
        match find_unescaped_quote(&pl.text, 0) {
            Some(q) => {
                inner.push('\n');
                inner.push_str(&pl.text[..q]);
                let remainder = pl.text[q + 1..].trim();
                if remainder.starts_with('#') {
                    inline_comment = Some(remainder.to_string());
                }
                eol = pl.eol;
                j += 1;
                break;
            }
            None => {
                inner.push('\n');
                inner.push_str(&pl.text);
                eol = pl.eol;
                j += 1;
            }
        }
    }
    // An unterminated quote is tolerated: python-dotenv swallows the rest of
    // the file as the value; the record simply ends at EOF.
    let mut line = opened.line;
    line.raw = raw;
    line.value = unescape(&inner);
    line.inline_comment = inline_comment;
    line.eol = eol;
    (line, j - start)
}

/// Split ` # comment` off a raw value: `#` only starts a comment when it
/// follows whitespace and is not inside quotes. A bare `#` glued to the value
/// survives (`hash#nospace`).
fn split_inline_comment(value_part: &str) -> (&str, Option<&str>) {
    let chars: Vec<char> = value_part.chars().collect();
    let mut in_double = false;
    let mut in_single = false;
    let mut prev_ws = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if !in_double && !in_single && c == '#' && prev_ws {
            let byte_idx = chars[..i].iter().map(|c| c.len_utf8()).sum();
            return (&value_part[..byte_idx], Some(&value_part[byte_idx..]));
        }
        match c {
            '\\' if in_double => {
                i += 2;
                continue;
            }
            '"' if !in_single => in_double = !in_double,
            '\'' if !in_double => in_single = !in_single,
            _ => {}
        }
        prev_ws = c.is_whitespace();
        i += 1;
    }
    (value_part, None)
}

/// Byte index of the first unescaped `"` in `s` at or after byte `from`
/// (escape-aware inside double quotes).
fn find_unescaped_quote(s: &str, from: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = from;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => return Some(i),
            _ => i += 1,
        }
    }
    None
}

/// Decode a single-line raw value (already trimmed, inline comment removed):
/// double quotes → escape processing, single quotes → literal, plain → as-is.
fn decode_value(raw_value: &str) -> String {
    if let Some(inner) = raw_value.strip_prefix('"') {
        if let Some(q) = find_unescaped_quote(raw_value, 1) {
            return unescape(&raw_value[1..q]);
        }
        // Unterminated single-line quote (defensive; multiline is folded
        // elsewhere): treat as literal.
        return inner.to_string();
    }
    if let Some(inner) = raw_value.strip_prefix('\'') {
        if raw_value.len() >= 2 && raw_value.ends_with('\'') {
            return inner[..inner.len() - 1].to_string();
        }
        return inner.to_string();
    }
    raw_value.to_string()
}

/// Resolve double-quote escape sequences the way python-dotenv does for the
/// common cases: `\n`, `\r`, `\t`, `\"`, `\'`, `\\`; any other `\x` stays
/// verbatim (backslash + `x`).
fn unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('r') => out.push('\r'),
                Some('t') => out.push('\t'),
                Some('"') => out.push('"'),
                Some('\'') => out.push('\''),
                Some('\\') => out.push('\\'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Serialize a value for writing: quote (double) only when required (value
/// contains ` #`, `"`, `\`, `${`, `=`, a newline/tab, or leading/trailing
/// whitespace), escaping `\`, `"`, `\n`, `\r`, `\t` inside the quotes.
pub(crate) fn serialize_value(value: &str) -> String {
    let needs_quotes = value != value.trim()
        || value.contains('"')
        || value.contains('\\')
        || value.contains("${")
        || value.contains('=')
        || value.contains('\n')
        || value.contains('\r')
        || value.contains('\t')
        || value.contains(" #")
        || value.starts_with('#');
    if !needs_quotes {
        return value.to_string();
    }
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}
