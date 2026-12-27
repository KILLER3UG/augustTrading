//! Finds the subscription programs (`claude`, `codex`, `gemini`) on this computer. A chat with one
//! goes through `provider_chat` with `config.apiFormat === "local_cli"`.

use august_runtime::cli_provider::detect_cli_backends;
use serde_json::{json, Value};

#[tauri::command]
pub fn cli_provider_detect() -> Value {
    json!({
        "ok": true,
        "backends": detect_cli_backends(),
    })
}
