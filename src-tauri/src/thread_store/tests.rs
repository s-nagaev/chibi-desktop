//! Tests for the thread store: snapshot round trips, wire shape, search
//! snippets, group management and atomic-write behaviour.

use super::io::temp_path;
use super::search::SNIPPET_MAX_CHARS;
use super::*;
use serde_json::json;
use serde_json::{Map, Value};
use std::io;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

fn temp_root(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "chibi-desktop-thread-store-{tag}-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn sample_thread(id: &str, title: &str, updated_at: u64) -> StoredThread {
    StoredThread {
        id: id.to_owned(),
        title: title.to_owned(),
        created_at: 1000,
        updated_at,
        messages: vec![
            StoredMessage {
                id: "m1".to_owned(),
                role: ROLE_USER.to_owned(),
                content: "hello".to_owned(),
                created_at: 1001,
                ..StoredMessage::default()
            },
            StoredMessage {
                id: "m2".to_owned(),
                role: ROLE_ASSISTANT.to_owned(),
                content: "hi there".to_owned(),
                created_at: 1002,
                model: Some("claude".to_owned()),
                provider: Some("anthropic".to_owned()),
                thoughts: Some("reasoning".to_owned()),
                usage: Some(StoredUsage {
                    input_tokens: 10,
                    output_tokens: 20,
                    context_window: Some(200_000),
                }),
                ..StoredMessage::default()
            },
        ],
        last_model: Some("claude".to_owned()),
        last_usage: Some(StoredUsage {
            input_tokens: 10,
            output_tokens: 20,
            context_window: Some(200_000),
        }),
        group: None,
        dock: None,
        extra: Map::new(),
    }
}

