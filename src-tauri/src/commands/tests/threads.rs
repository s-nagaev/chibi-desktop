//! Thread, group and collection command tests: state round trips, error codes and
//! the fork/rename hidden prompts.

use super::*;
use super::{sample_thread, test_state};
use crate::commands::threads::{fork_prompt, rename_prompt};

#[tokio::test]
async fn thread_commands_round_trip_through_the_state() {
    let (state, root) = test_state("threads").await;
    assert!(state.thread_list().unwrap().is_empty());

    let meta = state.thread_save(&sample_thread()).unwrap();
    assert_eq!(meta.title, "Command surface");
    assert_eq!(meta.message_count, 1);

    let listed = state.thread_list().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, sample_thread().id);

    let loaded = state.thread_load(&sample_thread().id).unwrap();
    assert_eq!(loaded.messages[0].role, ROLE_USER);

    assert!(state.thread_delete(&sample_thread().id).unwrap());
    assert!(!state.thread_delete(&sample_thread().id).unwrap());
    assert!(state.thread_list().unwrap().is_empty());

    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn thread_search_answers_local_content_hits_through_the_state() {
    let (state, root) = test_state("thread-search").await;
    let mut thread = sample_thread();
    thread.messages[0].content = "look at the redis cache invalidation".to_owned();
    state.thread_save(&thread).unwrap();

    let hits = state.thread_search("cache").unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].meta.id, thread.id);
    assert_eq!(hits[0].match_count, 1);
    assert!(hits[0].snippet.is_some(), "a body hit carries a snippet");
    assert_eq!(
        state.thread_search("Command surface").unwrap()[0].match_count,
        0,
        "a title-only hit reports no body match"
    );
    assert!(state.thread_search("   ").unwrap().is_empty());
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn group_commands_round_trip_and_regroup_threads_through_the_state() {
    let (state, root) = test_state("groups").await;
    assert!(state.group_list().unwrap().is_empty());

    let mut thread = sample_thread();
    thread.group = Some("Work".to_owned());
    state.thread_save(&thread).unwrap();

    assert_eq!(state.group_create("Work").unwrap(), ["Work"]);
    assert_eq!(
        state.group_create("  ").unwrap_err().code,
        codes::INVALID_VALUE,
        "a blank group name is refused"
    );

    let renamed = state.group_rename("work", "Personal").unwrap();
    assert_eq!(renamed, ["Personal"]);
    assert_eq!(
        state.thread_load(&thread.id).unwrap().group.as_deref(),
        Some("Personal"),
        "the thread follows the rename"
    );
    assert_eq!(
        state.thread_list().unwrap()[0].group.as_deref(),
        Some("Personal")
    );

    let after_delete = state.group_delete("Personal").unwrap();
    assert!(after_delete.is_empty());
    assert!(state.thread_list().unwrap()[0].group.is_none());
    assert_eq!(
        state.thread_list().unwrap().len(),
        1,
        "deleting a group never deletes a chat"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn collection_commands_round_trip_through_the_state() {
    use crate::collection_store::{CollectionEntry, PROVENANCE_USER};

    let (state, root) = test_state("collections").await;
    assert!(state.collection_list().unwrap().is_empty());

    let collection = StoredCollection {
        id: "22222222-3333-4444-8555-666666666666".to_owned(),
        title: "Reads".to_owned(),
        created_at: 1,
        updated_at: 2,
        messages: vec![CollectionEntry {
            id: "e1".to_owned(),
            forwarded_at: 3,
            source_thread_id: "src".to_owned(),
            source_thread_title: "Source".to_owned(),
            provenance: PROVENANCE_USER.to_owned(),
            message: StoredMessage {
                id: "m1".to_owned(),
                role: ROLE_USER.to_owned(),
                content: "forwarded".to_owned(),
                created_at: 4,
                ..StoredMessage::default()
            },
        }],
        ..StoredCollection::default()
    };
    let meta = state.collection_save(&collection).unwrap();
    assert_eq!(meta.title, "Reads");
    assert_eq!(meta.entry_count, 1);

    let listed = state.collection_list().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, collection.id);
    assert!(
        state.thread_list().unwrap().is_empty(),
        "a collection never surfaces as a thread"
    );

    let loaded = state.collection_load(&collection.id).unwrap();
    assert_eq!(loaded.messages[0].message.content, "forwarded");
    assert_eq!(loaded.messages[0].provenance, PROVENANCE_USER);

    assert!(state.collection_delete(&collection.id).unwrap());
    assert!(!state.collection_delete(&collection.id).unwrap());
    assert_eq!(
        state.collection_load(&collection.id).unwrap_err().code,
        codes::NOT_FOUND
    );
    assert_eq!(
        state.collection_load("../escape").unwrap_err().code,
        codes::INVALID_THREAD_ID
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn thread_errors_carry_machine_readable_codes() {
    let (state, root) = test_state("thread-errors").await;
    let missing = state
        .thread_load("00000000-0000-4000-8000-000000000000")
        .unwrap_err();
    assert_eq!(missing.code, codes::NOT_FOUND);
    let invalid = state.thread_load("../escape").unwrap_err();
    assert_eq!(invalid.code, codes::INVALID_THREAD_ID);
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn app_settings_round_trip_through_the_state() {
    let (state, root) = test_state("app-settings").await;
    assert_eq!(state.app_settings(), AppSettings::default());
    let stored = state
        .save_app_settings(&AppSettings {
            theme: "dracula".to_owned(),
            font_size: 18,
            backend_bin: None,
            ..AppSettings::default()
        })
        .unwrap();
    assert_eq!(stored.theme, "dracula");
    assert_eq!(state.app_settings().theme, "dracula");
    assert!(
        root.join("app-settings.json").exists(),
        "the app store lives in the desktop data root"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn backend_info_reports_the_resolution_inputs() {
    let (state, root) = test_state("backend-info").await;
    let info = state.backend_info().await;
    assert!(info.mock, "the test state runs the mock bridge");
    assert!(info.protocol_version.is_none() || info.protocol_version == Some(1));
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn fork_prompt_carries_the_wire_source_id_and_optional_name() {
    let source = "11111111-2222-4333-8444-555555555555";
    let prompt = fork_prompt(source, None).unwrap();
    assert_eq!(
        prompt,
        format!(
            "/new_thread_with_current_context {}",
            crate::bridge::wire_thread_id(source)
        )
    );
    let named = fork_prompt(source, Some("Fork of demo")).unwrap();
    assert_eq!(
        named,
        format!(
            "/new_thread_with_current_context {} Fork of demo",
            crate::bridge::wire_thread_id(source)
        )
    );
}

#[test]
fn fork_prompt_rejects_an_empty_source() {
    assert!(fork_prompt("", None).is_err());
    assert!(fork_prompt("   ", None).is_err());
}

#[test]
fn rename_prompt_builds_the_hidden_command_line() {
    assert_eq!(
        rename_prompt("Sprint plan").unwrap(),
        "/rename_thread Sprint plan"
    );
    assert_eq!(
        rename_prompt("  trimmed  ").unwrap(),
        "/rename_thread trimmed"
    );
}

#[test]
fn rename_prompt_rejects_empty_and_multiline_names() {
    assert!(rename_prompt("").is_err());
    assert!(rename_prompt("   ").is_err());
    assert!(rename_prompt("two\nlines").is_err());
}

#[tokio::test]
async fn rename_thread_fails_cleanly_without_a_connection() {
    let (state, root) = test_state("rename").await;
    // The mock bridge is up from launch, so shut it down first: the
    // rename then lands on the not_connected classification like every
    // command.
    state.bridge.shutdown_backend().await.unwrap();
    let err = state
        .rename_thread("11111111-2222-4333-8444-555555555555", "Sprint plan")
        .await
        .unwrap_err();
    assert_eq!(err.code, codes::NOT_CONNECTED);
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn fork_thread_fails_cleanly_without_a_connection() {
    let (state, root) = test_state("fork").await;
    // The mock bridge is up from launch, so shut it down first: the fork
    // then lands on the not_connected classification like every command.
    state.bridge.shutdown_backend().await.unwrap();
    let err = state
        .fork_thread("11111111-2222-4333-8444-555555555555", "new", None)
        .await
        .unwrap_err();
    assert_eq!(err.code, codes::NOT_CONNECTED);
    std::fs::remove_dir_all(&root).unwrap();
}
