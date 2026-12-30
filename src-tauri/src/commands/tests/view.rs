//! File-pane view tests: the allowlist gate, binary sniff, capped UTF-8-safe
//! reads and the save-destination checks.

use super::*;
use super::{temp_root, test_state};
use crate::commands::attachments::save_directory_from;
use crate::commands::view::{allow_view_path, read_view_file};

// -----------------------------------------------------------------------
// View-file allowlist (splitview_file_access)
// -----------------------------------------------------------------------

/// An approved text file reads back with its content, full size and a
/// present mtime; the allowlist gate passes the canonical path through.
#[test]
fn allowlisted_read_returns_the_text_content_size_and_mtime() {
    let root = temp_root("read");
    let file = root.join("notes.txt");
    std::fs::write(&file, "hello, file pane").unwrap();
    let mut allowlist = HashSet::new();
    let approved = allow_view_path(&mut allowlist, &file).unwrap();
    assert_eq!(approved, file.canonicalize().unwrap());

    let read = read_view_file(&allowlist, &file, None).expect("approved read succeeds");
    match read {
        ViewFileRead::Text {
            content,
            truncated,
            size,
            mtime,
        } => {
            assert_eq!(content, "hello, file pane");
            assert!(!truncated);
            assert_eq!(size, 16);
            assert!(mtime.is_some(), "mtime is reported in seconds");
        }
        ViewFileRead::Binary {} => panic!("text file must not sniff as binary"),
    }
    std::fs::remove_dir_all(&root).unwrap();
}

/// A path that was never approved is refused with `invalid_value`, and the
/// message names the path as not approved for viewing.
#[test]
fn non_allowlisted_read_is_rejected() {
    let root = temp_root("denied");
    let file = root.join("secret.txt");
    std::fs::write(&file, "do not show").unwrap();
    let allowlist = HashSet::new();

    let err = read_view_file(&allowlist, &file, None).unwrap_err();
    assert_eq!(err.code, codes::INVALID_VALUE);
    assert!(
        err.message.contains("not approved for viewing"),
        "message names the gate: {}",
        err.message
    );
    assert!(err.message.contains("secret.txt"), "message names the path");
    std::fs::remove_dir_all(&root).unwrap();
}

/// Symlink-swap protection: approve a real file, then replace it with a
/// symlink to another (unapproved) file. The read-time canonicalization
/// resolves the link to its target, which is not allowlisted, so the read
/// is refused and the target's bytes never leave.
#[cfg(unix)]
#[test]
fn symlink_swap_after_approval_is_rejected() {
    let root = temp_root("swap");
    let approved = root.join("approved.txt");
    std::fs::write(&approved, "public").unwrap();
    let target = root.join("other.txt");
    std::fs::write(&target, "private").unwrap();

    let mut allowlist = HashSet::new();
    let canonical = allow_view_path(&mut allowlist, &approved).unwrap();

    std::fs::remove_file(&canonical).unwrap();
    std::os::unix::fs::symlink(&target, &canonical).unwrap();

    let err = read_view_file(&allowlist, &canonical, None).unwrap_err();
    assert_eq!(err.code, codes::INVALID_VALUE);
    // The literal original path resolves the same way: symlink target is
    // not approved.
    let err = read_view_file(&allowlist, &approved, None).unwrap_err();
    assert_eq!(err.code, codes::INVALID_VALUE);
    assert!(!allowlist.contains(&target.canonicalize().unwrap()));
    std::fs::remove_dir_all(&root).unwrap();
}

/// A NUL byte inside the first 8 KB marks the file binary; no content is
/// returned.
#[test]
fn binary_sniff_returns_the_binary_placeholder() {
    let root = temp_root("binary");
    let file = root.join("picture.bin");
    let mut bytes = vec![0x89u8, b'P', b'N', b'G'];
    bytes.extend_from_slice(&[0u8; 4]);
    bytes.extend_from_slice(b"tail");
    std::fs::write(&file, &bytes).unwrap();

    let mut allowlist = HashSet::new();
    allow_view_path(&mut allowlist, &file).unwrap();
    assert_eq!(
        read_view_file(&allowlist, &file, None).unwrap(),
        ViewFileRead::Binary {}
    );
    std::fs::remove_dir_all(&root).unwrap();
}

