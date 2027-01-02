//! Tests for the command surface: shared fixtures (`test_state`, `sample_thread`,
//! `temp_root`) and one focus file per command group.

use super::*;
use std::path::PathBuf;
use std::sync::Arc;

use crate::bridge::{BridgeConfig, BridgeMode, RecordingSink};
use crate::thread_store::{ROLE_USER, StoredMessage};

mod attachments;
mod backend_info;
mod backend_update;
mod external;
mod settings;
mod threads;
mod uploads;
mod view;

/// App state over a mock bridge and a throwaway data root: the command
/// logic under test touches no backend process.
async fn test_state(tag: &str) -> (Arc<AppState>, PathBuf) {
    let root =
        std::env::temp_dir().join(format!("chibi-desktop-cmd-{tag}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let sink: Arc<dyn crate::bridge::EventSink> = Arc::new(RecordingSink::new());
    let bridge = Bridge::launch(
        BridgeConfig::new(BridgeMode::Mock, root.clone()),
        Arc::clone(&sink),
    );
    let installs = InstallManager::new(sink);
    let settings_file = root.join("settings");
    (
        Arc::new(AppState::new(
            Arc::new(bridge),
            root.clone(),
            settings_file,
            installs,
        )),
        root,
    )
}

fn sample_thread() -> StoredThread {
    StoredThread {
        id: "11111111-2222-4333-8444-555555555555".to_owned(),
        title: "Command surface".to_owned(),
        created_at: 10,
        updated_at: 20,
        messages: vec![StoredMessage {
            id: "m1".to_owned(),
            role: ROLE_USER.to_owned(),
            content: "hi".to_owned(),
            created_at: 11,
            ..StoredMessage::default()
        }],
        ..StoredThread::default()
    }
}

fn temp_root(tag: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("chibi-view-{tag}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    root
}
