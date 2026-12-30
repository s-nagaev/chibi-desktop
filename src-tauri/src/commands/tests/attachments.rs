//! Attachment command tests: storage validation, copy, filename sniffing and the
//! asset URI shape.

use super::test_state;
use super::*;
use crate::commands::attachments::{
    asset_uri, compose_attachment_filename, copy_attachment, extension_for_bytes, has_extension,
};

// -----------------------------------------------------------------------
// Media attachments (get_attachments / download / asset URI)
// -----------------------------------------------------------------------

/// `get_attachments` in mock mode answers an empty history (the mock
/// session records no attachments) instead of failing, so the UI gate
/// behaves identically in `--mock` development mode.
#[tokio::test]
async fn get_attachments_answers_an_empty_history_in_mock_mode() {
    let (state, root) = test_state("attachments-mock").await;
    let history = state
        .bridge
        .get_attachments("11111111-2222-4333-8444-555555555555")
        .await
        .expect("mock history");
    assert!(history.is_empty());
    std::fs::remove_dir_all(&root).unwrap();
}

/// Storage validation precondition: the canonical form of the storage
/// root contains a stored file's canonical form, and a file outside the
/// storage never prefix-matches. This pins the contract
/// `validate_attachment_path` enforces (the helper itself reads the
/// hardcoded `~/chibi-bot` base, which a test cannot redirect).
#[test]
fn attachment_path_prefix_contract_holds_for_canonical_paths() {
    let real_root = std::env::temp_dir().join(format!("chibi-att-root-{}", uuid::Uuid::new_v4()));
    let media = real_root.join("media").join("1").join("42");
    std::fs::create_dir_all(&media).unwrap();
    let file = media.join("uuid.png");
    std::fs::write(&file, b"png").unwrap();

    let outside = std::env::temp_dir().join(format!("chibi-att-out-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&outside).unwrap();
    let secret = outside.join("secret.txt");
    std::fs::write(&secret, b"secret").unwrap();

    let canonical_root = real_root.canonicalize().unwrap();
    let canonical_file = file.canonicalize().unwrap();
    assert!(canonical_file.starts_with(&canonical_root));
    assert!(
        !secret.canonicalize().unwrap().starts_with(&canonical_root),
        "the outside file must not prefix-match (test precondition)"
    );

    std::fs::remove_dir_all(&real_root).unwrap();
    std::fs::remove_dir_all(&outside).unwrap();
}

/// The copy behind `download_attachment`: creates the destination's
/// parents, copies the bytes, and answers the saved path.
#[tokio::test]
async fn copy_attachment_copies_bytes_and_creates_parents() {
    let root = std::env::temp_dir().join(format!("chibi-att-copy-{}", uuid::Uuid::new_v4()));
    let source = root.join("media").join("1").join("42").join("uuid.png");
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(&source, b"png-bytes").unwrap();

    let destination = root.join("downloads").join("cover.png");
    let saved = copy_attachment(&source, &destination)
        .await
        .expect("copy succeeds");
    assert_eq!(saved.saved_path, destination.display().to_string());
    assert_eq!(std::fs::read(&destination).unwrap(), b"png-bytes");
    std::fs::remove_dir_all(&root).unwrap();
}

/// A non-regular-file source (missing path) fails the download with the
/// typed `invalid_value` error instead of a raw io error.
#[tokio::test]
async fn copy_attachment_rejects_a_missing_source() {
    let root = std::env::temp_dir().join(format!("chibi-att-miss-{}", uuid::Uuid::new_v4()));
    let err = copy_attachment(&root.join("gone.png"), &root.join("out.png"))
        .await
        .unwrap_err();
    assert_eq!(err.code, codes::INVALID_VALUE);
    std::fs::remove_dir_all(&root).ok();
}

/// The byte sniffing behind `resolve_attachment_filename`: the extension
/// comes from the file bytes (not from a mime hint), and unknown bytes
/// answer `None`.
#[test]
fn extension_for_bytes_detects_common_media_types() {
    let jpeg = [
        0xff_u8, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46,
    ];
    let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
    let webp = b"RIFF\x24\x00\x00\x00WEBPVP8 ";
    let mp4 = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom";
    let gif = b"GIF89a\x01\x00\x01\x00";
    let pdf = b"%PDF-1.7\n";
    let mp3 = b"ID3\x04\x00\x00\x00\x00\x00\x00";

    assert_eq!(extension_for_bytes(&jpeg), Some("jpg".to_owned()));
    assert_eq!(extension_for_bytes(png), Some("png".to_owned()));
    assert_eq!(extension_for_bytes(webp), Some("webp".to_owned()));
    assert_eq!(extension_for_bytes(mp4), Some("mp4".to_owned()));
    assert_eq!(extension_for_bytes(gif), Some("gif".to_owned()));
    assert_eq!(extension_for_bytes(pdf), Some("pdf".to_owned()));
    assert_eq!(extension_for_bytes(mp3), Some("mp3".to_owned()));
    assert_eq!(extension_for_bytes(b"plain text, no signature"), None);
    assert_eq!(extension_for_bytes(b""), None);
}

/// `has_extension` follows `Path::extension`: a dotted name has one, a
/// bare hash (and a hidden dotfile) does not.
#[test]
fn has_extension_matches_path_extension() {
    assert!(has_extension("photo.png"));
    assert!(has_extension("archive.tar.gz"));
    assert!(!has_extension("c5a4a49145b54c9a94942b103345ffa3"));
    assert!(!has_extension(".bashrc"));
    assert!(!has_extension(""));
}

/// Name composition: a name with an existing extension is untouched, an
/// empty base falls back to the source file name stem, and an unknown
/// byte signature falls back to the source path's own extension.
#[test]
fn compose_attachment_filename_fills_only_the_missing_extension() {
    let source = Path::new("/storage/media/1/42/abc");
    assert_eq!(
        compose_attachment_filename("report.pdf", source, Some("png")),
        "report.pdf"
    );
    assert_eq!(
        compose_attachment_filename("c5a4a491", source, Some("jpg")),
        "c5a4a491.jpg"
    );
    assert_eq!(
        compose_attachment_filename("", Path::new("/storage/media/1/42/cover"), Some("png")),
        "cover.png"
    );
    assert_eq!(
        compose_attachment_filename("c5a4a491", Path::new("/storage/media/1/42/abc.png"), None),
        "c5a4a491.png"
    );
    assert_eq!(
        compose_attachment_filename("c5a4a491", source, None),
        "c5a4a491"
    );
    assert_eq!(compose_attachment_filename("", source, None), "");
}

/// The command's state logic: an allowlisted extension-less file gets the
/// sniffed extension, a name with an extension is returned without
/// touching the disk (even a nonexistent path), and an unapproved path is
/// refused.
#[tokio::test]
async fn resolve_attachment_filename_uses_the_view_allowlist_and_sniffs_bytes() {
    let (state, root) = test_state("resolve-name").await;
    let stored = root.join("stored-hash");
    std::fs::write(&stored, [0xff_u8, 0xd8, 0xff, 0xe0, 0x00, 0x10]).unwrap();

    // Not approved yet: the path is refused as not approved for viewing.
    let err = state
        .resolve_attachment_filename(&stored, "c5a4a49145b54c9a94942b103345ffa3".to_owned())
        .await
        .unwrap_err();
    assert_eq!(err.code, codes::INVALID_VALUE);

    state.approve_view_file(&stored).unwrap();
    let resolved = state
        .resolve_attachment_filename(&stored, "c5a4a49145b54c9a94942b103345ffa3".to_owned())
        .await
        .expect("allowlisted file resolves");
    assert_eq!(resolved, "c5a4a49145b54c9a94942b103345ffa3.jpg");

    // An existing extension short-circuits before any disk access.
    let resolved = state
        .resolve_attachment_filename(
            Path::new("/nonexistent/never/read.png"),
            "already.png".to_owned(),
        )
        .await
        .expect("existing extension is returned as-is");
    assert_eq!(resolved, "already.png");

    // An empty base uses the source file name.
    let resolved = state
        .resolve_attachment_filename(&stored, String::new())
        .await
        .expect("empty base resolves");
    assert_eq!(resolved, "stored-hash.jpg");

    std::fs::remove_dir_all(&root).unwrap();
}

/// The asset URI is the webview's `convertFileSrc` shape: percent-encoded
/// path behind `asset://localhost/` (and reserved characters survive a
/// round trip through the encoding).
#[test]
fn asset_uri_matches_the_convert_file_src_shape() {
    // The webview's convertFileSrc percent-encodes the WHOLE path
    // (separators included) behind `asset://localhost/`.
    assert_eq!(
        asset_uri("/Users/dev/chibi-bot/data/media/1/42/u.png"),
        "asset://localhost/%2FUsers%2Fdev%2Fchibi-bot%2Fdata%2Fmedia%2F1%2F42%2Fu.png"
    );
    // Spaces and non-ASCII are escaped like encodeURIComponent.
    assert_eq!(
        asset_uri("/data/a b/世界.png"),
        "asset://localhost/%2Fdata%2Fa%20b%2F%E4%B8%96%E7%95%8C.png"
    );
    // Unreserved special characters pass through untouched.
    assert_eq!(
        asset_uri("/data/file-name_v2.0(1)!.png"),
        "asset://localhost/%2Fdata%2Ffile-name_v2.0(1)!.png"
    );
}