/// A text file is returned up to the requested cap with `truncated: true`
/// and the full file size; a file at or under the cap is not truncated.
#[test]
fn cap_truncates_the_head_and_flags_it() {
    let root = temp_root("cap");
    let file = root.join("log.txt");
    std::fs::write(&file, "0123456789abcdef").unwrap();

    let mut allowlist = HashSet::new();
    allow_view_path(&mut allowlist, &file).unwrap();

    let read = read_view_file(&allowlist, &file, Some(5)).unwrap();
    match read {
        ViewFileRead::Text {
            content,
            truncated,
            size,
            ..
        } => {
            assert_eq!(content, "01234");
            assert!(truncated, "a longer file is flagged truncated");
            assert_eq!(size, 16, "size is the full file size");
        }
        ViewFileRead::Binary {} => panic!("text must stay text"),
    }

    let whole = read_view_file(&allowlist, &file, None).unwrap();
    match whole {
        ViewFileRead::Text {
            content, truncated, ..
        } => {
            assert_eq!(content, "0123456789abcdef");
            assert!(!truncated);
        }
        ViewFileRead::Binary {} => panic!("text must stay text"),
    }
    std::fs::remove_dir_all(&root).unwrap();
}

/// The cap is clamped to `VIEW_MAX_BYTES`: asking for more than the hard
/// cap never reads past it, and the request is honored as the hard cap.
#[test]
fn request_beyond_the_hard_cap_is_clamped() {
    let root = temp_root("clamp");
    let file = root.join("big.txt");
    let payload = vec![b'a'; VIEW_MAX_BYTES as usize + 10];
    std::fs::write(&file, &payload).unwrap();

    let mut allowlist = HashSet::new();
    allow_view_path(&mut allowlist, &file).unwrap();
    let read = read_view_file(&allowlist, &file, Some(u32::MAX)).unwrap();
    match read {
        ViewFileRead::Text {
            content,
            truncated,
            size,
            ..
        } => {
            assert_eq!(content.len(), VIEW_MAX_BYTES as usize);
            assert!(truncated);
            assert_eq!(size, payload.len() as u64);
        }
        ViewFileRead::Binary {} => panic!("text must stay text"),
    }
    std::fs::remove_dir_all(&root).unwrap();
}

/// A cap that lands inside a multi-byte UTF-8 character backs up to the
/// character boundary instead of emitting a broken sequence.
#[test]
fn truncation_never_splits_a_utf8_character() {
    let root = temp_root("utf8-cut");
    let file = root.join("unicode.txt");
    // "a" + two-byte "é" + two-byte "é": a cap of 2 splits the first é.
    std::fs::write(&file, "aéé").unwrap();

    let mut allowlist = HashSet::new();
    allow_view_path(&mut allowlist, &file).unwrap();
    match read_view_file(&allowlist, &file, Some(2)).unwrap() {
        ViewFileRead::Text {
            content, truncated, ..
        } => {
            assert_eq!(content, "a", "the split character is dropped whole");
            assert!(truncated);
        }
        ViewFileRead::Binary {} => panic!("text must stay text"),
    }
    std::fs::remove_dir_all(&root).unwrap();
}

/// Invalid UTF-8 bytes are decoded lossily (replacement characters), never
/// a panic and never an error.
#[test]
fn invalid_utf8_is_decoded_lossily() {
    let root = temp_root("lossy");
    let file = root.join("broken.txt");
    std::fs::write(&file, [b'a', 0xff, 0xfe, b'b']).unwrap();

    let mut allowlist = HashSet::new();
    allow_view_path(&mut allowlist, &file).unwrap();
    match read_view_file(&allowlist, &file, None).unwrap() {
        ViewFileRead::Text { content, size, .. } => {
            assert!(content.starts_with('a'));
            assert!(content.ends_with('b'));
            assert!(content.contains('\u{FFFD}'), "lossy replacement chars");
            assert_eq!(size, 4);
        }
        ViewFileRead::Binary {} => panic!("no NUL byte: not binary"),
    }
    std::fs::remove_dir_all(&root).unwrap();
}

