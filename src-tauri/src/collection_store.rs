//! Desktop collection store: one JSON snapshot per collection under the
//! desktop data root, written with the same discipline as the thread store
//! (unique temp file + rename, additive format, corrupt files skipped).
//!
//! A collection is a desktop-client-only canvas of forwarded messages. It is
//! not a chibi backend entity and never crosses the wire: nothing in this
//! module talks to the bridge. Snapshots live under their own
//! `<root>/collections/<collection-id>.json` directory, so the `thread_list`
//! scan over `threads/` can never surface a collection as a chat.
//!
//! Format contract (identical to `thread_store.rs`):
//!
//! * one file per collection, keyed by the stable collection id;
//! * **additive**: every field beyond the identity exists with `#[serde(default)]`
//!   and unknown fields are captured by `extra` and written back verbatim;
//! * **atomic**: writes go through [`crate::thread_store::write_atomic`];
//! * read failures degrade, they never abort the app.
//!
//! Timestamps are milliseconds since the epoch (`Date.now()`): the frontend
//! writes them and the sidebar's age grouping already assumes that unit, so a
//! collection sorts exactly like a thread snapshot.

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::thread_store::{StoreError, StoredMessage, is_valid_thread_id, write_atomic};

/// Directory (relative to the desktop data root) holding collection snapshots.
pub const COLLECTIONS_DIR: &str = "collections";

/// Provenance of a forwarded message: it came from a user message.
pub const PROVENANCE_USER: &str = "user";
/// Provenance of a forwarded message: it came from an agent answer.
pub const PROVENANCE_AGENT: &str = "agent";

/// One forwarded message inside a collection: the content snapshot (the same
/// shape as a stored thread message, so rendering reuses `MessageBubble`) plus
/// the provenance captured at forward time (nothing existing carries this).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollectionEntry {
    /// Stable entry id inside the collection.
    pub id: String,
    /// When the message was forwarded into the collection (epoch ms).
    pub forwarded_at: u64,
    /// Origin thread id the message was forwarded from.
    pub source_thread_id: String,
    /// Origin thread title at forward time, kept for display.
    pub source_thread_title: String,
    /// [`PROVENANCE_USER`] or [`PROVENANCE_AGENT`]; free-form by design.
    pub provenance: String,
    /// The content snapshot. Unknown message fields round-trip through its own
    /// `extra` map, exactly like a stored thread message.
    pub message: StoredMessage,
}

/// One persisted collection: the sidebar row plus its forwarded entries.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StoredCollection {
    /// Stable collection id (also the file name).
    pub id: String,
    /// User-visible title; a rename rewrites it in place.
    pub title: String,
    /// Creation timestamp (epoch ms).
    pub created_at: u64,
    /// Last-activity timestamp (epoch ms) driving the newest-first order.
    pub updated_at: u64,
    /// Forwarded entries, in forward order.
    pub messages: Vec<CollectionEntry>,
    /// Optional folder-group name the sidebar files this collection under,
    /// sharing the thread folder-group namespace. Absent means ungrouped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    /// Unknown fields of a newer format revision, written back verbatim.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Sidebar projection of one collection: everything `collection_list` needs
/// without shipping every forwarded body to the frontend.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionMeta {
    pub id: String,
    pub title: String,
    pub created_at: u64,
    pub updated_at: u64,
    pub entry_count: usize,
    /// Optional folder-group name, projected from [`StoredCollection::group`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

impl StoredCollection {
    /// Sidebar projection of this collection.
    pub fn meta(&self) -> CollectionMeta {
        CollectionMeta {
            id: self.id.clone(),
            title: self.title.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
            entry_count: self.messages.len(),
            group: self.group.clone(),
        }
    }
}

/// Directory holding the collection snapshots under an explicit data root.
pub fn collections_dir(root: &Path) -> PathBuf {
    root.join(COLLECTIONS_DIR)
}

/// Snapshot path of one collection under an explicit data root. Callers must
/// have validated the id with [`is_valid_collection_id`].
pub fn collection_path(root: &Path, collection_id: &str) -> PathBuf {
    collections_dir(root).join(format!("{collection_id}.json"))
}

/// A collection id that is safe to use as a file name. The rules are the same
/// as a thread id (ASCII alnum plus `-`/`_`, no leading dot, bounded length).
pub fn is_valid_collection_id(collection_id: &str) -> bool {
    is_valid_thread_id(collection_id)
}

