//! Command-layer tests: the thread store round trip, app settings, backend
//! dotenv settings and the installer probe.

use super::common::{SERIAL, test_state};

use chibi_desktop_lib::bridge::RecordingSink;
use chibi_desktop_lib::commands::{SettingsEdit, SettingsSaveRequest, codes};
use chibi_desktop_lib::install::InstallManager;
use chibi_desktop_lib::thread_store::{ROLE_USER, StoredMessage, StoredThread};
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;

// ---------------------------------------------------------------------------
// Command layer: thread store, app settings, backend settings, installer probe
// ---------------------------------------------------------------------------

#[tokio::test]
async fn thread_commands_round_trip_and_write_atomically() {
    let _serial = SERIAL.lock().await;
    let (state, root) = test_state("threads").await;
    let thread = StoredThread {
        id: "12345678-1234-4234-8234-123456789012".to_owned(),
        title: "Persisted chat".to_owned(),
        created_at: 100,
        updated_at: 200,
        messages: vec![StoredMessage {
            id: "m1".to_owned(),
            role: ROLE_USER.to_owned(),
            content: "hello".to_owned(),
            created_at: 101,
            ..StoredMessage::default()
        }],
        ..StoredThread::default()
    };

    let meta = state.thread_save(&thread).expect("thread saved");
    assert_eq!(meta.message_count, 1);

    let snapshot = root.join("threads").join(format!("{}.json", thread.id));
    assert!(
        snapshot.is_file(),
        "one JSON snapshot per thread id, at {}",
        snapshot.display()
    );
    let residue: Vec<String> = std::fs::read_dir(root.join("threads"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".tmp"))
        .collect();
    assert!(residue.is_empty(), "atomic write leaves no temp file");

    assert_eq!(state.thread_list().unwrap().len(), 1);
    let loaded = state.thread_load(&thread.id).expect("thread loaded");
    assert_eq!(loaded, thread, "the whole snapshot round trips");
    assert!(state.thread_delete(&thread.id).unwrap());
    assert!(!state.thread_delete(&thread.id).unwrap());
    assert!(state.thread_list().unwrap().is_empty());

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn app_settings_commands_persist_theme_and_window() {
    let _serial = SERIAL.lock().await;
    let (state, root) = test_state("app-settings").await;
    let mut prefs = state.app_settings();
    assert_eq!(prefs.theme, "claude", "shipped default theme");

    prefs.theme = "tokyo-night".to_owned();
    prefs.font_size = 16;
    prefs.window.width = 1600;
    let stored = state.save_app_settings(&prefs).expect("settings saved");
    assert_eq!(stored.theme, "tokyo-night");

    let reread = state.app_settings();
    assert_eq!(reread.theme, "tokyo-night");
    assert_eq!(reread.font_size, 16);
    assert_eq!(reread.window.width, 1600);
    assert!(
        root.join("app-settings.json").exists(),
        "app prefs live in the desktop data root, never in the backend dotenv file"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn backend_settings_commands_generate_save_validate_and_guard() {
    let _serial = SERIAL.lock().await;
    let (state, root) = test_state("backend-settings").await;
    let settings_file = root.join("settings");

    // First run: the file is generated with the desktop defaults (section 6.3).
    let snapshot = state.settings_read().await.expect("settings read");
    assert!(!snapshot.existed, "the file did not exist before");
    assert_eq!(snapshot.applied_defaults.len(), 3);
    assert_eq!(settings_file.display().to_string(), snapshot.path);
    let text = std::fs::read_to_string(&settings_file).unwrap();
    assert!(text.contains("FILESYSTEM_ACCESS=true"), "forced default");
    assert!(text.contains("ENABLE_MCP_SSE=true"));
    assert!(text.contains("ENABLE_MCP_REST=true"));
    assert!(text.contains("MAX_CONVERSATION_AGE_MINUTES=99999"));
    assert!(
        snapshot
            .values
            .iter()
            .any(|(k, _)| k == "FILESYSTEM_ACCESS"),
        "every file key is reported with its state"
    );

    // A save applies the edit through the lossless engine.
    let edit = SettingsSaveRequest {
        edits: vec![SettingsEdit {
            key: "FILESYSTEM_ACCESS".to_owned(),
            value: Some("false".to_owned()),
        }],
        force: false,
    };
    let after = state.settings_save(&edit).await.expect("settings saved");
    let values: HashMap<&str, &str> = after
        .values
        .iter()
        .filter_map(|(k, v)| v.value.as_deref().map(|value| (k.as_str(), value)))
        .collect();
    assert_eq!(values["FILESYSTEM_ACCESS"], "false");
    assert_eq!(
        values["MAX_CONVERSATION_AGE_MINUTES"], "99999",
        "the pinned key is rewritten in place, never exposed as a row"
    );

    // A registry-validated value is refused with a machine-readable code.
    let invalid = state
        .settings_save(&SettingsSaveRequest {
            edits: vec![SettingsEdit {
                key: "FILESYSTEM_ACCESS".to_owned(),
                value: Some("maybe".to_owned()),
            }],
            force: false,
        })
        .await
        .expect_err("invalid value is rejected");
    assert_eq!(invalid.code, codes::INVALID_VALUE);
    assert!(
        std::fs::read_to_string(&settings_file)
            .unwrap()
            .contains("FILESYSTEM_ACCESS=false"),
        "a rejected save changes nothing on disk"
    );

    // An external edit during the session is detected, and refuses the write
    // until the user decides (section 5.5/6.4).
    let before = std::fs::read_to_string(&settings_file).unwrap();
    std::fs::write(&settings_file, format!("{before}# edited by hand\n")).unwrap();
    let report = state
        .settings_check_conflict()
        .await
        .expect("conflict check");
    assert!(report.changed, "mtime+len guard sees the external edit");
    assert!(report.meta.is_some());

    let refused = state
        .settings_save(&edit)
        .await
        .expect_err("guard refuses the stale write");
    assert_eq!(refused.code, codes::CHANGED_ON_DISK);
    assert!(
        std::fs::read_to_string(&settings_file)
            .unwrap()
            .contains("# edited by hand"),
        "the refused save left the external edit intact"
    );

    // "Keep my changes" writes anyway, and the external edit survives the
    // lossless round trip.
    let forced = state
        .settings_save(&SettingsSaveRequest {
            force: true,
            ..edit.clone()
        })
        .await
        .expect("forced save");
    assert!(forced.meta.is_some());
    assert!(
        std::fs::read_to_string(&settings_file)
            .unwrap()
            .contains("# edited by hand"),
        "unknown lines are preserved verbatim"
    );

    // "Reload from disk" re-reads and refreshes the guard.
    let reloaded = state.settings_reload().await.expect("reload");
    assert!(reloaded.existed);
    assert!(
        reloaded
            .values
            .iter()
            .any(|(k, _)| k == "FILESYSTEM_ACCESS")
    );
    assert!(
        !state.settings_check_conflict().await.unwrap().changed,
        "a fresh read adopts the on-disk fingerprint"
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn install_probe_returns_the_full_ladder_and_streams_the_probe_phase() {
    let _serial = SERIAL.lock().await;
    let (_state, root) = test_state("install-probe").await;
    let sink = RecordingSink::new();
    let mut manager = InstallManager::new(Arc::new(sink.clone()));
    let plan = manager.probe().await;

    assert_eq!(
        plan.rungs.len(),
        4,
        "the wizard always sees the whole ladder, applicability marked per rung"
    );
    let ids: Vec<&str> = plan.rungs.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, ["pipx", "venv", "pipUser", "breakSystemPackages"]);
    if let Some(recommended) = &plan.recommended {
        assert!(
            plan.rungs
                .iter()
                .any(|r| &r.id == recommended && r.applicable),
            "the recommended rung must be an applicable one"
        );
    }

    let progress = sink.payloads(chibi_desktop_lib::install::EVENT_INSTALL_PROGRESS);
    assert_eq!(progress.len(), 1, "one probe event");
    assert_eq!(progress[0]["phase"], json!("probe"));
    assert_eq!(progress[0]["plan"]["rungs"].as_array().unwrap().len(), 4);

    let _ = std::fs::remove_dir_all(&root);
}
