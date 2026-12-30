//! Bridge tests: shared helpers and the per-area groups.

use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use chibi_client::backend_client::BackendError;
use chibi_protocol::{ErrorCode, StatusState};
use serde_json::json;
use tokio::sync::{broadcast, oneshot};

use super::*;

mod actor;
mod models;
mod pumps;
mod tables;
mod wire;

/// An actor with no session, for the retry state machine and link-lost
/// attribution tests: the connect paths themselves are exercised by the
/// integration tests against the real fake backend.
fn test_actor(
    mode: BridgeMode,
    max_auto_retries: u32,
    retry_backoff: Duration,
    sink: RecordingSink,
) -> (Actor, Arc<RwLock<PublicState>>) {
    let (cmd_tx, cmd_rx) = mpsc::channel(8);
    let public = Arc::new(RwLock::new(PublicState {
        connection: ConnectionState {
            state: connection::CONNECTING.to_owned(),
            detail: None,
            mock: mode == BridgeMode::Mock,
        },
        ready: None,
    }));
    let actor = Actor {
        mode,
        stall_timeout: BridgeConfig::DEFAULT_STALL_TIMEOUT,
        workspace_root: PathBuf::from("/tmp/ws"),
        extra_args: Vec::new(),
        max_auto_retries,
        retry_backoff,
        auto_retry_attempt: 0,
        generation: 0,
        session_seq: 0,
        retry_timer: None,
        sink: Arc::new(sink),
        public: Arc::clone(&public),
        tables: Arc::new(Tables::default()),
        live: None,
        mock: None,
        self_tx: cmd_tx,
        cmd_rx,
    };
    (actor, public)
}

/// Tables whose published connection snapshot is the given state: the
/// clearing events must report THIS, never a hardcoded `connected`.
fn tables_in(state: &str, detail: Option<&str>) -> Arc<Tables> {
    Arc::new(Tables::new(Arc::new(RwLock::new(PublicState {
        connection: ConnectionState {
            state: state.to_owned(),
            detail: detail.map(str::to_owned),
            mock: false,
        },
        ready: None,
    }))))
}

/// Mark the request as already under a stalled advisory, the way the stall
/// ticker leaves it after emitting one.
fn mark_stalled(tables: &Tables, request_id: &str) {
    let mut guard = tables.activity.lock().unwrap();
    let entry = guard.get_mut(request_id).expect("registered request");
    entry.stalled = true;
}
