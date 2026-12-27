//! `cli-provider:*` → `cli_provider_*` Tauri IPC handlers.
//!
//! Read-only detection of allowlisted local subscription CLIs (`claude`,
//! `codex`, `gemini`). Actual chat execution flows through `provider_chat`
//! when `config.apiFormat === "local_cli"`, reusing `provider:chunk` and
//! `provider_cancel` cancellation tokens.

use august_runtime::cli_provider::detect_cli_backends;
use serde_json::{json, Value};

#[tauri::command]
pub fn cli_provider_detect() -> Value {
    json!({
        "ok": true,
        "backends": detect_cli_backends(),
    })
}