/// List every collection under `root`, newest first (`updatedAt` descending,
/// id ascending as the deterministic tiebreak). Unreadable and corrupt files
/// are skipped with a diagnostics trace: one bad snapshot must never hide the
/// rest of the collections.
pub fn list(root: &Path) -> Result<Vec<CollectionMeta>, StoreError> {
    let dir = collections_dir(root);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(StoreError::Io(e)),
    };
    let mut metas = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                chibi_client::diag::append_client_event(format!("collection_list: {e}"));
                continue;
            }
        };
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        match read_collection(&path) {
            Ok(collection) => metas.push(collection.meta()),
            Err(e) => chibi_client::diag::append_client_event(format!(
                "collection_list: skipping {}: {e}",
                path.display()
            )),
        }
    }
    metas.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(metas)
}

/// Load one collection snapshot by id.
pub fn load(root: &Path, collection_id: &str) -> Result<StoredCollection, StoreError> {
    let id = validate_id(collection_id)?;
    let path = collection_path(root, id);
    match read_collection(&path) {
        Ok(collection) => Ok(collection),
        Err(StoreError::Io(e)) if e.kind() == io::ErrorKind::NotFound => {
            Err(StoreError::NotFound(id.to_owned()))
        }
        Err(e) => Err(e),
    }
}

/// Save one collection snapshot atomically and return its sidebar projection.
/// Creates the collections directory on demand; overwrites the previous
/// snapshot of the same id (a rename therefore rewrites the same file).
pub fn save(root: &Path, collection: &StoredCollection) -> Result<CollectionMeta, StoreError> {
    let id = validate_id(&collection.id)?;
    let dir = collections_dir(root);
    std::fs::create_dir_all(&dir)?;
    let body = serde_json::to_string_pretty(collection).map_err(|e| StoreError::Corrupt {
        path: collection_path(root, id).display().to_string(),
        reason: e.to_string(),
    })?;
    write_atomic(&dir, &format!("{id}.json"), body.as_bytes())?;
    Ok(collection.meta())
}

/// Delete one collection snapshot. Returns whether a file was actually
/// removed; a missing snapshot is not an error.
pub fn delete(root: &Path, collection_id: &str) -> Result<bool, StoreError> {
    let id = validate_id(collection_id)?;
    match std::fs::remove_file(collection_path(root, id)) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(StoreError::Io(e)),
    }
}

fn validate_id(collection_id: &str) -> Result<&str, StoreError> {
    let id = collection_id.trim();
    if !is_valid_collection_id(id) {
        return Err(StoreError::InvalidId(collection_id.to_owned()));
    }
    Ok(id)
}

