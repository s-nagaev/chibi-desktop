//! chibi-desktop application entry point: the Tauri 2 shell that hosts the
//! bridge, the command surface and the app-level stores (design-doc section
//! 2.3).
//!
//! Startup order:
//!
//! 1. parse the launch flags (`--mock`, `--workspace`, `--stall-timeout`);
//! 2. resolve the desktop data root (app settings, thread snapshots, persisted
//!    backend path) and the backend dotenv file this app edits;
//! 3. launch the bridge — one `RequestPipeline` against `chibi stdio --tui`, or
//!    the `MockBackend` under `--mock` (section 3.5);
//! 4. manage the state and register the full v1 command surface
//!    ([`commands`]);
//! 5. route the window-close hook through the graceful shutdown path
//!    (section 5.3) so a closing window never leaves an orphan backend.
//!
//! Everything the webview can do is a command or an event: it never sees a
//! process, a pipe or a file (section 3).

pub mod app_settings;
pub mod bridge;
pub mod collection_store;
pub mod commands;
pub mod install;
pub mod thread_store;
pub mod viewfile_protocol;
pub mod voice_capture;
pub mod voice_transcribe;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use chibi_client::backend_store;
use tauri::Manager;

use crate::bridge::{Bridge, BridgeConfig, BridgeMode, EventSink, TauriEventSink};
use crate::commands::AppState;
use crate::install::InstallManager;

/// Launch-time options parsed from the process arguments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaunchOptions {
    /// `--mock`: drive the in-memory `MockBackend` instead of spawning a
    /// backend (section 3.5 — every screen is developable with no backend
    /// installed).
    pub mock: bool,
    /// `--workspace <path>`: workspace root sent inside every request frame.
    /// Defaults to the process working directory.
    pub workspace_root: PathBuf,
    /// `--stall-timeout <seconds>`: silence threshold of the stall advisory
    /// (section 9.1; default 30 s).
    pub stall_timeout: Duration,
}

impl Default for LaunchOptions {
    fn default() -> Self {
        Self {
            mock: false,
            workspace_root: std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            stall_timeout: BridgeConfig::DEFAULT_STALL_TIMEOUT,
        }
    }
}

/// Parse the launch flags. Unknown arguments are ignored on purpose: Tauri and
/// the webview runtime pass their own flags through.
pub fn parse_launch_args(args: &[String]) -> LaunchOptions {
    let mut options = LaunchOptions::default();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--mock" => options.mock = true,
            "--workspace" => {
                if let Some(value) = iter.next().filter(|v| !v.trim().is_empty()) {
                    options.workspace_root = PathBuf::from(value);
                }
            }
            "--stall-timeout" => {
                if let Some(seconds) = iter.next().and_then(|v| v.parse::<u64>().ok()) {
                    options.stall_timeout = Duration::from_secs(seconds.max(1));
                }
            }
            _ => {}
        }
    }
    options
}

