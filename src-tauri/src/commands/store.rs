//! `store:*` → `store_*`. Port of the IPC transport around
//! `electron/storeFs.cjs`; the file rules live in `august_runtime::store`.

use serde_json::{json, Value};
use tauri::State;

use crate::state::AppState;

/// `{ok:true, value}` where `value` is null for a key never written, or
/// `{ok:false, error}`.
#[tauri::command]
pub fn store_read(state: State<'_, AppState>, key: String) -> Value {
    match state.store.read(&key) {
        Ok(value) => json!({ "ok": true, "value": value }),
        Err(error) => json!({ "ok": false, "error": error.message() }),
    }
}

/// `{ok:true, bytes}` or `{ok:false, error}`.
#[tauri::command]
pub fn store_write(state: State<'_, AppState>, key: String, value: String) -> Value {
    match state.store.write(&key, &value) {
        Ok(bytes) => json!({ "ok": true, "bytes": bytes }),
        Err(error) => json!({ "ok": false, "error": error.message() }),
    }
}

/// `{ok:true}` or `{ok:false, error}`; removing an absent key succeeds.
#[tauri::command]
pub fn store_remove(state: State<'_, AppState>, key: String) -> Value {
    match state.store.remove(&key) {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error.message() }),
    }
}

/// The absolute store directory, for the Settings card and support.
#[tauri::command]
pub fn store_location(state: State<'_, AppState>) -> String {
    state.store.location().display().to_string()
}

/// `{ok:true, keys}` for every stored key starting with `prefix`.
#[tauri::command]
pub fn store_list(state: State<'_, AppState>, prefix: String) -> Value {
    json!({ "ok": true, "keys": state.store.list(&prefix) })
}