/// Approving a missing path fails with `not_found` and leaves the
/// allowlist untouched.
#[test]
fn approve_on_a_missing_path_returns_not_found() {
    let root = temp_root("missing");
    let mut allowlist = HashSet::new();
    let err = allow_view_path(&mut allowlist, &root.join("nope.txt")).unwrap_err();
    assert_eq!(err.code, codes::NOT_FOUND);
    assert!(allowlist.is_empty());
    std::fs::remove_dir_all(&root).unwrap();
}

/// `read_text_file` on the state goes through the same allowlist gate: the
/// state starts empty, `approve_view_file` fills it, and a read of an
/// unapproved path fails in between.
#[tokio::test]
async fn state_approve_and_read_share_one_allowlist() {
    let (state, root) = test_state("view-list").await;
    let file = root.join("pane.md");
    std::fs::write(&file, "# heading").unwrap();

    let denied = state.read_text_file(&file, None).unwrap_err();
    assert_eq!(denied.code, codes::INVALID_VALUE);

    let approved = state.approve_view_file(&file).expect("approved");
    assert_eq!(approved, file.canonicalize().unwrap());
    match state.read_text_file(&file, None).unwrap() {
        ViewFileRead::Text { content, .. } => assert_eq!(content, "# heading"),
        ViewFileRead::Binary {} => panic!("markdown is text"),
    }

    let missing = state
        .approve_view_file(&root.join("absent.md"))
        .unwrap_err();
    assert_eq!(missing.code, codes::NOT_FOUND);
    std::fs::remove_dir_all(&root).unwrap();
}

/// `save_view_file` copies an allowlisted file to a destination (creating
/// its parent directories), answers the saved path and leaves the source
/// untouched.
#[tokio::test]
async fn save_view_file_copies_an_allowlisted_file() {
    let (state, root) = test_state("save-ok").await;
    let file = root.join("source").join("notes.md");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "# saved notes").unwrap();
    state.approve_view_file(&file).expect("approved");

    let destination = root.join("exports").join("nested").join("notes.md");
    let saved = state
        .save_view_file(&file, &destination)
        .await
        .expect("save succeeds");
    assert_eq!(saved.saved_path, destination.display().to_string());
    assert_eq!(
        std::fs::read_to_string(&destination).unwrap(),
        "# saved notes"
    );
    assert!(file.is_file(), "the source stays in place");
    std::fs::remove_dir_all(&root).unwrap();
}

/// The source must pass the same view allowlist as `read_text_file`: an
/// unapproved path is refused and nothing is written.
#[tokio::test]
async fn save_view_file_rejects_a_non_allowlisted_source() {
    let (state, root) = test_state("save-denied").await;
    let secret = root.join("secret.txt");
    std::fs::write(&secret, "do not copy").unwrap();
    let destination = root.join("leak.txt");

    let err = state
        .save_view_file(&secret, &destination)
        .await
        .unwrap_err();
    assert_eq!(err.code, codes::INVALID_VALUE);
    assert!(
        err.message.contains("not approved for viewing"),
        "message names the gate: {}",
        err.message
    );
    assert!(!destination.exists(), "nothing is copied on refusal");

    let missing = state
        .save_view_file(&root.join("gone.txt"), &destination)
        .await
        .unwrap_err();
    assert_eq!(missing.code, codes::NOT_FOUND);
    std::fs::remove_dir_all(&root).unwrap();
}

