//! Thread, group and collection commands: the local thread store surface and
//! the backend-visible fork/rename hidden commands.

use std::path::Path;

use chibi_client::backend_settings::{self, FileMeta, SettingsDoc, registry_get};
use tauri::State;

use crate::collection_store::{CollectionMeta, StoredCollection};
use crate::thread_store::{StoredThread, ThreadHit, ThreadMeta};

use super::wire::{FileMetaWire, ForkThreadAck, KeyValueWire, SendRequestAck, SettingsSnapshot};
use super::{AppState, CmdError, codes};

/// Build the backend's hidden fork command line:
/// `/new_thread_with_current_context <source_wire_id> [name]`. The source
/// thread id travels on the wire as its masked-hash id (`wire_thread_id`), the
/// same conversion every request frame uses; the destination's id comes from
/// the request frame's own `thread_id` field. An empty source id is rejected
/// here: a fork without a source would only produce a backend-side
/// `invalid_argument` round trip.
pub(crate) fn fork_prompt(source_thread_id: &str, name: Option<&str>) -> Result<String, String> {
    let source = source_thread_id.trim();
    if source.is_empty() {
        return Err("source thread id must not be empty".to_owned());
    }
    let mut prompt = format!(
        "/new_thread_with_current_context {}",
        crate::bridge::wire_thread_id(source)
    );
    if let Some(name) = name.map(str::trim).filter(|n| !n.is_empty()) {
        prompt.push(' ');
        prompt.push_str(name);
    }
    Ok(prompt)
}

/// Build the backend's hidden rename command line: `/rename_thread <name>`.
/// An empty name or one containing a newline is rejected here: the backend
/// refuses both with an `invalid_argument` round trip.
pub(crate) fn rename_prompt(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("thread name must not be empty".to_owned());
    }
    if name.contains('\n') {
        return Err("thread name must be a single line".to_owned());
    }
    Ok(format!("/rename_thread {name}"))
}

/// Project a parsed document onto the wire snapshot.
pub(crate) fn build_snapshot(
    path: &Path,
    existed: bool,
    meta: FileMeta,
    doc: &SettingsDoc,
    applied_defaults: Vec<String>,
) -> SettingsSnapshot {
    let file_keys = doc.file_keys();
    let mut values = Vec::new();
    let mut unknown_keys = Vec::new();
    for key in file_keys.iter().copied() {
        let known = registry_get(key).is_some();
        if !known {
            unknown_keys.push(key.to_owned());
        }
        values.push((
            key.to_owned(),
            KeyValueWire::from_state(doc.get(key), known),
        ));
    }
    let missing_keys = backend_settings::REGISTRY
        .iter()
        .filter(|def| !file_keys.contains(&def.key))
        .map(|def| def.key.to_owned())
        .collect();
    SettingsSnapshot {
        path: path.display().to_string(),
        existed,
        meta: Some(FileMetaWire::from(meta)),
        values,
        unknown_keys,
        missing_keys,
        applied_defaults,
    }
}

/// Fork a thread's context into a new thread: the backend's
/// `/new_thread_with_current_context` hidden command. `invoke("fork_thread",
/// { sourceThreadId, newThreadId, name? })` sends the command as an ordinary
/// request on the destination thread's identity (the backend clones the
/// source's history into the bucket that id hashes to). The answer is
/// `{ requestId, threadId }`; the outcome arrives as `backend://result` /
/// `backend://error` correlated to the request id, on the destination
/// thread's identity.
#[tauri::command(rename_all = "camelCase")]
pub async fn fork_thread(
    state: State<'_, AppState>,
    source_thread_id: String,
    new_thread_id: String,
    name: Option<String>,
) -> Result<ForkThreadAck, CmdError> {
    if new_thread_id.trim().is_empty() {
        return Err(CmdError::new(
            codes::INVALID_VALUE,
            "new thread id must not be empty",
        ));
    }
    state
        .fork_thread(&source_thread_id, &new_thread_id, name.as_deref())
        .await
}

/// Persist a user thread rename to the backend (the hidden `/rename_thread`
/// command). `invoke("rename_thread", { threadId, name })` sends the command
/// as an ordinary request on the renamed thread's own identity; the answer is
/// `{ requestId }` and the outcome arrives as `backend://result` /
/// `backend://error` correlated to it. The terminal frame only echoes the
/// name: the local rename already landed, so the frontend fire-and-forgets.
#[tauri::command(rename_all = "camelCase")]
pub async fn rename_thread(
    state: State<'_, AppState>,
    thread_id: String,
    name: String,
) -> Result<SendRequestAck, CmdError> {
    if thread_id.trim().is_empty() {
        return Err(CmdError::new(
            codes::INVALID_VALUE,
            "thread id must not be empty",
        ));
    }
    state.rename_thread(&thread_id, &name).await
}

