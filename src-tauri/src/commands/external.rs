//! External-URL commands: the crate version row and the system browser opener
//! with its http/https gate.

use super::{CmdError, codes};

/// Crate version, for the sidebar's About/footer row.
#[tauri::command]
pub fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

/// Open a URL in the system browser. The URL is validated first (`http` and
/// `https` only) and handed to the platform opener as one argument: no shell
/// ever parses it, so a query string cannot turn into a command. The spawn
/// runs on the blocking pool so a slow opener never stalls the runtime.
#[tauri::command(rename_all = "camelCase")]
pub async fn open_external(url: String) -> Result<(), CmdError> {
    validate_external_url(&url)?;
    tokio::task::spawn_blocking(move || {
        let (program, args) = opener_command(&url);
        std::process::Command::new(program)
            .args(args)
            .spawn()
            .map(|_| ())
            .map_err(|e| CmdError::new(codes::FAILED, format!("cannot open the browser: {e}")))
    })
    .await
    .map_err(|e| CmdError::new(codes::FAILED, format!("opener task failed: {e}")))?
}

/// The gate in front of the system opener: only web URLs get through. The
/// scheme must be `http` or `https` (any case) and the authority must carry a
/// non-empty host; an empty string, embedded whitespace and every other
/// scheme (`file:`, `javascript:`, `mailto:`) are refused as `invalid_value`.
pub(crate) fn validate_external_url(url: &str) -> Result<&str, CmdError> {
    let refused = |message: &str| CmdError::new(codes::INVALID_VALUE, message);
    if url.is_empty() || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(refused("the URL is empty or contains whitespace"));
    }
    let lower = url.to_ascii_lowercase();
    let rest = if lower.starts_with("https://") {
        &url[8..]
    } else if lower.starts_with("http://") {
        &url[7..]
    } else {
        return Err(refused("only http and https URLs can be opened"));
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or(authority);
    let host = host.split(':').next().unwrap_or(host);
    if host.is_empty() {
        return Err(refused("the URL has no host"));
    }
    Ok(url)
}

/// Program and arguments that hand one URL to the system browser. Split out
/// from the spawn so the platform mapping is unit-testable; the URL is
/// always its own argument and never a shell word.
pub(crate) fn opener_command(url: &str) -> (&'static str, Vec<String>) {
    opener_command_for(std::env::consts::OS, url)
}

/// The per-OS table behind [`opener_command`]; `os` is the value of
/// `std::env::consts::OS` (`macos`, `windows`, `linux`, ...).
pub(crate) fn opener_command_for(os: &str, url: &str) -> (&'static str, Vec<String>) {
    match os {
        "macos" => ("open", vec![url.to_owned()]),
        // `start` is a cmd builtin, so it needs cmd itself; the empty title
        // argument keeps a quoted URL from being read as the window title.
        "windows" => (
            "cmd",
            vec![
                "/C".to_owned(),
                "start".to_owned(),
                String::new(),
                url.to_owned(),
            ],
        ),
        _ => ("xdg-open", vec![url.to_owned()]),
    }
}