#[test]
fn save_then_load_round_trips_every_field() {
    let root = temp_root("roundtrip");
    let thread = sample_thread("0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071", "First chat", 42);
    let meta = save(&root, &thread).unwrap();
    assert_eq!(meta.message_count, 2);
    assert_eq!(meta.title, "First chat");
    let loaded = load(&root, &thread.id).unwrap();
    assert_eq!(loaded, thread, "every recorded field survives the store");
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn group_persists_through_the_store_and_clears_back_to_ungrouped() {
    let root = temp_root("group");
    let mut thread = sample_thread("0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6072", "Team chat", 10);
    thread.group = Some("Work".to_owned());
    let meta = save(&root, &thread).unwrap();
    assert_eq!(
        meta.group.as_deref(),
        Some("Work"),
        "meta projects the group"
    );
    let loaded = load(&root, &thread.id).unwrap();
    assert_eq!(loaded.group.as_deref(), Some("Work"));
    let metas = list(&root).unwrap();
    assert_eq!(
        metas[0].group.as_deref(),
        Some("Work"),
        "thread_list carries it"
    );

    // Clearing drops the key from the snapshot entirely: absence is the
    // ungrouped state, so older readers see no trace of the feature.
    thread.group = None;
    save(&root, &thread).unwrap();
    let body = std::fs::read_to_string(thread_path(&root, &thread.id)).unwrap();
    assert!(
        !body.contains("group"),
        "cleared group must not be serialized"
    );
    let metas = list(&root).unwrap();
    assert_eq!(metas[0].group, None);
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn load_reports_missing_and_invalid_ids_without_touching_the_fs() {
    let root = temp_root("missing");
    let missing = load(&root, "00000000-0000-4000-8000-000000000000").unwrap_err();
    assert!(matches!(missing, StoreError::NotFound(_)));
    for bad in [
        "",
        "../escape",
        "a/b",
        "..",
        ".hidden",
        "x".repeat(65).as_str(),
    ] {
        let err = load(&root, bad).unwrap_err();
        assert!(
            matches!(err, StoreError::InvalidId(_)),
            "{bad:?} must be refused as an id"
        );
    }
    assert!(!threads_dir(&root).exists(), "no directory was created");
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn list_orders_newest_first_with_id_tiebreak_and_skips_corrupt_files() {
    let root = temp_root("list");
    save(&root, &sample_thread("aaaa", "older", 10)).unwrap();
    save(&root, &sample_thread("bbbb", "newer", 20)).unwrap();
    save(&root, &sample_thread("cccc", "same-time-as-bbbb", 20)).unwrap();
    std::fs::write(threads_dir(&root).join("corrupt.json"), "{not json").unwrap();
    std::fs::write(threads_dir(&root).join("notes.txt"), "ignore me").unwrap();

    let metas = list(&root).unwrap();
    let ids: Vec<&str> = metas.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, ["bbbb", "cccc", "aaaa"], "newest first, id tiebreak");
    assert_eq!(metas[0].message_count, 2);
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn missing_root_lists_empty() {
    let root = temp_root("empty");
    std::fs::remove_dir_all(&root).unwrap();
    assert!(list(&root).unwrap().is_empty());
}

#[test]
fn delete_removes_the_snapshot_and_is_idempotent() {
    let root = temp_root("delete");
    let thread = sample_thread("deleteme", "gone soon", 5);
    save(&root, &thread).unwrap();
    assert!(delete(&root, "deleteme").unwrap(), "first delete removes");
    assert!(
        !delete(&root, "deleteme").unwrap(),
        "second delete is a no-op"
    );
    assert!(list(&root).unwrap().is_empty());
    std::fs::remove_dir_all(&root).unwrap();
}

/// Overwrite discipline: a save leaves no temp residue, and an overwrite
/// replaces the snapshot whole (rename, never in-place append). The
/// rename-based atomicity itself is proven by the concurrency tests below.
#[test]
fn save_is_atomic_and_leaves_no_temp_residue() {
    let root = temp_root("atomic");
    let mut thread = sample_thread("atomic-id", "draft", 1);
    save(&root, &thread).unwrap();
    thread.title = "renamed".to_owned();
    thread.messages.push(StoredMessage {
        id: "m3".to_owned(),
        role: ROLE_USER.to_owned(),
        content: "more".to_owned(),
        created_at: 3,
        ..StoredMessage::default()
    });
    save(&root, &thread).unwrap();

    assert_eq!(load(&root, "atomic-id").unwrap().title, "renamed");
    let leftovers: Vec<String> = std::fs::read_dir(threads_dir(&root))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "no temp files left: {leftovers:?}");
    std::fs::remove_dir_all(&root).unwrap();
}

/// Additive format: unknown fields of both the thread and its messages are
/// preserved across a load → save cycle, so a newer build's snapshot is
/// never silently truncated by this one.
#[test]
fn unknown_fields_survive_a_load_save_cycle() {
    let root = temp_root("additive");
    let id = "additive-id";
    std::fs::create_dir_all(threads_dir(&root)).unwrap();
    let raw = json!({
        "id": id,
        "title": "from the future",
        "createdAt": 1,
        "updatedAt": 2,
        "messages": [{
            "id": "m1",
            "role": "assistant",
            "content": "hi",
            "createdAt": 3,
            "costUsd": 0.0042,
            "toolCalls": [{"name": "bash"}],
            "error": {"code": "cancelled", "message": "interrupted by user"}
        }],
        "pinned": true,
        "messagesRevision": 7
    });
    std::fs::write(
        thread_path(&root, id),
        serde_json::to_string_pretty(&raw).unwrap(),
    )
    .unwrap();

    let thread = load(&root, id).unwrap();
    assert_eq!(thread.extra.get("pinned"), Some(&json!(true)));
    assert_eq!(
        thread.messages[0].extra.get("costUsd"),
        Some(&json!(0.0042))
    );
    assert_eq!(
        thread.messages[0].extra.get("error"),
        Some(&json!({"code": "cancelled", "message": "interrupted by user"}))
    );
    save(&root, &thread).unwrap();

    let reread: Value =
        serde_json::from_str(&std::fs::read_to_string(thread_path(&root, id)).unwrap()).unwrap();
    assert_eq!(reread["messagesRevision"], json!(7), "thread extras kept");
    assert_eq!(reread["messages"][0]["costUsd"], json!(0.0042));
    assert_eq!(reread["messages"][0]["toolCalls"][0]["name"], json!("bash"));
    assert_eq!(
        reread["messages"][0]["error"]["code"],
        json!("cancelled"),
        "message-level error object kept"
    );
    assert_eq!(
        reread["messages"][0]["error"]["message"],
        json!("interrupted by user")
    );
    std::fs::remove_dir_all(&root).unwrap();
}

/// The dock snapshot is opaque to the shell: whatever the frontend wrote is
/// read back and written out untouched, and it never doubles up in `extra`.
#[test]
fn dock_snapshot_round_trips_verbatim() {
    let root = temp_root("dock");
    let id = "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6073";
    std::fs::create_dir_all(threads_dir(&root)).unwrap();
    let dock = json!({
        "tools": [{
            "id": "call-1",
            "requestId": "req-1",
            "name": "read_file",
            "args": {"file_path": "/tmp/a.txt"},
            "state": "done",
            "ok": true,
            "resultPreview": "contents",
            "startedAt": 1000,
            "endedAt": 1200,
            "expiresAt": 301200,
            "deadReckoned": true
        }],
        "subs": [{
            "id": "sa-1",
            "tag": "sa-sa-1",
            "requestId": "req-1",
            "name": "researcher",
            "model": "glm-5.3-flash",
            "state": "done",
            "startedAt": 1000,
            "endedAt": 1500,
            "expiresAt": 301500,
            "calls": [{"id": "call-2", "requestId": "req-1", "name": "grep", "state": "done", "startedAt": 1100}]
        }]
    });
    let raw = json!({
        "id": id,
        "title": "docked",
        "createdAt": 1,
        "updatedAt": 2,
        "messages": [],
        "dock": dock
    });
    std::fs::write(
        thread_path(&root, id),
        serde_json::to_string_pretty(&raw).unwrap(),
    )
    .unwrap();

    let thread = load(&root, id).unwrap();
    assert_eq!(thread.dock, Some(dock.clone()));
    assert!(
        thread.extra.get("dock").is_none(),
        "a named field never doubles up in extra"
    );
    save(&root, &thread).unwrap();

    let reread: Value =
        serde_json::from_str(&std::fs::read_to_string(thread_path(&root, id)).unwrap()).unwrap();
    assert_eq!(
        reread["dock"], dock,
        "the dock value is written back verbatim"
    );
    assert_eq!(reread["dock"]["tools"][0]["id"], json!("call-1"));
    assert_eq!(reread["dock"]["subs"][0]["calls"][0]["name"], json!("grep"));
    std::fs::remove_dir_all(&root).unwrap();
}

/// Absence is the empty-dock state: an explicit `null` and a missing key both
/// load as `None`, and a save writes no key at all.
#[test]
fn null_dock_loads_as_none_and_is_not_written_back() {
    let root = temp_root("dock-null");
    std::fs::create_dir_all(threads_dir(&root)).unwrap();
    std::fs::write(
        thread_path(&root, "null-dock"),
        r#"{"id":"null-dock","title":"t","updatedAt":4,"messages":[],"dock":null}"#,
    )
    .unwrap();
    let thread = load(&root, "null-dock").unwrap();
    assert_eq!(thread.dock, None);
    save(&root, &thread).unwrap();

    let reread: Value =
        serde_json::from_str(&std::fs::read_to_string(thread_path(&root, "null-dock")).unwrap())
            .unwrap();
    assert!(
        reread.get("dock").is_none(),
        "an empty dock writes no key at all: {reread}"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

/// A value of the wrong shape is not a corrupt snapshot: the shell never reads
/// the dock, so any JSON value loads and round-trips unchanged.
#[test]
fn non_object_dock_still_loads() {
    let root = temp_root("dock-shape");
    std::fs::create_dir_all(threads_dir(&root)).unwrap();
    std::fs::write(
        thread_path(&root, "odd-dock"),
        r#"{"id":"odd-dock","title":"t","updatedAt":4,"messages":[],"dock":3}"#,
    )
    .unwrap();
    let thread = load(&root, "odd-dock").unwrap();
    assert_eq!(thread.dock, Some(json!(3)));
    save(&root, &thread).unwrap();

    std::fs::write(
        thread_path(&root, "array-dock"),
        r#"{"id":"array-dock","title":"t","updatedAt":4,"messages":[],"dock":[]}"#,
    )
    .unwrap();
    assert_eq!(load(&root, "array-dock").unwrap().dock, Some(json!([])));
    std::fs::remove_dir_all(&root).unwrap();
}

/// A snapshot written by an older build (no optional fields at all) still
/// loads: the additive contract runs in both directions.
#[test]
fn legacy_snapshot_without_optional_fields_loads() {
    let root = temp_root("legacy");
    std::fs::create_dir_all(threads_dir(&root)).unwrap();
    std::fs::write(
        thread_path(&root, "legacy-id"),
        r#"{"id":"legacy-id","title":"old","updatedAt":9,"messages":[{"id":"m","role":"user","content":"q"}]}"#,
    )
    .unwrap();
    let thread = load(&root, "legacy-id").unwrap();
    assert_eq!(thread.created_at, 0);
    assert_eq!(thread.last_model, None);
    assert_eq!(thread.dock, None, "a snapshot without a dock records none");
    assert_eq!(thread.messages[0].created_at, 0);
    std::fs::remove_dir_all(&root).unwrap();
}

/// A body that lost its id falls back to the file name (paths stay
/// authoritative for identity), and a truly unparseable body is reported
/// as corrupt rather than as an empty thread.
#[test]
fn id_falls_back_to_file_name_and_garbage_is_reported() {
    let root = temp_root("fallback");
    std::fs::create_dir_all(threads_dir(&root)).unwrap();
    std::fs::write(
        thread_path(&root, "named-id"),
        r#"{"title":"no id here","updatedAt":1,"messages":[]}"#,
    )
    .unwrap();
    assert_eq!(load(&root, "named-id").unwrap().id, "named-id");

    std::fs::write(thread_path(&root, "broken-id"), "[]").unwrap();
    let err = load(&root, "broken-id").unwrap_err();
    assert!(matches!(err, StoreError::Corrupt { .. }), "got {err:?}");
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn stored_wire_shape_is_camel_case() {
    let thread = sample_thread("shape-id", "shape", 3);
    let value = serde_json::to_value(&thread).unwrap();
    assert!(value.get("updatedAt").is_some());
    assert!(value.get("lastModel").is_some());
    assert_eq!(value["messages"][0]["createdAt"], json!(1001));
    assert_eq!(value["lastUsage"]["contextWindow"], json!(200_000));
    let meta = serde_json::to_value(thread.meta()).unwrap();
    assert_eq!(meta["messageCount"], json!(2));
}

/// The directed half of the atomicity proof: a save must publish the new
/// bytes by replacing the file, never by rewriting it in place. The inode
/// of the snapshot therefore changes on every save — a plain `fs::write`
/// of the target path would keep the old inode alive and fail here, and a
/// reader holding the previous inode would have observed a partial body.
#[cfg(unix)]
#[test]
fn save_publishes_by_replacing_the_snapshot_never_by_rewriting_it() {
    use std::os::unix::fs::MetadataExt;

    let root = temp_root("atomic-inode");
    let path = thread_path(&root, "inode-id");
    let first = sample_thread("inode-id", "first", 1);
    save(&root, &first).unwrap();
    let inode_before = std::fs::metadata(&path).unwrap().ino();

    let mut second = sample_thread("inode-id", "second", 2);
    second.messages[0].content = "replaced".repeat(1_000);
    save(&root, &second).unwrap();

    let inode_after = std::fs::metadata(&path).unwrap().ino();
    assert_ne!(
        inode_before, inode_after,
        "a save must rename a fresh file over the snapshot, not rewrite it in place"
    );
    let loaded = load(&root, "inode-id").unwrap();
    assert_eq!(loaded.title, "second");
    assert_eq!(loaded.messages[0].content, "replaced".repeat(1_000));
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn now_unix_is_plausible_and_new_ids_are_valid() {
    assert!(now_unix() > 1_600_000_000);
    let id = new_thread_id();
    assert!(is_valid_thread_id(&id), "{id} must be a usable file name");
}

/// Temp-name uniqueness (task-4 review finding): every writer gets its own
/// temp path, even inside one process and even for the same thread id, so
/// two concurrent saves can never write through the same file (which is
/// how a save could otherwise rename another writer's half-written temp
/// into place, or lose the rename race with an ENOENT).
#[test]
fn every_writer_gets_a_unique_temp_path() {
    let dir = Path::new("/tmp/threads");
    let mut seen = std::collections::HashSet::new();
    for _ in 0..10_000 {
        let tmp = temp_path(dir, "same-id.json");
        assert_eq!(tmp.parent(), Some(dir), "temp stays beside its target");
        let name = tmp.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.ends_with(".tmp"), "{name} must look like a temp file");
        assert!(
            name.starts_with(".same-id.json."),
            "{name} must be derived from the target name"
        );
        assert!(seen.insert(name), "temp names must never repeat");
    }
}

/// Atomicity, the property the rename discipline exists for: while several
/// writers repeatedly overwrite the SAME thread snapshot, a concurrent
/// reader must always observe a COMPLETE document — never a truncated or
/// interleaved one — and every observed document must be internally
/// consistent (its title and its message payload come from one writer).
/// With payloads this size a plain `fs::write` in place would regularly
/// expose a half-written body.
#[test]
fn concurrent_rewrites_never_expose_a_torn_snapshot() {
    let root = temp_root("atomic-concurrent");
    let id = "concurrent-id";
    let dir = threads_dir(&root);
    std::fs::create_dir_all(&dir).unwrap();
    let path = thread_path(&root, id);

    let payload = "payload".repeat(2_000);
    let writers: Vec<StoredThread> = (0..4)
        .map(|n| {
            let mut thread = sample_thread(id, &format!("writer-{n}"), n as u64);
            thread.messages[0].content = format!("{payload}|{n}");
            thread
        })
        .collect();

    // The reader asserts the invariant continuously until told to stop, and
    // counts what it saw so the test can prove it actually observed the
    // file instead of passing vacuously.
    let stop = Arc::new(AtomicBool::new(false));
    let reads = Arc::new(AtomicUsize::new(0));
    let reader = {
        let stop = Arc::clone(&stop);
        let reads = Arc::clone(&reads);
        let path = path.clone();
        std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                match std::fs::read_to_string(&path) {
                    Ok(text) => {
                        let value: Value = serde_json::from_str(&text).unwrap_or_else(|e| {
                            panic!(
                                "torn snapshot observed ({e}): {}",
                                &text[..text.len().min(200)]
                            )
                        });
                        let title = value["title"].as_str().unwrap_or_default();
                        let n = title
                            .strip_prefix("writer-")
                            .unwrap_or_else(|| panic!("unknown writer title {title:?}"));
                        assert_eq!(
                            value["messages"][0]["content"],
                            json!(format!("{payload}|{n}")),
                            "title and payload must come from the same writer"
                        );
                        reads.fetch_add(1, Ordering::Relaxed);
                    }
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                    Err(e) => panic!("read failed: {e}"),
                }
            }
        })
    };

    let mut handles = Vec::new();
    for thread in writers {
        let root = root.clone();
        handles.push(std::thread::spawn(move || {
            for _ in 0..25 {
                save(&root, &thread).expect("a concurrent save must never lose a rename race");
            }
        }));
    }

    // Wait for the reader to have observed at least one snapshot, so the
    // assertions above ran at least once, then stop it.
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while reads.load(Ordering::Relaxed) == 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    for handle in handles {
        handle.join().expect("writer thread panicked");
    }
    stop.store(true, Ordering::Relaxed);
    reader.join().expect("reader thread panicked");
    assert!(
        reads.load(Ordering::Relaxed) > 0,
        "the reader must have observed the snapshot at least once"
    );

    // The surviving snapshot is one writer's complete document, and no
    // writer left a temp file behind.
    let final_value: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let title = final_value["title"].as_str().unwrap();
    assert!(
        title.starts_with("writer-"),
        "final snapshot belongs to a writer, got {title:?}"
    );
    let leftovers: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "no temp files left: {leftovers:?}");
    std::fs::remove_dir_all(&root).unwrap();
}

/// Thread with one user message whose body is `content`, for the search
/// tests (the title is independent of the body).
fn thread_with_body(id: &str, title: &str, updated_at: u64, content: &str) -> StoredThread {
    let mut thread = sample_thread(id, title, updated_at);
    thread.messages = vec![StoredMessage {
        id: "m1".to_owned(),
        role: ROLE_USER.to_owned(),
        content: content.to_owned(),
        created_at: 1,
        ..StoredMessage::default()
    }];
    thread
}

#[test]
fn search_matches_a_message_body_and_reports_a_snippet() {
    let root = temp_root("search-content");
    save(
        &root,
        &thread_with_body(
            "search-1",
            "Unrelated title",
            10,
            "Please look at the redis cache invalidation path",
        ),
    )
    .unwrap();

    let hits = search(&root, "cache").unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].meta.id, "search-1");
    assert_eq!(hits[0].meta.title, "Unrelated title");
    assert_eq!(hits[0].match_count, 1, "one body match");
    let snippet = hits[0]
        .snippet
        .as_deref()
        .expect("a body hit has a snippet");
    assert!(
        snippet.contains("cache invalidation"),
        "snippet keeps the match in context: {snippet}"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn search_matches_a_title_without_a_snippet() {
    let root = temp_root("search-title");
    save(
        &root,
        &thread_with_body("search-2", "Bridge refactor plan", 5, "nothing to see"),
    )
    .unwrap();

    let hits = search(&root, "refactor").unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].meta.title, "Bridge refactor plan");
    assert_eq!(hits[0].match_count, 0, "a title-only hit has no body match");
    assert_eq!(hits[0].snippet, None, "and therefore no snippet");
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn search_is_case_insensitive_in_titles_and_bodies() {
    let root = temp_root("search-case");
    save(
        &root,
        &thread_with_body("search-3", "Cycling notes", 5, "Ride to the Vistula"),
    )
    .unwrap();

    assert_eq!(search(&root, "CYCLING").unwrap().len(), 1, "title folded");
    let body_hits = search(&root, "vistula").unwrap();
    assert_eq!(body_hits.len(), 1, "body folded");
    assert_eq!(body_hits[0].match_count, 1);
    assert_eq!(search(&root, "VISTULA").unwrap()[0].match_count, 1);
    assert!(
        search(&root, "kubernetes").unwrap().is_empty(),
        "a miss is a miss"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn search_counts_every_body_match_of_one_thread() {
    let root = temp_root("search-count");
    save(
        &root,
        &thread_with_body("search-4", "Counting", 5, "match one match two match"),
    )
    .unwrap();

    let hits = search(&root, "match").unwrap();
    assert_eq!(hits.len(), 1, "one thread, one hit");
    assert_eq!(hits[0].match_count, 3, "every occurrence counts");
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn search_skips_a_malformed_snapshot_without_aborting() {
    let root = temp_root("search-corrupt");
    save(
        &root,
        &thread_with_body("search-5", "Alpha target", 10, "unrelated body"),
    )
    .unwrap();
    std::fs::write(threads_dir(&root).join("broken.json"), "{not json").unwrap();
    std::fs::write(threads_dir(&root).join("notes.txt"), "alpha but not json").unwrap();

    let hits = search(&root, "alpha").unwrap();
    assert_eq!(hits.len(), 1, "the good thread still answers");
    assert_eq!(hits[0].meta.id, "search-5");
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn search_orders_hits_newest_first_and_reuses_the_list_tiebreak() {
    let root = temp_root("search-order");
    save(
        &root,
        &thread_with_body("older", "needle older", 10, "body"),
    )
    .unwrap();
    save(
        &root,
        &thread_with_body("newer", "needle newer", 20, "body"),
    )
    .unwrap();
    save(&root, &thread_with_body("same-a", "needle a", 20, "body")).unwrap();
    save(&root, &thread_with_body("same-b", "needle b", 20, "body")).unwrap();

    let hits = search(&root, "needle").unwrap();
    let ids: Vec<&str> = hits.iter().map(|h| h.meta.id.as_str()).collect();
    assert_eq!(
        ids,
        ["newer", "same-a", "same-b", "older"],
        "newest first, id ascending as the tiebreak"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn search_caps_the_number_of_hits() {
    let root = temp_root("search-cap");
    for n in 0..SEARCH_LIMIT + 5 {
        save(
            &root,
            &thread_with_body(
                &format!("cap-{n:03}"),
                &format!("needle {n}"),
                n as u64,
                "body",
            ),
        )
        .unwrap();
    }

    let hits = search(&root, "needle").unwrap();
    assert_eq!(hits.len(), SEARCH_LIMIT, "the hit list is bounded");
    // Newest first: the highest updatedAt of the seeded set leads.
    assert_eq!(hits[0].meta.title, format!("needle {}", SEARCH_LIMIT + 4));
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn search_with_an_empty_query_returns_nothing_and_touches_no_fs() {
    let root = temp_root("search-empty");
    assert!(search(&root, "").unwrap().is_empty());
    assert!(search(&root, "   \n\t ").unwrap().is_empty());
    assert!(
        !threads_dir(&root).exists(),
        "an empty query must not even read the threads directory"
    );

    save(
        &root,
        &thread_with_body("search-6", "anything", 1, "anything"),
    )
    .unwrap();
    assert!(
        search(&root, "").unwrap().is_empty(),
        "an empty query answers nothing even when matches exist"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn search_snippet_collapses_whitespace_and_caps_its_length() {
    let root = temp_root("search-snippet");
    save(
        &root,
        &thread_with_body(
            "search-7",
            "title",
            1,
            "first\n\n\tline   NEEDLE   second line\n\nend",
        ),
    )
    .unwrap();

    let hits = search(&root, "needle").unwrap();
    let snippet = hits[0].snippet.as_deref().unwrap();
    assert!(
        !snippet.contains('\n') && !snippet.contains('\t'),
        "whitespace is collapsed: {snippet:?}"
    );
    assert!(snippet.contains("line NEEDLE second line"), "{snippet:?}");

    let long = format!("{}NEEDLE{}", "a".repeat(400), "b".repeat(400));
    let root2 = temp_root("search-snippet-long");
    save(&root2, &thread_with_body("search-8", "title", 1, &long)).unwrap();
    let snippet = search(&root2, "needle").unwrap()[0]
        .snippet
        .clone()
        .unwrap();
    assert!(
        snippet.chars().count() <= SNIPPET_MAX_CHARS,
        "snippet is capped, got {} chars",
        snippet.chars().count()
    );
    assert!(
        snippet.starts_with('…') && snippet.ends_with('…'),
        "elided ends are marked: {snippet:?}"
    );
    assert!(snippet.contains("NEEDLE"), "{snippet:?}");
    std::fs::remove_dir_all(&root).unwrap();
    std::fs::remove_dir_all(&root2).unwrap();
}

/// A character whose lowercase expansion is several characters (U+0130 is
/// `i` + a combining dot) must not shift the snippet off a character
/// boundary: the origin map keeps the reported range on the original text.
#[test]
fn search_keeps_snippets_on_char_boundaries_across_lowercase_expansion() {
    let root = temp_root("search-unicode");
    save(
        &root,
        &thread_with_body("search-9", "title", 1, "İstanbul trip planning"),
    )
    .unwrap();

    let hits = search(&root, "stanbul").unwrap();
    assert_eq!(hits.len(), 1);
    let snippet = hits[0].snippet.as_deref().unwrap();
    assert!(
        snippet.contains("stanbul trip planning"),
        "snippet: {snippet}"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn stored_hit_wire_shape_is_camel_case() {
    let hit = ThreadHit {
        meta: sample_thread("shape-hit", "shape", 3).meta(),
        match_count: 2,
        snippet: Some("…match…".to_owned()),
    };
    let value = serde_json::to_value(&hit).unwrap();
    assert_eq!(value["matchCount"], json!(2));
    assert_eq!(value["snippet"], json!("…match…"));
    assert_eq!(value["id"], json!("shape-hit"));
    assert_eq!(value["updatedAt"], json!(3));
    assert_eq!(value["messageCount"], json!(2));
}

/// Thread carrying one group, for the group-store tests.
fn thread_in_group(id: &str, title: &str, group: Option<&str>) -> StoredThread {
    let mut thread = sample_thread(id, title, 10);
    thread.group = group.map(str::to_owned);
    thread
}

#[test]
fn groups_are_created_canonicalized_and_reload_clean() {
    let root = temp_root("groups-create");
    assert!(
        list_groups(&root).unwrap().is_empty(),
        "a missing groups file means no groups and needs no migration"
    );

    create_group(&root, "  Work  ").unwrap();
    create_group(&root, "Home").unwrap();
    let after_duplicate = create_group(&root, "work").unwrap();
    assert_eq!(
        after_duplicate,
        ["Home", "Work"],
        "trimmed, deduplicated case-insensitively, alphabetical"
    );

    // The list sits beside the thread snapshots, under the same root, and
    // a fresh read (the restart path) sees exactly the same value.
    assert_eq!(groups_path(&root).parent(), Some(root.as_path()));
    assert_eq!(list_groups(&root).unwrap(), after_duplicate);
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn create_group_refuses_a_blank_name() {
    let root = temp_root("groups-blank");
    let err = create_group(&root, "   ").unwrap_err();
    assert!(
        matches!(err, StoreError::InvalidGroupName(_)),
        "got {err:?}"
    );
    assert!(
        !groups_path(&root).exists(),
        "a refused create writes nothing at all"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn rename_group_refiles_its_threads_and_merges_into_an_existing_name() {
    let root = temp_root("groups-rename");
    save(&root, &thread_in_group("g1", "One", Some("Work"))).unwrap();
    save(&root, &thread_in_group("g2", "Two", Some("  work "))).unwrap();
    save(&root, &thread_in_group("g3", "Three", Some("Home"))).unwrap();
    save(&root, &thread_in_group("g4", "Four", None)).unwrap();
    create_group(&root, "Work").unwrap();
    create_group(&root, "Home").unwrap();

    // Renaming by a case variant renames every thread that used the name.
    let renamed = rename_group(&root, "WORK", "  Personal  ").unwrap();
    assert_eq!(renamed, ["Home", "Personal"]);
    assert_eq!(
        load(&root, "g1").unwrap().group.as_deref(),
        Some("Personal")
    );
    assert_eq!(
        load(&root, "g2").unwrap().group.as_deref(),
        Some("Personal"),
        "a thread whose group differed only by case joins the rename"
    );
    assert_eq!(load(&root, "g3").unwrap().group.as_deref(), Some("Home"));
    assert_eq!(load(&root, "g4").unwrap().group, None);
    assert_eq!(
        load(&root, "g1").unwrap().messages.len(),
        2,
        "only the group field changed, the chat data is untouched"
    );

    // Renaming into an existing name merges: one entry, one spelling.
    let merged = rename_group(&root, "Personal", "home").unwrap();
    assert_eq!(merged, ["Home"], "the existing spelling wins");
    assert_eq!(load(&root, "g1").unwrap().group.as_deref(), Some("Home"));
    assert_eq!(load(&root, "g2").unwrap().group.as_deref(), Some("Home"));
    assert_eq!(load(&root, "g3").unwrap().group.as_deref(), Some("Home"));
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn rename_group_refuses_a_blank_target() {
    let root = temp_root("groups-rename-blank");
    create_group(&root, "Work").unwrap();
    let err = rename_group(&root, "Work", "  ").unwrap_err();
    assert!(
        matches!(err, StoreError::InvalidGroupName(_)),
        "got {err:?}"
    );
    assert_eq!(list_groups(&root).unwrap(), ["Work"]);
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn delete_group_ungroups_its_threads_and_keeps_them() {
    let root = temp_root("groups-delete");
    save(&root, &thread_in_group("d1", "One", Some("Work"))).unwrap();
    save(&root, &thread_in_group("d2", "Two", Some("work"))).unwrap();
    save(&root, &thread_in_group("d3", "Three", Some("Home"))).unwrap();
    create_group(&root, "Work").unwrap();
    create_group(&root, "Home").unwrap();

    let remaining = delete_group(&root, "WORK").unwrap();
    assert_eq!(remaining, ["Home"]);

    let d1 = load(&root, "d1").unwrap();
    let d2 = load(&root, "d2").unwrap();
    assert_eq!(d1.group, None, "the group field is cleared");
    assert_eq!(d2.group, None, "a case variant is cleared too");
    assert_eq!(d1.messages.len(), 2, "the chat data stays");
    assert_eq!(d1.title, "One", "the snapshot is otherwise unchanged");
    assert_eq!(load(&root, "d3").unwrap().group.as_deref(), Some("Home"));
    assert_eq!(
        list(&root).unwrap().len(),
        3,
        "no thread file was deleted, every chat is still listed"
    );
    // Clearing drops the key from the snapshot entirely: absence is the
    // ungrouped state.
    let body = std::fs::read_to_string(thread_path(&root, "d1")).unwrap();
    assert!(!body.contains("group"), "cleared group is not serialized");
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn deleting_an_empty_group_removes_it_and_touches_no_thread() {
    let root = temp_root("groups-delete-empty");
    save(&root, &thread_in_group("e1", "One", Some("Home"))).unwrap();
    create_group(&root, "Empty").unwrap();
    create_group(&root, "Home").unwrap();

    assert_eq!(delete_group(&root, "empty").unwrap(), ["Home"]);
    assert_eq!(list_groups(&root).unwrap(), ["Home"]);
    assert_eq!(load(&root, "e1").unwrap().group.as_deref(), Some("Home"));
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn regroup_threads_skips_a_corrupt_snapshot_without_aborting() {
    let root = temp_root("groups-corrupt");
    save(&root, &thread_in_group("c1", "One", Some("Work"))).unwrap();
    std::fs::write(threads_dir(&root).join("broken.json"), "{not json").unwrap();
    create_group(&root, "Work").unwrap();

    let remaining = delete_group(&root, "Work").unwrap();
    assert!(remaining.is_empty());
    assert_eq!(load(&root, "c1").unwrap().group, None);
    assert!(
        threads_dir(&root).join("broken.json").exists(),
        "an unreadable snapshot is reported and left in place"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn groups_wire_shape_is_a_camel_case_document() {
    let file = GroupsFile {
        groups: vec!["Work".to_owned(), "Home".to_owned()],
    };
    let value = serde_json::to_value(&file).unwrap();
    assert_eq!(value["groups"], json!(["Work", "Home"]));
    let parsed: GroupsFile = serde_json::from_str(r#"{"groups":["A"]}"#).unwrap();
    assert_eq!(parsed.groups, ["A"]);
    let legacy: GroupsFile = serde_json::from_str("{}").unwrap();
    assert!(legacy.groups.is_empty(), "a bare document reads as empty");
}