/// Saving an approved file over itself is refused with `invalid_value`,
/// whether the destination is the literal path, the canonical path or a
/// not-yet-existing name inside a symlinked parent directory that resolves
/// to the source's directory.
#[tokio::test]
async fn save_view_file_rejects_the_same_source_and_destination() {
    let (state, root) = test_state("save-same").await;
    let file = root.join("notes.md");
    std::fs::write(&file, "content").unwrap();
    state.approve_view_file(&file).expect("approved");

    let err = state.save_view_file(&file, &file).await.unwrap_err();
    assert_eq!(err.code, codes::INVALID_VALUE);
    assert!(err.message.contains("same file"), "{}", err.message);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "content");

    let canonical = file.canonicalize().unwrap();
    let err = state.save_view_file(&file, &canonical).await.unwrap_err();
    assert_eq!(err.code, codes::INVALID_VALUE);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "content");

    // A destination that does not exist yet but whose parent directory is
    // a symlink to the source's directory resolves to the same file.
    #[cfg(unix)]
    {
        let link = root.join("link");
        std::os::unix::fs::symlink(&root, &link).unwrap();
        let err = state
            .save_view_file(&file, &link.join("notes.md"))
            .await
            .unwrap_err();
        assert_eq!(err.code, codes::INVALID_VALUE);
        assert!(err.message.contains("same file"), "{}", err.message);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "content");
    }
    std::fs::remove_dir_all(&root).unwrap();
}

/// A hard link to the source at a different path resolves to the same
/// device and inode: saving over it is refused with `invalid_value` and
/// the source keeps its content (a plain copy would truncate the shared
/// inode to zero before reading it).
#[cfg(unix)]
#[tokio::test]
async fn save_view_file_rejects_a_hard_link_to_the_source() {
    let (state, root) = test_state("save-hardlink").await;
    let file = root.join("notes.md");
    std::fs::write(&file, "precious content").unwrap();
    let link = root.join("link.md");
    std::fs::hard_link(&file, &link).unwrap();
    state.approve_view_file(&file).expect("approved");

    let err = state.save_view_file(&file, &link).await.unwrap_err();
    assert_eq!(err.code, codes::INVALID_VALUE);
    assert!(err.message.contains("same file"), "{}", err.message);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "precious content");
    assert_eq!(std::fs::read_to_string(&link).unwrap(), "precious content");
    std::fs::remove_dir_all(&root).unwrap();
}

/// A destination that is an existing directory is refused instead of
/// copying into it (the destination is a file path, not a folder).
#[tokio::test]
async fn save_view_file_rejects_a_directory_destination() {
    let (state, root) = test_state("save-dir").await;
    let file = root.join("notes.md");
    std::fs::write(&file, "content").unwrap();
    state.approve_view_file(&file).expect("approved");
    let folder = root.join("folder");
    std::fs::create_dir_all(&folder).unwrap();

    let err = state.save_view_file(&file, &folder).await.unwrap_err();
    assert_eq!(err.code, codes::INVALID_VALUE);
    assert!(err.message.contains("directory"), "{}", err.message);
    std::fs::remove_dir_all(&root).unwrap();
}

/// The Save dialog's starting directory chain: the platform Downloads
/// directory wins, then `<home>/Downloads` when it exists, then the home
/// directory itself; nothing only when both are unknown.
#[test]
fn save_directory_prefers_downloads_then_home() {
    let downloads = Some(PathBuf::from("/platform/Downloads"));
    let home = Some(PathBuf::from("/home/user"));
    assert_eq!(
        save_directory_from(downloads.clone(), home.clone()),
        downloads
    );

    let root = std::env::temp_dir().join(format!("chibi-save-dir-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("Downloads")).unwrap();
    assert_eq!(
        save_directory_from(None, Some(root.clone())),
        Some(root.join("Downloads"))
    );

    std::fs::remove_dir_all(root.join("Downloads")).unwrap();
    assert_eq!(
        save_directory_from(None, Some(root.clone())),
        Some(root.clone()),
        "no Downloads folder falls back to home"
    );
    assert_eq!(save_directory_from(None, None), None);
    std::fs::remove_dir_all(&root).ok();
}