fn read_collection(path: &Path) -> Result<StoredCollection, StoreError> {
    let text = std::fs::read_to_string(path)?;
    let mut collection: StoredCollection =
        serde_json::from_str(&text).map_err(|e| StoreError::Corrupt {
            path: path.display().to_string(),
            reason: e.to_string(),
        })?;
    // The file name is authoritative for the id, like the thread store.
    if collection.id.is_empty()
        && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
    {
        collection.id = stem.to_owned();
    }
    Ok(collection)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "chibi-desktop-collection-store-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn entry(id: &str, provenance: &str, content: &str) -> CollectionEntry {
        CollectionEntry {
            id: id.to_owned(),
            forwarded_at: 1_700_000_000_000,
            source_thread_id: "src-thread".to_owned(),
            source_thread_title: "Source chat".to_owned(),
            provenance: provenance.to_owned(),
            message: StoredMessage {
                id: format!("msg-{id}"),
                role: if provenance == PROVENANCE_USER {
                    "user".to_owned()
                } else {
                    "assistant".to_owned()
                },
                content: content.to_owned(),
                created_at: 1_600_000_000_000,
                ..StoredMessage::default()
            },
        }
    }

    fn sample(id: &str, title: &str, updated_at: u64) -> StoredCollection {
        StoredCollection {
            id: id.to_owned(),
            title: title.to_owned(),
            created_at: 1_000,
            updated_at,
            messages: vec![
                entry("e1", PROVENANCE_USER, "hello"),
                entry("e2", PROVENANCE_AGENT, "hi"),
            ],
            group: None,
            extra: Map::new(),
        }
    }

    #[test]
    fn save_then_load_round_trips_every_field() {
        let root = temp_root("roundtrip");
        let mut collection = sample("c-1", "Reads", 42);
        collection.group = Some("Work".to_owned());
        let meta = save(&root, &collection).unwrap();
        assert_eq!(meta.entry_count, 2);
        assert_eq!(meta.group.as_deref(), Some("Work"));
        let loaded = load(&root, "c-1").unwrap();
        assert_eq!(
            loaded, collection,
            "every recorded field survives the store"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn collections_live_beside_threads_never_under_the_threads_dir() {
        let root = temp_root("layout");
        save(&root, &sample("c-layout", "Layout", 1)).unwrap();
        assert!(
            collections_dir(&root).ends_with(COLLECTIONS_DIR),
            "snapshots sit under a dedicated collections directory"
        );
        assert!(
            !crate::thread_store::threads_dir(&root).exists(),
            "a collection save must never create the threads directory"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn list_orders_newest_first_with_id_tiebreak_and_skips_corrupt_files() {
        let root = temp_root("list");
        save(&root, &sample("aaaa", "older", 10)).unwrap();
        save(&root, &sample("bbbb", "newer", 20)).unwrap();
        save(&root, &sample("cccc", "same-time", 20)).unwrap();
        std::fs::write(collections_dir(&root).join("corrupt.json"), "{not json").unwrap();
        std::fs::write(collections_dir(&root).join("notes.txt"), "ignore me").unwrap();

        let metas = list(&root).unwrap();
        let ids: Vec<&str> = metas.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["bbbb", "cccc", "aaaa"], "newest first, id tiebreak");
        assert_eq!(metas[0].entry_count, 2);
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
        save(&root, &sample("deleteme", "gone soon", 5)).unwrap();
        assert!(delete(&root, "deleteme").unwrap(), "first delete removes");
        assert!(
            !delete(&root, "deleteme").unwrap(),
            "second delete is a no-op"
        );
        assert!(list(&root).unwrap().is_empty());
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
        assert!(!collections_dir(&root).exists(), "no directory was created");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn unknown_fields_survive_a_load_save_cycle() {
        let root = temp_root("additive");
        let id = "additive-id";
        std::fs::create_dir_all(collections_dir(&root)).unwrap();
        let raw = serde_json::json!({
            "id": id,
            "title": "from the future",
            "createdAt": 1,
            "updatedAt": 2,
            "pinned": true,
            "messages": [{
                "id": "e1",
                "forwardedAt": 3,
                "sourceThreadId": "s",
                "sourceThreadTitle": "t",
                "provenance": "user",
                "message": {
                    "id": "m1",
                    "role": "user",
                    "content": "hi",
                    "createdAt": 4,
                    "costUsd": 0.0042
                }
            }]
        });
        std::fs::write(
            collection_path(&root, id),
            serde_json::to_string_pretty(&raw).unwrap(),
        )
        .unwrap();

        let collection = load(&root, id).unwrap();
        assert_eq!(
            collection.extra.get("pinned"),
            Some(&serde_json::json!(true))
        );
        assert_eq!(
            collection.messages[0].message.extra.get("costUsd"),
            Some(&serde_json::json!(0.0042))
        );
        save(&root, &collection).unwrap();

        let reread: Value =
            serde_json::from_str(&std::fs::read_to_string(collection_path(&root, id)).unwrap())
                .unwrap();
        assert_eq!(
            reread["pinned"],
            serde_json::json!(true),
            "collection extras kept"
        );
        assert_eq!(
            reread["messages"][0]["message"]["costUsd"],
            serde_json::json!(0.0042)
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn stored_wire_shape_is_camel_case() {
        let value = serde_json::to_value(sample("shape-id", "shape", 3)).unwrap();
        assert!(value.get("updatedAt").is_some());
        assert_eq!(
            value["messages"][0]["forwardedAt"],
            serde_json::json!(1_700_000_000_000u64)
        );
        assert_eq!(
            value["messages"][0]["sourceThreadTitle"],
            serde_json::json!("Source chat")
        );
        let meta = serde_json::to_value(sample("shape-id", "shape", 3).meta()).unwrap();
        assert_eq!(meta["entryCount"], serde_json::json!(2));
    }

    #[test]
    fn a_cleared_group_is_not_serialized() {
        let root = temp_root("clear-group");
        let mut collection = sample("c-clear", "Clearing", 5);
        collection.group = Some("Work".to_owned());
        save(&root, &collection).unwrap();
        collection.group = None;
        save(&root, &collection).unwrap();
        let body = std::fs::read_to_string(collection_path(&root, "c-clear")).unwrap();
        assert!(
            !body.contains("group"),
            "cleared group must not be serialized"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }
}
