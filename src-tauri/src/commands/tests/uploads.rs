//! Upload staging tests: the thread-scoped uploads dir, chunked copy progress,
//! describe copies and discard cleanup.

use super::super::uploads::{
    IDE_STORAGE_ID, discard_upload_file, stage_upload_file, stage_upload_file_with, uploads_dir,
    write_describe_copy_file,
};
use super::*;
use crate::bridge::wire_thread_id;

// -----------------------------------------------------------------------
// Upload staging (stage_upload / save_describe_copy / discard_upload)
// -----------------------------------------------------------------------

/// `stage_upload` copies a picked file into the thread-scoped uploads
/// directory (lazy `mkdir -p`), keeps a safe unique name and answers the
/// staged path plus the byte size the kind caps and the request metadata
/// need.
#[tokio::test]
async fn stage_upload_copies_into_the_thread_uploads_dir() {
    let root = std::env::temp_dir().join(format!("chibi-stage-{}", uuid::Uuid::new_v4()));
    let source = root.join("picks").join("screenshot.png");
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(&source, vec![0u8; 1024]).unwrap();

    let staged = stage_upload_file(&root, "11111111-2222-4333-8444-555555555555", &source)
        .await
        .expect("staged");
    assert_eq!(staged.size, 1024);
    let expected_dir = uploads_dir(&root, "11111111-2222-4333-8444-555555555555");
    let path = Path::new(&staged.path);
    assert_eq!(path.parent().unwrap(), expected_dir);
    assert_eq!(path.extension().and_then(|e| e.to_str()), Some("png"));
    assert_eq!(std::fs::read(path).unwrap().len(), 1024);

    // A second pick of the same filename never collides: unique names.
    let second = stage_upload_file(&root, "11111111-2222-4333-8444-555555555555", &source)
        .await
        .expect("staged again");
    assert_ne!(second.path, staged.path);

    std::fs::remove_dir_all(&root).unwrap();
}

/// The staging copy reports determinate progress: the callback fires with
/// the running `(copied, total)` pair, the reported total equals the
/// source size, the final report reaches 100% of the bytes, and the
/// reports never regress.
#[tokio::test]
async fn stage_upload_reports_determinate_copy_progress() {
    use std::sync::Mutex;
    let root = std::env::temp_dir().join(format!("chibi-progress-{}", uuid::Uuid::new_v4()));
    let source = root.join("picks").join("movie.mov");
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    let payload = vec![7u8; 3 * 256 * 1024 + 1000];
    std::fs::write(&source, &payload).unwrap();

    let reports: Arc<Mutex<Vec<(u64, u64)>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&reports);
    let staged = stage_upload_file_with(&root, "t-progress", &source, move |copied, total| {
        sink.lock().unwrap().push((copied, total));
    })
    .await
    .expect("staged");
    assert_eq!(staged.size as usize, payload.len());

    let reports = reports.lock().unwrap();
    assert!(
        !reports.is_empty(),
        "a multi-chunk copy reports progress at least once"
    );
    assert_eq!(
        reports.last().copied(),
        Some(&(payload.len() as u64, payload.len() as u64)).copied(),
        "the final report is the full copy"
    );
    let mut previous = 0u64;
    for (copied, total) in reports.iter() {
        assert_eq!(*total as usize, payload.len(), "total is the source size");
        assert!(*copied >= previous, "progress never regresses");
        assert!(*copied <= *total, "progress never overshoots");
        previous = *copied;
    }
    std::fs::remove_dir_all(&root).unwrap();
}

/// The staged directory mirrors the backend's layout:
/// `uploads/<IDE_STORAGE_ID>/<wire thread id>/`, the exact prefix
/// `validate_upload` asserts (storage id = the string form of
/// `IDE_STORAGE_ID`, thread id = the wire hash the request frame carries).
#[test]
fn uploads_dir_mirrors_the_backend_layout() {
    let root = Path::new("/data");
    let dir = uploads_dir(root, "11111111-2222-4333-8444-555555555555");
    assert_eq!(
        dir,
        Path::new("/data/uploads/-10000000000000000")
            .join(wire_thread_id("11111111-2222-4333-8444-555555555555").to_string())
    );
    assert_eq!(IDE_STORAGE_ID, "-10000000000000000");
}

