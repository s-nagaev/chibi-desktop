//! The `viewfile://` custom URI scheme protocol: serves allowlisted local
//! files to the split-view file panes (image, video and PDF viewers) with
//! HTTP Range support, so the webview can load media directly without the
//! whole file ever crossing the command bridge.
//!
//! Shape of the protocol:
//!
//! * URL: `viewfile://localhost/<percent-encoded absolute path>`, the same
//!   shape as [`crate::commands::asset_uri`] (`viewfile_uri` builds it,
//!   [`path_from_uri_path`] decodes it back: strip one leading `/`, then
//!   percent-decode, mirroring Tauri's asset protocol).
//! * Access gate: every request goes through [`AppState::resolve_view_file`],
//!   which re-canonicalizes the path and checks the runtime allowlist filled
//!   by `approve_view_file`. The raw mutex never leaves `commands.rs`.
//! * Handler order: `OPTIONS` → 204 with CORS headers (no allowlist check);
//!   anything but `GET`/`HEAD` → 405; canonicalization failure / missing
//!   file → 404; not allowlisted → 403; then the body range logic. Every
//!   response, errors included, carries the CORS headers.
//! * Off the calling thread: the `AppState` lookup, the allowlist check and
//!   the file read run inside `tauri::async_runtime::spawn_blocking`, and
//!   `responder.respond` is called from there.
//! * Ranges: a single range only (`bytes=start-end`, `bytes=start-`,
//!   `bytes=-N`). A well-formed range is answered with `206 Partial Content`
//!   plus `Content-Range`, `Content-Length` and `Accept-Ranges: bytes`; no
//!   `Range` header is `200` with `Accept-Ranges: bytes`; an invalid header,
//!   a multi-range header or a range starting at or past the file length is
//!   `416 Range Not Satisfiable` with `Content-Range: bytes */<len>`. A single
//!   range response is capped at [`VIEWFILE_RANGE_MAX_LEN`] bytes (the same
//!   cap Tauri's asset protocol uses). A no-Range request for a file larger
//!   than [`VIEWFILE_FULL_BODY_MAX`] is NOT buffered: it answers `200` with
//!   `Accept-Ranges: bytes` and an empty body, so the client is expected to
//!   follow up with a Range request.
//! * Files larger than [`VIEWFILE_MAX_FILE_BYTES`] are refused with 413.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use tauri::http::Method;
use tauri::http::Request;
use tauri::http::Response;
use tauri::http::StatusCode;
use tauri::http::header::{
    ACCEPT_RANGES, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS, CONTENT_LENGTH, CONTENT_RANGE,
    CONTENT_TYPE, RANGE,
};
use tauri::{Manager, UriSchemeContext, UriSchemeResponder, Wry};

use crate::commands::{AppState, CmdError, codes, uri_component};

/// The URI scheme name registered on the Tauri builder.
pub const VIEWFILE_SCHEME: &str = "viewfile";

/// The largest file the protocol will serve at all: 2 GiB. Media files are
/// streamed by range, but a pathological path can still point at something
/// enormous, so the protocol refuses to touch anything above this size.
pub const VIEWFILE_MAX_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// The largest body a no-Range `GET` ever buffers: 16 MiB. A larger file is
/// answered with `200`, `Accept-Ranges: bytes` and an empty body instead of
/// reading the whole thing into memory; the viewer must use Range requests.
pub const VIEWFILE_FULL_BODY_MAX: u64 = 16 * 1024 * 1024;

/// The largest byte span a single Range response carries: the same `MAX_LEN`
/// cap Tauri's asset protocol uses (1000 KiB). A longer requested range is
/// shortened and the client continues with the next range.
pub const VIEWFILE_RANGE_MAX_LEN: u64 = 1000 * 1024;

/// Why a `Range` header could not be served.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RangeError {
    /// The header is not a single well-formed `bytes` range.
    Invalid,
    /// The range is well-formed but selects no byte of a file of this size.
    Unsatisfiable,
}

/// The `viewfile://` URL for one filesystem path, in the same shape
/// [`crate::commands::asset_uri`] builds for the asset protocol:
/// `viewfile://localhost/<percent-encoded path>`.
pub fn viewfile_uri(path: &Path) -> String {
    let encoded = uri_component(&path.to_string_lossy());
    format!("{VIEWFILE_SCHEME}://localhost/{encoded}")
}

