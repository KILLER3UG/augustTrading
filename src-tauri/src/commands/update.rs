//! `update:*` → `update_*`.
//!
//! The Tauri shell has no updater plugin wired (the dependency would have to
//! be added to `src-tauri/Cargo.toml` and a signing key configured), so these
//! handlers return the public status the Electron updater state machine
//! reports when idle, and `false` for an install with nothing downloaded.
//! They are defaults, not ports of the electron-updater flow.

use serde_json::{json, Value};

/// `toPublicUpdateInfo(createUpdateInfo())` from
/// `shared/updaterStateMachine.cjs`: the never-checked state.
fn idle_update_info() -> Value {
    json!({
        "status": "idle",
        "progress": 0,
        "version": Value::Null,
        "error": Value::Null,
        "bytesPerSecond": 0,
        "transferred": 0,
        "total": 0,
        "releaseNotes": Value::Null,
        "lastCheckedAt": Value::Null,
    })
}

#[tauri::command]
pub fn update_check() -> Value {
    idle_update_info()
}

#[tauri::command]
pub fn update_download() -> Value {
    idle_update_info()
}

#[tauri::command]
pub fn update_install() -> bool {
    false
}

#[tauri::command]
pub fn update_get_status() -> Value {
    idle_update_info()
}

#[tauri::command]
pub fn update_quit_now() {}