/// Build the application, wire the bridge into the managed state and run it.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let options = parse_launch_args(&args);

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // The `viewfile://` scheme serves allowlisted file-pane media (image,
        // video, PDF) with HTTP Range support. The handler looks up `AppState`
        // per request: the state is managed later in `.setup()`, after this
        // builder chain.
        .register_asynchronous_uri_scheme_protocol(
            viewfile_protocol::VIEWFILE_SCHEME,
            viewfile_protocol::handle,
        )
        .setup(move |app| {
            let data_dir = backend_store::resolve_root();
            // The backend hardcodes `~/chibi-bot/settings`; when the home
            // directory cannot be resolved the app keeps working against a
            // local file instead of refusing to start.
            let settings_file =
                AppState::resolve_settings_path().unwrap_or_else(|_| data_dir.join("settings"));
            let sink: Arc<dyn EventSink> = Arc::new(TauriEventSink {
                app: app.handle().clone(),
            });
            let mode = if options.mock {
                BridgeMode::Mock
            } else {
                BridgeMode::Live
            };
            let config = BridgeConfig::new(mode, options.workspace_root.clone())
                .with_stall_timeout(options.stall_timeout);
            // Launching the bridge spawns its actor task, so it must happen
            // inside the app's async runtime.
            let bridge: Bridge = {
                let sink = Arc::clone(&sink);
                tauri::async_runtime::block_on(async move { Bridge::launch(config, sink) })
            };
            let bridge = Arc::new(bridge);
            chibi_client::diag::append_client_event(format!(
                "chibi-desktop {} starting in {} mode",
                env!("CARGO_PKG_VERSION"),
                if options.mock { "mock" } else { "live" }
            ));
            app.manage(AppState::new(
                Arc::clone(&bridge),
                data_dir,
                settings_file,
                InstallManager::with_bridge(sink, bridge),
            ));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::send_request,
            commands::fork_thread,
            commands::rename_thread,
            commands::cancel_request,
            commands::get_cwd,
            commands::list_models,
            commands::get_attachments,
            commands::download_attachment,
            commands::resolve_attachment_filename,
            commands::pick_upload_files,
            commands::pick_save_path,
            commands::stage_upload,
            commands::save_describe_copy,
            commands::discard_upload,
            commands::attachment_asset_uri,
            commands::capture_video_poster,
            commands::shutdown_backend,
            commands::reconnect,
            commands::get_connection_state,
            commands::get_ready_info,
            commands::get_backend_info,
            commands::get_app_settings,
            commands::set_app_settings,
            commands::backend_settings_read,
            commands::backend_settings_reload,
            commands::backend_settings_save,
            commands::backend_settings_check_conflict,
            commands::install_probe,
            commands::install_start,
            commands::install_status,
            commands::install_cancel,
            commands::check_backend_update,
            commands::thread_list,
            commands::thread_load,
            commands::thread_save,
            commands::thread_delete,
            commands::thread_search,
            commands::group_list,
            commands::group_create,
            commands::group_rename,
            commands::group_delete,
            commands::collection_list,
            commands::collection_load,
            commands::collection_save,
            commands::collection_delete,
            commands::voice_start_capture,
            commands::voice_stop_capture,
            commands::voice_transcribe,
            commands::voice_model_status,
            commands::voice_download_model,
            commands::approve_view_file,
            commands::read_text_file,
            commands::pick_save_view_file_path,
            commands::save_view_file,
            commands::app_version,
            commands::open_external,
        ])
        // Section 5.3: closing the window takes the same graceful path as the
        // explicit command (shutdown frame, 5 s budget, then exit). The child
        // is `kill_on_drop` as the last-resort backstop.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let app = window.app_handle().clone();
                match app.try_state::<AppState>() {
                    Some(state) => {
                        let bridge = state.bridge.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(e) = bridge.shutdown_backend().await {
                                chibi_client::diag::append_client_event(format!(
                                    "window close: backend shutdown failed: {e}"
                                ));
                            }
                            app.exit(0);
                        });
                    }
                    None => app.exit(0),
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running chibi-desktop");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|a| (*a).to_owned()).collect()
    }

    #[test]
    fn defaults_to_live_mode_with_the_stall_default() {
        let options = parse_launch_args(&[]);
        assert!(!options.mock);
        assert_eq!(
            options.stall_timeout,
            BridgeConfig::DEFAULT_STALL_TIMEOUT,
            "section 9.1 default is 30 s"
        );
    }

    #[test]
    fn mock_flag_switches_the_bridge_mode() {
        assert!(parse_launch_args(&args(&["--mock"])).mock);
        assert!(parse_launch_args(&args(&["--mock", "--workspace", "/tmp/ws"])).mock);
    }

    #[test]
    fn workspace_and_stall_timeout_are_configurable() {
        let options = parse_launch_args(&args(&[
            "--workspace",
            "/tmp/project",
            "--stall-timeout",
            "5",
        ]));
        assert_eq!(options.workspace_root, PathBuf::from("/tmp/project"));
        assert_eq!(options.stall_timeout, Duration::from_secs(5));
    }

    #[test]
    fn malformed_flags_degrade_instead_of_failing_startup() {
        let options = parse_launch_args(&args(&[
            "--stall-timeout",
            "not-a-number",
            "--workspace",
            "--webview-flag",
            "--unknown",
        ]));
        assert_eq!(
            options.stall_timeout,
            BridgeConfig::DEFAULT_STALL_TIMEOUT,
            "a bad number keeps the default"
        );
        assert_eq!(
            options.workspace_root,
            PathBuf::from("--webview-flag"),
            "`--workspace` takes the next argument verbatim, whatever it is"
        );
    }

    #[test]
    fn zero_stall_timeout_is_clamped_to_one_second() {
        let options = parse_launch_args(&args(&["--stall-timeout", "0"]));
        assert_eq!(options.stall_timeout, Duration::from_secs(1));
    }
}