/// An empty thread id fails staging with the typed thread-id error before
/// any filesystem work.
#[tokio::test]
async fn stage_upload_rejects_an_empty_thread_id() {
    let root = std::env::temp_dir().join(format!("chibi-stage-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let err = stage_upload_file(&root, "  ", &root.join("x.png"))
        .await
        .unwrap_err();
    assert_eq!(err.code, codes::INVALID_THREAD_ID);
    std::fs::remove_dir_all(&root).unwrap();
}

/// `save_describe_copy` decodes the base64 payload and writes it as a
/// `.jpeg` entry into the same uploads directory (the vision-eligible
/// format the composer renders to).
#[tokio::test]
async fn save_describe_copy_writes_the_decoded_jpeg() {
    use base64::Engine as _;
    let root = std::env::temp_dir().join(format!("chibi-dcopy-{}", uuid::Uuid::new_v4()));
    let payload = base64::engine::general_purpose::STANDARD.encode(b"jpeg-bytes");
    let staged = write_describe_copy_file(
        &root,
        "11111111-2222-4333-8444-555555555555",
        &payload,
        "photo.png",
    )
    .await
    .expect("written");
    assert_eq!(staged.size, 10);
    let path = Path::new(&staged.path);
    assert!(path.starts_with(uploads_dir(&root, "11111111-2222-4333-8444-555555555555")));
    assert_eq!(path.extension().and_then(|e| e.to_str()), Some("jpeg"));
    assert_eq!(std::fs::read(path).unwrap(), b"jpeg-bytes");
    std::fs::remove_dir_all(&root).unwrap();
}

/// A non-base64 payload fails with the typed `invalid_value` error, and an
/// empty decoded payload is rejected too (a zero-byte describe copy would
/// only trip the backend's vision check).
#[tokio::test]
async fn save_describe_copy_rejects_bad_payloads() {
    let root = std::env::temp_dir().join(format!("chibi-dcopy-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let err = write_describe_copy_file(&root, "t1", "!!!not base64!!!", "photo.png")
        .await
        .unwrap_err();
    assert_eq!(err.code, codes::INVALID_VALUE);
    let empty = write_describe_copy_file(&root, "t1", "", "photo.png")
        .await
        .unwrap_err();
    assert_eq!(empty.code, codes::INVALID_VALUE);
    std::fs::remove_dir_all(&root).unwrap();
}

/// `discard_upload` deletes a staged file inside the uploads storage and
/// treats an already-gone file as success (concurrent discards are
/// cleanup, not errors).
#[tokio::test]
async fn discard_upload_removes_a_staged_file_and_tolerates_a_repeat() {
    let root = std::env::temp_dir().join(format!("chibi-discard-{}", uuid::Uuid::new_v4()));
    let source = root.join("picks").join("clip.mov");
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(&source, b"mov").unwrap();
    let staged = stage_upload_file(&root, "thread-1", &source)
        .await
        .expect("staged");

    discard_upload_file(&root, Path::new(&staged.path)).expect("discarded");
    assert!(!Path::new(&staged.path).exists());
    // A second discard is a no-op, not an error.
    discard_upload_file(&root, Path::new(&staged.path)).expect("idempotent");
    std::fs::remove_dir_all(&root).unwrap();
}

/// A discard outside the uploads storage (media, or outside the root
/// entirely) fails with the typed `invalid_value` error: the composer
/// never deletes files it did not stage itself.
#[test]
fn discard_upload_rejects_paths_outside_the_uploads_storage() {
    let root = std::env::temp_dir().join(format!("chibi-discard-{}", uuid::Uuid::new_v4()));
    let media = root.join("media").join("1").join("42");
    std::fs::create_dir_all(&media).unwrap();
    let media_file = media.join("agent.png");
    std::fs::write(&media_file, b"png").unwrap();
    let outside = std::env::temp_dir().join(format!("chibi-discard-out-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&outside).unwrap();
    let outside_file = outside.join("secret.txt");
    std::fs::write(&outside_file, b"secret").unwrap();

    assert_eq!(
        discard_upload_file(&root, &media_file).unwrap_err().code,
        codes::INVALID_VALUE
    );
    assert!(media_file.exists(), "the media file must survive");
    assert_eq!(
        discard_upload_file(&root, &outside_file).unwrap_err().code,
        codes::INVALID_VALUE
    );
    assert!(outside_file.exists(), "the outside file must survive");

    std::fs::remove_dir_all(&root).unwrap();
    std::fs::remove_dir_all(&outside).unwrap();
}