/// Sidebar list of thread snapshots, newest first.
#[tauri::command]
pub fn thread_list(state: State<'_, AppState>) -> Result<Vec<ThreadMeta>, CmdError> {
    state.thread_list()
}

/// Full snapshot of one thread (messages included).
#[tauri::command(rename_all = "camelCase")]
pub fn thread_load(
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<StoredThread, CmdError> {
    state.thread_load(&thread_id)
}

/// Persist one thread snapshot atomically (temp file + rename) and return its
/// sidebar projection.
#[tauri::command]
pub fn thread_save(
    state: State<'_, AppState>,
    thread: StoredThread,
) -> Result<ThreadMeta, CmdError> {
    state.thread_save(&thread)
}

/// Delete one thread snapshot; `false` when it was already gone.
#[tauri::command(rename_all = "camelCase")]
pub fn thread_delete(state: State<'_, AppState>, thread_id: String) -> Result<bool, CmdError> {
    state.thread_delete(&thread_id)
}

/// Case-insensitive search over the stored thread titles and message bodies
/// (roadmap item 2): `invoke("thread_search", { query })` answers a
/// newest-first list of hits with a match count and a plain-text snippet. It
/// never touches the backend connection, so it works while disconnected.
#[tauri::command(rename_all = "camelCase")]
pub fn thread_search(
    state: State<'_, AppState>,
    query: String,
) -> Result<Vec<ThreadHit>, CmdError> {
    state.thread_search(&query)
}

/// Persisted folder group names (roadmap item 9 follow-up), in canonical
/// case-insensitive alphabetical order. `invoke("group_list")` answers the
/// explicit groups, including the ones that currently hold no thread.
#[tauri::command]
pub fn group_list(state: State<'_, AppState>) -> Result<Vec<String>, CmdError> {
    state.group_list()
}

/// Create one persisted group: `invoke("group_create", { name })` answers the
/// new canonical list. A blank name fails with `invalid_value`; an existing
/// name (case-insensitive) is not duplicated.
#[tauri::command]
pub fn group_create(state: State<'_, AppState>, name: String) -> Result<Vec<String>, CmdError> {
    state.group_create(&name)
}

/// Rename one persisted group and re-file its threads:
/// `invoke("group_rename", { from, to })` answers the new canonical list.
/// Blank names fail with `invalid_value`; a target that already exists
/// (case-insensitive) merges the two groups.
#[tauri::command]
pub fn group_rename(
    state: State<'_, AppState>,
    from: String,
    to: String,
) -> Result<Vec<String>, CmdError> {
    state.group_rename(&from, &to)
}

/// Delete one persisted group and ungroup its threads:
/// `invoke("group_delete", { name })` answers the new canonical list. No chat
/// is deleted, the threads of the group stay and become ungrouped.
#[tauri::command]
pub fn group_delete(state: State<'_, AppState>, name: String) -> Result<Vec<String>, CmdError> {
    state.group_delete(&name)
}

/// Sidebar list of collection snapshots, newest first. `invoke("collection_list")`
/// answers the desktop-client-only collection rows; nothing reaches the backend.
#[tauri::command]
pub fn collection_list(state: State<'_, AppState>) -> Result<Vec<CollectionMeta>, CmdError> {
    state.collection_list()
}

/// Full snapshot of one collection (`invoke("collection_load", { collectionId })`).
#[tauri::command(rename_all = "camelCase")]
pub fn collection_load(
    state: State<'_, AppState>,
    collection_id: String,
) -> Result<StoredCollection, CmdError> {
    state.collection_load(&collection_id)
}

/// Persist one collection snapshot atomically (temp file + rename) and return
/// its sidebar projection.
#[tauri::command]
pub fn collection_save(
    state: State<'_, AppState>,
    collection: StoredCollection,
) -> Result<CollectionMeta, CmdError> {
    state.collection_save(&collection)
}

/// Delete one collection snapshot; `false` when it was already gone.
#[tauri::command(rename_all = "camelCase")]
pub fn collection_delete(
    state: State<'_, AppState>,
    collection_id: String,
) -> Result<bool, CmdError> {
    state.collection_delete(&collection_id)
}
