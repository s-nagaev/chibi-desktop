//! External-URL tests: the http/https gate, the per-OS opener table and the
//! command refusal path.

use super::*;
use crate::commands::external::{opener_command, opener_command_for, validate_external_url};

/// The opener gate accepts only http and https URLs with a host; every
/// other scheme and a host-less or whitespace-carrying URL is refused.
#[test]
fn validate_external_url_accepts_only_web_urls_with_a_host() {
    assert_eq!(
        validate_external_url("https://github.com/sergio/chibi-desktop").unwrap(),
        "https://github.com/sergio/chibi-desktop"
    );
    assert_eq!(
        validate_external_url("http://example.test/path?q=1#frag").unwrap(),
        "http://example.test/path?q=1#frag"
    );
    assert_eq!(
        validate_external_url("HTTPS://Example.TEST/Readme").unwrap(),
        "HTTPS://Example.TEST/Readme",
        "the scheme is matched case-insensitively"
    );
    assert_eq!(
        validate_external_url("https://user@example.test:8080/x").unwrap(),
        "https://user@example.test:8080/x"
    );

    for bad in [
        "",
        "   ",
        " https://github.com/sergio/chibi-desktop",
        "https://github.com/sergio chibi",
        "https://",
        "https:///path",
        "http://?q=1",
        "http://#frag",
        "https://:8080/x",
        "javascript:alert(1)",
        "file:///etc/passwd",
        "mailto:someone@example.test",
        "ftp://example.test/file",
        "github.com/sergio/chibi-desktop",
        "//github.com/sergio/chibi-desktop",
    ] {
        let err = validate_external_url(bad)
            .err()
            .unwrap_or_else(|| panic!("expected {bad:?} to be refused"));
        assert_eq!(err.code, codes::INVALID_VALUE, "for {bad:?}");
    }
}

/// Each platform gets its own opener, and the URL never passes through
/// a shell: it is one argv word on macOS/Linux and the start argument on
/// Windows.
#[test]
fn opener_command_maps_platforms_and_keeps_the_url_as_one_argument() {
    let url = "https://github.com/sergio/chibi-desktop/issues?q=a%20b&x=1";
    assert_eq!(
        opener_command_for("macos", url),
        ("open", vec![url.to_owned()])
    );
    assert_eq!(
        opener_command_for("linux", url),
        ("xdg-open", vec![url.to_owned()])
    );
    assert_eq!(
        opener_command_for("windows", url),
        (
            "cmd",
            vec![
                "/C".to_owned(),
                "start".to_owned(),
                String::new(),
                url.to_owned(),
            ]
        )
    );
    // The host platform resolves through the same table.
    let (program, args) = opener_command(url);
    assert!(!program.is_empty());
    assert_eq!(args.last().map(String::as_str), Some(url));
}

/// The command answers a refusal without ever spawning a process when
/// the URL is not a web URL.
#[tokio::test]
async fn open_external_refuses_a_non_web_url() {
    let err = open_external("file:///etc/passwd".to_owned())
        .await
        .unwrap_err();
    assert_eq!(err.code, codes::INVALID_VALUE);
    assert!(err.message.contains("http"), "{}", err.message);
}