/// Decode a request's URI path into the filesystem path: strip one leading
/// `/`, then percent-decode (the inverse of [`uri_component`]).
pub fn path_from_uri_path(uri_path: &str) -> PathBuf {
    let stripped = uri_path.strip_prefix('/').unwrap_or(uri_path);
    PathBuf::from(percent_decode(stripped))
}

/// Percent-decoding of a URI path: `%XX` sequences become one byte; a
/// malformed escape is left verbatim. The bytes are decoded lossily as UTF-8.
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_value(bytes[i + 1]), hex_value(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Parse a single-range `Range` header against a file of `len` bytes.
///
/// Supported forms: `bytes=start-end` (the end is clamped to `len - 1`),
/// `bytes=start-` (from `start` to the end of the file) and `bytes=-N` (the
/// last `N` bytes; `N` larger than the file selects the whole file). The
/// answer is the inclusive `(start, end)` pair.
///
/// Only a single range is supported: a comma-separated multi-range header is
/// [`RangeError::Invalid`] (the caller answers 416). A zero-length file has
/// no satisfiable range, so any range against it is
/// [`RangeError::Unsatisfiable`].
pub fn parse_range_header(header: &str, len: u64) -> Result<(u64, u64), RangeError> {
    let header = header.trim();
    let Some((unit, spec)) = header.split_once('=') else {
        return Err(RangeError::Invalid);
    };
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return Err(RangeError::Invalid);
    }
    let spec = spec.trim();
    if spec.is_empty() || spec.contains(',') {
        return Err(RangeError::Invalid);
    }
    let Some((start_part, end_part)) = spec.split_once('-') else {
        return Err(RangeError::Invalid);
    };
    if len == 0 {
        return Err(RangeError::Unsatisfiable);
    }
    if start_part.is_empty() {
        let suffix = parse_u64(end_part)?;
        if suffix == 0 {
            return Err(RangeError::Unsatisfiable);
        }
        let start = len.saturating_sub(suffix);
        Ok((start, len - 1))
    } else {
        let start = parse_u64(start_part)?;
        if start >= len {
            return Err(RangeError::Unsatisfiable);
        }
        if end_part.is_empty() {
            return Ok((start, len - 1));
        }
        let end = parse_u64(end_part)?;
        if end < start {
            return Err(RangeError::Invalid);
        }
        Ok((start, end.min(len - 1)))
    }
}

fn parse_u64(text: &str) -> Result<u64, RangeError> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(RangeError::Invalid);
    }
    text.parse::<u64>().map_err(|_| RangeError::Invalid)
}

/// The code extensions the frontend routes to the code viewer
/// (`app/src/screens/chat/fileViewers.ts`, `CODE_EXTENSIONS`), mirrored so
/// every such file gets a text content type instead of the octet-stream
/// fallback.
const CODE_EXTENSIONS: &[&str] = &[
    // JS / TS family
    "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "svelte", "vue",
    // Other languages
    "py", "rs", "go", "java", "kt", "kts", "scala", "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs",
    "fs", "rb", "php", "swift", "m", "mm", "dart", "lua", "pl", "r", "ex", "exs", "erl", "hs",
    "clj", "zig", "nim", "groovy", // Shell and scripts
    "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", // Data and markup
    "sql", "toml", "ini", "cfg", "conf",
];

/// The `Content-Type` for a file path, by extension (case-insensitive):
/// images, videos, PDF, markdown and code/text get their types, anything
/// else falls back to `application/octet-stream`.
pub fn content_type_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase());
    let Some(ext) = ext else {
        return "application/octet-stream";
    };
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "m4v" => "video/x-m4v",
        "ogv" => "video/ogg",
        "pdf" => "application/pdf",
        "md" | "markdown" => "text/markdown",
        "json" | "jsonc" => "application/json",
        "html" | "htm" => "text/html",
        "css" | "scss" | "sass" | "less" => "text/css",
        "xml" => "application/xml",
        "yaml" | "yml" => "application/yaml",
        "graphql" | "gql" => "application/graphql",
        "txt" | "text" | "log" => "text/plain",
        other if CODE_EXTENSIONS.contains(&other) => "text/plain",
        _ => "application/octet-stream",
    }
}

/// The Tauri URI scheme protocol handler, registered under [`VIEWFILE_SCHEME`].
///
/// Requests that never touch the filesystem (`OPTIONS` preflight and
/// non-`GET`/`HEAD` methods) are answered inline. Everything else looks up
/// `AppState` per request and runs the allowlist check plus file I/O on a
/// blocking worker thread before calling `responder.respond`.
pub fn handle(
    ctx: UriSchemeContext<'_, Wry>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    if answers_without_state(&request) {
        responder.respond(respond(None, &request));
        return;
    }
    let app = ctx.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.try_state::<AppState>();
        let response = respond(state.as_deref(), &request);
        responder.respond(response);
    });
}

