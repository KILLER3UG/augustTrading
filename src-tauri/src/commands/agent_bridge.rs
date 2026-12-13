//! `agent-bridge:*` → `agent_bridge_*`. The loopback endpoint lives in
//! `august_runtime::agent_bridge`; forwarded requests reach the renderer as
//! `agent-bridge:request` events and are answered through
//! `agent_bridge_response`.

use serde_json::Value;
use tauri::State;

use august_runtime::agent_bridge::{AgentScope, ConfigureOptions};

use crate::state::AppState;

/// The renderer has registered its request listener: requests may now be
/// forwarded to it (Electron's `agent-bridge:ready`).
#[tauri::command]
pub fn agent_bridge_ready(state: State<'_, AppState>) {
    state.channel_host.set_ready(true);
}

/// Answer one forwarded request. Fire-and-forget, like `ipcRenderer.send`.
#[tauri::command]
pub fn agent_bridge_response(state: State<'_, AppState>, res: Value) {
    let id = res
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_default();
    if !id.is_empty() {
        state.agent_bridge.respond(&id, res);
    }
}

/// The settings surface's view of the endpoint.
#[tauri::command]
pub async fn agent_bridge_status(state: State<'_, AppState>) -> Result<Value, String> {
    Ok(serde_json::to_value(state.agent_bridge.status().await).unwrap_or(Value::Null))
}

/// Update access settings; absent fields keep their stored value.
#[tauri::command]
pub async fn agent_bridge_configure(
    state: State<'_, AppState>,
    opts: Value,
) -> Result<Value, String> {
    let options = ConfigureOptions {
        enabled: opts.get("enabled").and_then(Value::as_bool),
        scope: match opts.get("scope").and_then(Value::as_str) {
            Some("read") => Some(AgentScope::Read),
            Some("full") => Some(AgentScope::Full),
            _ => None,
        },
        rotate: opts
            .get("rotate")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    };
    serde_json::to_value(state.agent_bridge.configure(options).await).map_err(|error| error.to_string())
}
