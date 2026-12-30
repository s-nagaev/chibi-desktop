//! Case-insensitive content search across the stored thread snapshots.

use std::io;
use std::path::Path;

use super::io::read_snapshot;
use super::types::StoredThread;
use super::{SEARCH_LIMIT, StoreError, ThreadHit, threads_dir};

/// Characters of context kept on each side of the first match of a snippet.
const SNIPPET_CONTEXT_CHARS: usize = 60;

/// Hard cap of a snippet in characters, so one snippet fits one UI line.
pub(super) const SNIPPET_MAX_CHARS: usize = 200;

/// Mark placed where a snippet elides text.
const SNIPPET_ELLIPSIS: char = '…';

/// Case-insensitively search the stored threads by title and message body
/// (roadmap item 2), returning at most [`SEARCH_LIMIT`] hits newest first with
/// the same id tiebreak as [`list`].
///
/// An empty or whitespace-only query answers an empty list without touching
/// the filesystem: the caller does not search in that state. A snapshot that
/// fails to parse is skipped like in [`list`], so one bad file never hides the
/// rest of the results.
pub fn search(root: &Path, query: &str) -> Result<Vec<ThreadHit>, StoreError> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let dir = threads_dir(root);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(StoreError::Io(e)),
    };
    let mut hits = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                chibi_client::diag::append_client_event(format!("thread_search: {e}"));
                continue;
            }
        };
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        match read_snapshot(&path) {
            Ok(thread) => {
                if let Some(hit) = match_thread(&thread, &needle) {
                    hits.push(hit);
                }
            }
            Err(e) => chibi_client::diag::append_client_event(format!(
                "thread_search: skipping {}: {e}",
                path.display()
            )),
        }
    }
    hits.sort_by(|a, b| {
        b.meta
            .updated_at
            .cmp(&a.meta.updated_at)
            .then_with(|| a.meta.id.cmp(&b.meta.id))
    });
    hits.truncate(SEARCH_LIMIT);
    Ok(hits)
}

/// Match one thread against an already lowercased `needle`: the title counts as
/// a match on its own, every message body contributes its match count, and the
/// first body match produces the snippet.
fn match_thread(thread: &StoredThread, needle: &str) -> Option<ThreadHit> {
    let title_match = thread.title.to_lowercase().contains(needle);
    let mut match_count = 0usize;
    let mut snippet: Option<String> = None;
    for message in &thread.messages {
        let (count, first) = find_matches(&message.content, needle);
        if count == 0 {
            continue;
        }
        match_count += count;
        if snippet.is_none()
            && let Some((start, end)) = first
        {
            snippet = Some(build_snippet(&message.content, start, end));
        }
    }
    if !title_match && match_count == 0 {
        return None;
    }
    Some(ThreadHit {
        meta: thread.meta(),
        match_count,
        snippet,
    })
}

/// Number of non-overlapping case-insensitive matches of a lowercased `needle`
/// in `text`, plus the byte range of the first match inside `text`.
///
/// The comparison runs on a lowercased copy of `text` (so Unicode folding is
/// the standard one) that remembers, for every byte, which original character
/// produced it: the reported range is therefore always a pair of character
/// boundaries in the original text, even where lowercase expansion is not
/// byte-for-byte.
fn find_matches(text: &str, needle: &str) -> (usize, Option<(usize, usize)>) {
    if needle.is_empty() {
        return (0, None);
    }
    let (lowered, origin) = lowercase_with_origin(text);
    let mut count = 0usize;
    let mut first = None;
    let mut from = 0usize;
    while let Some(rel) = lowered[from..].find(needle) {
        let start = from + rel;
        let end = start + needle.len();
        if first.is_none() {
            first = Some((origin[start], origin[end]));
        }
        count += 1;
        from = end;
    }
    (count, first)
}

/// Lowercase `text` and record, for every byte of the result, the byte index of
/// the original character it came from. The map has one extra trailing entry
/// (the original length), so a match ending at the very end of the text still
/// maps to a valid boundary.
fn lowercase_with_origin(text: &str) -> (String, Vec<usize>) {
    let mut lowered = String::with_capacity(text.len());
    let mut origin = Vec::with_capacity(text.len() + 1);
    for (idx, ch) in text.char_indices() {
        let before = lowered.len();
        lowered.extend(ch.to_lowercase());
        for _ in before..lowered.len() {
            origin.push(idx);
        }
    }
    origin.push(text.len());
    (lowered, origin)
}

/// Plain-text excerpt around one match: [`SNIPPET_CONTEXT_CHARS`] characters of
/// context on each side, whitespace collapsed to single spaces, [`SNIPPET_MAX_CHARS`]
/// cap, and [`SNIPPET_ELLIPSIS`] marking text elided at either end. The result
/// stays usable on one UI line.
fn build_snippet(text: &str, start: usize, end: usize) -> String {
    let window_start = step_back(text, start, SNIPPET_CONTEXT_CHARS);
    let window_end = step_forward(text, end, SNIPPET_CONTEXT_CHARS);
    let collapsed = text[window_start..window_end]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut snippet = String::new();
    if window_start > 0 {
        snippet.push(SNIPPET_ELLIPSIS);
    }
    snippet.push_str(&collapsed);
    if window_end < text.len() {
        snippet.push(SNIPPET_ELLIPSIS);
    }
    if snippet.chars().count() > SNIPPET_MAX_CHARS {
        snippet = snippet.chars().take(SNIPPET_MAX_CHARS - 1).collect();
        snippet.push(SNIPPET_ELLIPSIS);
    }
    snippet
}

/// Byte index `n` characters before `idx`, saturating at the text start.
fn step_back(text: &str, idx: usize, n: usize) -> usize {
    if n == 0 {
        return idx;
    }
    text[..idx]
        .char_indices()
        .rev()
        .nth(n - 1)
        .map(|(i, _)| i)
        .unwrap_or(0)
}

/// Byte index `n` characters after `idx`, saturating at the text end.
fn step_forward(text: &str, idx: usize, n: usize) -> usize {
    if n == 0 {
        return idx;
    }
    text[idx..]
        .char_indices()
        .nth(n)
        .map(|(i, _)| idx + i)
        .unwrap_or(text.len())
}