/// Requests answered without touching the app state or the filesystem: the
/// OPTIONS preflight and every method other than GET/HEAD.
fn answers_without_state(request: &Request<Vec<u8>>) -> bool {
    let method = request.method();
    method == Method::OPTIONS || (method != Method::GET && method != Method::HEAD)
}

/// Build the response for one request against the given state (`None` when
/// the app state has not been managed yet). Separated from [`handle`] so the
/// whole request matrix is unit-testable without a webview.
pub(crate) fn respond(state: Option<&AppState>, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let method = request.method();
    if method == Method::OPTIONS {
        return status_only(StatusCode::NO_CONTENT);
    }
    if method != Method::GET && method != Method::HEAD {
        return status_only(StatusCode::METHOD_NOT_ALLOWED);
    }
    let Some(state) = state else {
        return status_only(StatusCode::SERVICE_UNAVAILABLE);
    };
    let path = path_from_uri_path(request.uri().path());
    let canonical = match state.resolve_view_file(&path) {
        Ok(canonical) => canonical,
        Err(err) => return cmd_error_response(&err),
    };
    let metadata = match std::fs::metadata(&canonical) {
        Ok(metadata) => metadata,
        Err(_) => return status_only(StatusCode::NOT_FOUND),
    };
    if !metadata.is_file() {
        return status_only(StatusCode::NOT_FOUND);
    }
    let len = metadata.len();
    if len > VIEWFILE_MAX_FILE_BYTES {
        return status_only(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let content_type = content_type_for_path(&canonical);
    let head = method == Method::HEAD;
    match request.headers().get(RANGE) {
        Some(value) => {
            let header = value.to_str().unwrap_or("");
            serve_range(&canonical, content_type, len, header, head)
        }
        None => serve_full(&canonical, content_type, len, head),
    }
}

/// `200 OK` for a request without a `Range` header. A file larger than
/// [`VIEWFILE_FULL_BODY_MAX`] is not buffered: the response declares the
/// full length and `Accept-Ranges: bytes` but carries no body, and the client
/// is expected to request the bytes with `Range`.
fn serve_full(path: &Path, content_type: &str, len: u64, head: bool) -> Response<Vec<u8>> {
    let builder = cors(Response::builder().status(StatusCode::OK))
        .header(CONTENT_TYPE, content_type)
        .header(ACCEPT_RANGES, "bytes");
    if head || len > VIEWFILE_FULL_BODY_MAX {
        return finish(builder.header(CONTENT_LENGTH, len), Vec::new());
    }
    match std::fs::read(path) {
        Ok(bytes) => {
            let actual = bytes.len() as u64;
            finish(builder.header(CONTENT_LENGTH, actual), bytes)
        }
        Err(_) => status_only(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

/// `206 Partial Content` for a single valid range; `416 Range Not
/// Satisfiable` for an invalid, multi-range or unsatisfiable header.
fn serve_range(
    path: &Path,
    content_type: &str,
    len: u64,
    range_header: &str,
    head: bool,
) -> Response<Vec<u8>> {
    let (start, end) = match parse_range_header(range_header, len) {
        Ok(range) => range,
        Err(RangeError::Invalid | RangeError::Unsatisfiable) => {
            return range_not_satisfiable(len);
        }
    };
    // Cap the span like Tauri's asset protocol MAX_LEN.
    let end = start + (end - start).min(VIEWFILE_RANGE_MAX_LEN - 1);
    let want = end - start + 1;
    let builder = cors(Response::builder().status(StatusCode::PARTIAL_CONTENT))
        .header(CONTENT_TYPE, content_type)
        .header(ACCEPT_RANGES, "bytes")
        .header(CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
        .header(CONTENT_LENGTH, want);
    if head {
        return finish(builder, Vec::new());
    }
    let Ok(mut file) = std::fs::File::open(path) else {
        return status_only(StatusCode::INTERNAL_SERVER_ERROR);
    };
    if file.seek(SeekFrom::Start(start)).is_err() {
        return status_only(StatusCode::INTERNAL_SERVER_ERROR);
    }
    let mut buf = vec![0u8; want as usize];
    match file.read_exact(&mut buf) {
        Ok(()) => finish(builder, buf),
        Err(_) => status_only(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

fn range_not_satisfiable(len: u64) -> Response<Vec<u8>> {
    finish(
        cors(Response::builder().status(StatusCode::RANGE_NOT_SATISFIABLE))
            .header(CONTENT_RANGE, format!("bytes */{len}"))
            .header(ACCEPT_RANGES, "bytes")
            .header(CONTENT_LENGTH, 0u64),
        Vec::new(),
    )
}

/// Map the allowlist gate's typed failure onto the HTTP status: a vanished
/// path is 404, a non-allowlisted (or symlink-swapped) path is 403, anything
/// else is a 500.
fn cmd_error_response(err: &CmdError) -> Response<Vec<u8>> {
    let status = match err.code.as_str() {
        codes::NOT_FOUND => StatusCode::NOT_FOUND,
        codes::INVALID_VALUE => StatusCode::FORBIDDEN,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    status_only(status)
}

/// Every `viewfile://` response carries the same CORS headers so the webview
/// can read the body (and the range headers) from any origin.
fn cors(builder: tauri::http::response::Builder) -> tauri::http::response::Builder {
    builder
        .header(ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
        .header(ACCESS_CONTROL_ALLOW_HEADERS, "Range")
        .header(
            ACCESS_CONTROL_EXPOSE_HEADERS,
            "Content-Range, Content-Length, Accept-Ranges",
        )
}

fn status_only(status: StatusCode) -> Response<Vec<u8>> {
    finish(cors(Response::builder().status(status)), Vec::new())
}

fn finish(builder: tauri::http::response::Builder, body: Vec<u8>) -> Response<Vec<u8>> {
    builder.body(body).unwrap_or_else(|_| {
        let mut fallback = Response::new(Vec::new());
        *fallback.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
        fallback
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    use crate::bridge::{Bridge, BridgeConfig, BridgeMode, EventSink, RecordingSink};
    use crate::install::InstallManager;

    async fn test_state(tag: &str) -> (Arc<AppState>, PathBuf) {
        let root =
            std::env::temp_dir().join(format!("chibi-viewfile-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let sink: Arc<dyn EventSink> = Arc::new(RecordingSink::new());
        let bridge = Bridge::launch(
            BridgeConfig::new(BridgeMode::Mock, root.clone()),
            Arc::clone(&sink),
        );
        let installs = InstallManager::new(sink);
        let settings_file = root.join("settings");
        (
            Arc::new(AppState::new(
                Arc::new(bridge),
                root.clone(),
                settings_file,
                installs,
            )),
            root,
        )
    }

    fn request(method: &str, uri: &str) -> Request<Vec<u8>> {
        Request::builder()
            .method(method)
            .uri(uri)
            .body(Vec::new())
            .unwrap()
    }

    fn ranged_request(method: &str, uri: &str, range: &str) -> Request<Vec<u8>> {
        Request::builder()
            .method(method)
            .uri(uri)
            .header(RANGE, range)
            .body(Vec::new())
            .unwrap()
    }

    fn header<'a>(response: &'a Response<Vec<u8>>, name: &str) -> Option<&'a str> {
        response.headers().get(name).and_then(|v| v.to_str().ok())
    }

    /// `viewfile_uri` has the `asset_uri` shape: the whole path percent-
    /// encoded behind `viewfile://localhost/`, and the URL round-trips
    /// through `http::Uri` and `path_from_uri_path` back to the same path.
    #[test]
    fn viewfile_uri_matches_the_asset_uri_shape_and_round_trips() {
        assert_eq!(
            viewfile_uri(Path::new("/Users/dev/chibi-bot/data/media/1/42/u.png")),
            "viewfile://localhost/%2FUsers%2Fdev%2Fchibi-bot%2Fdata%2Fmedia%2F1%2F42%2Fu.png"
        );
        let tricky = Path::new("/data/a b/世界 (1).mp4");
        let uri = viewfile_uri(tricky);
        assert_eq!(
            uri,
            "viewfile://localhost/%2Fdata%2Fa%20b%2F%E4%B8%96%E7%95%8C%20(1).mp4"
        );
        let parsed: tauri::http::Uri = uri.parse().unwrap();
        assert_eq!(
            parsed.path(),
            "/%2Fdata%2Fa%20b%2F%E4%B8%96%E7%95%8C%20(1).mp4"
        );
        assert_eq!(path_from_uri_path(parsed.path()), tricky);
        // A malformed escape is left verbatim instead of panicking.
        assert_eq!(
            path_from_uri_path("/%2Fdata%2F%ZZ.txt"),
            PathBuf::from("/data/%ZZ.txt")
        );
    }

    /// Every supported Range form, clamped, unsatisfiable and malformed.
    #[test]
    fn range_parser_handles_all_forms() {
        // bytes=start-end
        assert_eq!(parse_range_header("bytes=0-99", 1000), Ok((0, 99)));
        assert_eq!(parse_range_header("bytes=10-99", 1000), Ok((10, 99)));
        // end past the file end is clamped
        assert_eq!(parse_range_header("bytes=5-5000", 20), Ok((5, 19)));
        // bytes=start-
        assert_eq!(parse_range_header("bytes=10-", 1000), Ok((10, 999)));
        assert_eq!(parse_range_header("bytes=0-", 20), Ok((0, 19)));
        // bytes=-N suffix
        assert_eq!(parse_range_header("bytes=-50", 1000), Ok((950, 999)));
        // suffix larger than the file selects the whole file
        assert_eq!(parse_range_header("bytes=-5000", 20), Ok((0, 19)));
        // unit is case-insensitive
        assert_eq!(parse_range_header("BYTES=0-0", 10), Ok((0, 0)));
        // single byte
        assert_eq!(parse_range_header("bytes=9-9", 10), Ok((9, 9)));
    }

    /// A start at or past the file length (or a zero-length file) is
    /// unsatisfiable; malformed and multi-range headers are invalid.
    #[test]
    fn range_parser_rejects_unsatisfiable_and_malformed_headers() {
        assert_eq!(
            parse_range_header("bytes=10-", 10),
            Err(RangeError::Unsatisfiable)
        );
        assert_eq!(
            parse_range_header("bytes=10-20", 10),
            Err(RangeError::Unsatisfiable)
        );
        assert_eq!(
            parse_range_header("bytes=-0", 10),
            Err(RangeError::Unsatisfiable)
        );
        // Zero-length file: no range is satisfiable.
        assert_eq!(
            parse_range_header("bytes=0-", 0),
            Err(RangeError::Unsatisfiable)
        );
        assert_eq!(
            parse_range_header("bytes=-5", 0),
            Err(RangeError::Unsatisfiable)
        );
        // Malformed headers.
        for bad in [
            "",
            "bytes",
            "bytes=",
            "bytes=-",
            "bytes=abc-def",
            "bytes=5-1",
            "bytes=0-1,5-6",
            "items=0-5",
            "bytes=+0-5",
            "bytes=0-5-9",
        ] {
            assert_eq!(
                parse_range_header(bad, 100),
                Err(RangeError::Invalid),
                "header {bad:?} must be invalid"
            );
        }
    }

    /// Content types by extension, case-insensitive, with the octet-stream
    /// fallback.
    #[test]
    fn content_type_mapping_covers_image_video_pdf_text_and_fallback() {
        let cases = [
            ("a.png", "image/png"),
            ("a.JPG", "image/jpeg"),
            ("a.jpeg", "image/jpeg"),
            ("a.gif", "image/gif"),
            ("a.webp", "image/webp"),
            ("a.svg", "image/svg+xml"),
            ("a.bmp", "image/bmp"),
            ("a.ico", "image/x-icon"),
            ("a.avif", "image/avif"),
            ("a.mp4", "video/mp4"),
            ("a.webm", "video/webm"),
            ("a.mov", "video/quicktime"),
            ("a.m4v", "video/x-m4v"),
            ("a.ogv", "video/ogg"),
            ("a.pdf", "application/pdf"),
            ("notes.md", "text/markdown"),
            ("notes.MARKDOWN", "text/markdown"),
            ("main.rs", "text/plain"),
            ("app.ts", "text/plain"),
            ("config.json", "application/json"),
            ("index.html", "text/html"),
            ("style.css", "text/css"),
            ("data.yaml", "application/yaml"),
            ("Cargo.toml", "text/plain"),
            ("readme.txt", "text/plain"),
            ("archive.bin", "application/octet-stream"),
            ("no-extension", "application/octet-stream"),
        ];
        for (name, expected) in cases {
            assert_eq!(
                content_type_for_path(Path::new(name)),
                expected,
                "content type of {name}"
            );
        }
    }

    /// OPTIONS is a 204 preflight with CORS headers, without touching the
    /// allowlist (works even before the app state exists).
    #[test]
    fn options_preflight_is_204_with_cors_and_no_allowlist_check() {
        let response = respond(
            None,
            &request("OPTIONS", "viewfile://localhost/%2Fetc%2Fpasswd"),
        );
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(header(&response, "access-control-allow-origin"), Some("*"));
        assert_eq!(
            header(&response, "access-control-allow-methods"),
            Some("GET, HEAD, OPTIONS")
        );
        assert_eq!(
            header(&response, "access-control-allow-headers"),
            Some("Range")
        );
        assert_eq!(
            header(&response, "access-control-expose-headers"),
            Some("Content-Range, Content-Length, Accept-Ranges")
        );
        assert!(response.body().is_empty());
    }

    /// Non-GET/HEAD methods are 405 with CORS headers, also without state.
    #[test]
    fn non_get_or_head_is_405_with_cors() {
        for method in ["POST", "PUT", "DELETE", "PATCH"] {
            let response = respond(
                None,
                &request(method, "viewfile://localhost/%2Ftmp%2Fa.png"),
            );
            assert_eq!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "method {method}"
            );
            assert_eq!(header(&response, "access-control-allow-origin"), Some("*"));
            assert!(response.body().is_empty());
        }
    }

    /// A missing file is 404 and an existing but unapproved file is 403, both
    /// with CORS headers and an empty body (no bytes ever leak).
    #[tokio::test]
    async fn missing_file_is_404_and_unapproved_file_is_403() {
        let (state, root) = test_state("gates").await;
        let missing = root.join("missing.png");
        let response = respond(Some(&state), &request("GET", &viewfile_uri(&missing)));
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(header(&response, "access-control-allow-origin"), Some("*"));
        assert!(response.body().is_empty());

        let secret = root.join("secret.png");
        std::fs::write(&secret, b"private bytes").unwrap();
        let response = respond(Some(&state), &request("GET", &viewfile_uri(&secret)));
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(header(&response, "access-control-allow-origin"), Some("*"));
        assert!(response.body().is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// An approved file is served with 200, its content type, the full length
    /// and Accept-Ranges; the URL with spaces and non-ASCII characters in the
    /// path round-trips through the request URI.
    #[tokio::test]
    async fn approved_file_is_served_with_200_through_the_encoded_url() {
        let (state, root) = test_state("full").await;
        let file = root.join("a b 世界.png");
        let payload = b"\x89PNG\r\n\x1a\nimage-bytes";
        std::fs::write(&file, payload).unwrap();
        state.approve_view_file(&file).unwrap();

        let uri = viewfile_uri(&file);
        let response = respond(Some(&state), &request("GET", &uri));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(header(&response, "content-type"), Some("image/png"));
        assert_eq!(header(&response, "accept-ranges"), Some("bytes"));
        assert_eq!(
            header(&response, "content-length"),
            Some(payload.len().to_string().as_str())
        );
        assert_eq!(header(&response, "access-control-allow-origin"), Some("*"));
        assert_eq!(response.body(), payload);
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// HEAD answers the headers with an empty body.
    #[tokio::test]
    async fn head_answers_headers_without_a_body() {
        let (state, root) = test_state("head").await;
        let file = root.join("clip.mp4");
        std::fs::write(&file, b"0123456789").unwrap();
        state.approve_view_file(&file).unwrap();

        let response = respond(Some(&state), &request("HEAD", &viewfile_uri(&file)));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(header(&response, "content-type"), Some("video/mp4"));
        assert_eq!(header(&response, "content-length"), Some("10"));
        assert_eq!(header(&response, "accept-ranges"), Some("bytes"));
        assert!(response.body().is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// The three Range forms answer 206 with the right Content-Range,
    /// Content-Length, Accept-Ranges and body slice.
    #[tokio::test]
    async fn range_requests_answer_206_with_the_requested_slice() {
        let (state, root) = test_state("range").await;
        let file = root.join("clip.mp4");
        std::fs::write(&file, b"0123456789").unwrap();
        state.approve_view_file(&file).unwrap();
        let uri = viewfile_uri(&file);

        // bytes=start-end
        let response = respond(Some(&state), &ranged_request("GET", &uri, "bytes=2-5"));
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(header(&response, "content-range"), Some("bytes 2-5/10"));
        assert_eq!(header(&response, "content-length"), Some("4"));
        assert_eq!(header(&response, "accept-ranges"), Some("bytes"));
        assert_eq!(header(&response, "content-type"), Some("video/mp4"));
        assert_eq!(header(&response, "access-control-allow-origin"), Some("*"));
        assert_eq!(response.body(), b"2345");

        // bytes=start-
        let response = respond(Some(&state), &ranged_request("GET", &uri, "bytes=7-"));
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(header(&response, "content-range"), Some("bytes 7-9/10"));
        assert_eq!(header(&response, "content-length"), Some("3"));
        assert_eq!(response.body(), b"789");

        // bytes=-N
        let response = respond(Some(&state), &ranged_request("GET", &uri, "bytes=-3"));
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(header(&response, "content-range"), Some("bytes 7-9/10"));
        assert_eq!(header(&response, "content-length"), Some("3"));
        assert_eq!(response.body(), b"789");

        // end past the file end is clamped
        let response = respond(Some(&state), &ranged_request("GET", &uri, "bytes=8-100"));
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(header(&response, "content-range"), Some("bytes 8-9/10"));
        assert_eq!(response.body(), b"89");

        // HEAD with a Range answers headers only
        let response = respond(Some(&state), &ranged_request("HEAD", &uri, "bytes=0-3"));
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(header(&response, "content-range"), Some("bytes 0-3/10"));
        assert!(response.body().is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Unsatisfiable, malformed and multi-range headers answer 416 with
    /// `Content-Range: bytes */<len>`, CORS headers and an empty body.
    #[tokio::test]
    async fn invalid_and_unsatisfiable_ranges_answer_416() {
        let (state, root) = test_state("416").await;
        let file = root.join("clip.mp4");
        std::fs::write(&file, b"0123456789").unwrap();
        state.approve_view_file(&file).unwrap();
        let uri = viewfile_uri(&file);

        for bad in [
            "bytes=10-",
            "bytes=50-60",
            "bytes=abc",
            "bytes=0-1,4-5",
            "bytes=5-2",
        ] {
            let response = respond(Some(&state), &ranged_request("GET", &uri, bad));
            assert_eq!(
                response.status(),
                StatusCode::RANGE_NOT_SATISFIABLE,
                "range {bad:?}"
            );
            assert_eq!(header(&response, "content-range"), Some("bytes */10"));
            assert_eq!(header(&response, "access-control-allow-origin"), Some("*"));
            assert!(response.body().is_empty());
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A zero-length file is served as 200 with length 0 and an empty body,
    /// and any Range against it is 416 with `bytes */0` (never a panic).
    #[tokio::test]
    async fn zero_length_file_is_200_and_range_is_416() {
        let (state, root) = test_state("empty").await;
        let file = root.join("empty.png");
        std::fs::write(&file, b"").unwrap();
        state.approve_view_file(&file).unwrap();
        let uri = viewfile_uri(&file);

        let response = respond(Some(&state), &request("GET", &uri));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(header(&response, "content-length"), Some("0"));
        assert_eq!(header(&response, "accept-ranges"), Some("bytes"));
        assert!(response.body().is_empty());

        let response = respond(Some(&state), &ranged_request("GET", &uri, "bytes=0-"));
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(header(&response, "content-range"), Some("bytes */0"));
        assert!(response.body().is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A single Range response is capped at VIEWFILE_RANGE_MAX_LEN bytes and
    /// reports the shortened Content-Range.
    #[tokio::test]
    async fn a_single_range_response_is_capped() {
        let (state, root) = test_state("cap").await;
        let file = root.join("big.mp4");
        let payload = vec![0x5au8; VIEWFILE_RANGE_MAX_LEN as usize + 100];
        std::fs::write(&file, &payload).unwrap();
        state.approve_view_file(&file).unwrap();

        let response = respond(
            Some(&state),
            &ranged_request("GET", &viewfile_uri(&file), "bytes=0-"),
        );
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            header(&response, "content-range"),
            Some(format!("bytes 0-{}/{}", VIEWFILE_RANGE_MAX_LEN - 1, payload.len()).as_str())
        );
        assert_eq!(
            header(&response, "content-length"),
            Some(VIEWFILE_RANGE_MAX_LEN.to_string().as_str())
        );
        assert_eq!(response.body().len(), VIEWFILE_RANGE_MAX_LEN as usize);

        // The next range continues from the cap boundary.
        let next_start = VIEWFILE_RANGE_MAX_LEN;
        let response = respond(
            Some(&state),
            &ranged_request("GET", &viewfile_uri(&file), &format!("bytes={next_start}-")),
        );
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            header(&response, "content-range"),
            Some(format!("bytes {next_start}-{}/{}", payload.len() - 1, payload.len()).as_str())
        );
        assert_eq!(response.body().len(), 100);
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A file above VIEWFILE_MAX_FILE_BYTES is refused with 413 and no body.
    /// The file is sparse (`set_len` only), so the test costs no disk space.
    #[tokio::test]
    async fn a_file_over_the_max_file_bytes_is_413() {
        let (state, root) = test_state("maxbytes").await;
        let file = root.join("enormous.mp4");
        let handle = std::fs::File::create(&file).unwrap();
        handle.set_len(VIEWFILE_MAX_FILE_BYTES + 1).unwrap();
        drop(handle);
        state.approve_view_file(&file).unwrap();

        let response = respond(Some(&state), &request("GET", &viewfile_uri(&file)));
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(header(&response, "access-control-allow-origin"), Some("*"));
        assert!(response.body().is_empty());

        let response = respond(
            Some(&state),
            &ranged_request("GET", &viewfile_uri(&file), "bytes=0-3"),
        );
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert!(response.body().is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A no-Range request for a file larger than VIEWFILE_FULL_BODY_MAX is not
    /// buffered: 200 with Accept-Ranges, the full length and an empty body.
    #[tokio::test]
    async fn a_file_over_the_full_body_max_is_not_buffered() {
        let (state, root) = test_state("large").await;
        let file = root.join("huge.mp4");
        let handle = std::fs::File::create(&file).unwrap();
        handle.set_len(VIEWFILE_FULL_BODY_MAX + 1).unwrap();
        drop(handle);
        state.approve_view_file(&file).unwrap();

        let response = respond(Some(&state), &request("GET", &viewfile_uri(&file)));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(header(&response, "accept-ranges"), Some("bytes"));
        assert_eq!(
            header(&response, "content-length"),
            Some((VIEWFILE_FULL_BODY_MAX + 1).to_string().as_str())
        );
        assert!(response.body().is_empty());

        // A Range request on the same file still streams the requested slice.
        let response = respond(
            Some(&state),
            &ranged_request("GET", &viewfile_uri(&file), "bytes=0-3"),
        );
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.body().len(), 4);
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Symlink swap after approval: the allowlist holds the canonical path of
    /// the original file; once it is replaced by a symlink to another file,
    /// the protocol resolves the link to its unapproved target and answers 403
    /// (the target's bytes never leave).
    #[cfg(unix)]
    #[tokio::test]
    async fn symlink_swap_after_approval_is_rejected() {
        let (state, root) = test_state("swap").await;
        let approved = root.join("approved.png");
        std::fs::write(&approved, b"public").unwrap();
        let target = root.join("other.png");
        std::fs::write(&target, b"private").unwrap();
        state.approve_view_file(&approved).unwrap();

        // Before the swap the file serves normally.
        let response = respond(Some(&state), &request("GET", &viewfile_uri(&approved)));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body(), b"public");

        std::fs::remove_file(&approved).unwrap();
        std::os::unix::fs::symlink(&target, &approved).unwrap();

        let response = respond(Some(&state), &request("GET", &viewfile_uri(&approved)));
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(header(&response, "access-control-allow-origin"), Some("*"));
        assert!(response.body().is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// No managed state (looked up before `.setup()` ran, or the app handle
    /// dropped it) is a 503, never a panic.
    #[test]
    fn missing_app_state_is_503() {
        let response = respond(None, &request("GET", "viewfile://localhost/%2Ftmp%2Fa.png"));
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(header(&response, "access-control-allow-origin"), Some("*"));
        assert!(response.body().is_empty());
    }

    /// The command error mapping: `not_found` is 404, `invalid_value` is 403
    /// and anything else is 500, each with CORS headers.
    #[test]
    fn command_errors_map_to_http_statuses() {
        let not_found = CmdError::new(codes::NOT_FOUND, "file not found");
        let response = cmd_error_response(&not_found);
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(header(&response, "access-control-allow-origin"), Some("*"));

        let denied = CmdError::new(codes::INVALID_VALUE, "not approved for viewing");
        let response = cmd_error_response(&denied);
        assert_eq!(response.status(), StatusCode::FORBIDDEN);

        let other = CmdError::new(codes::IO, "open failed");
        let response = cmd_error_response(&other);
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    }

    /// A directory that somehow made it through the allowlist is not served:
    /// only regular files are.
    #[tokio::test]
    async fn a_directory_is_not_served() {
        let (state, root) = test_state("dir").await;
        let dir = root.join("folder.png");
        std::fs::create_dir_all(&dir).unwrap();
        state.approve_view_file(&dir).unwrap();

        let response = respond(Some(&state), &request("GET", &viewfile_uri(&dir)));
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert!(response.body().is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
