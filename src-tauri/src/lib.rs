//! chibi-desktop application entry point.
//!
//! The bridge (`bridge.rs`) and the full command surface (`commands.rs`)
//! arrive in later tasks per implementation/plan.md. This scaffold only
//! wires a minimal window and the placeholder commands.

mod commands;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            commands::ping,
            commands::app_version
        ])
        .run(tauri::generate_context!())
        .expect("error while running chibi-desktop");
}
