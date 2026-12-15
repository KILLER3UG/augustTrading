//! `agent-bridge:*` → `agent_bridge_*`. The loopback endpoint lives in
//! `august_runtime::agent_bridge`; forwarded requests reach the renderer as
//! `agent-bridge:request` events and are answered through
//! `agent_bridge_response`.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tauri::{Manager, State};

use august_runtime::agent_bridge::{first_native_client, AgentScope, ConfigureOptions};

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

/// Where a NATIVE client (`crates/august-cli`) may sit: the installed copy
/// under `<appData>/agent`, beside the app's own executable, then the bundled
/// resources. A dev checkout also offers `target/release`.
fn native_client_candidates(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(data) = app.path().app_data_dir() {
        candidates.push(data.join("agent"));
    }
    if let Some(dir) = std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf)) {
        candidates.push(dir);
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("agentClient"));
    }
    if cfg!(debug_assertions) {
        candidates.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/release"));
    }
    candidates
}

/// The first candidate holding the MCP server; a directory without it is not a
/// usable client source.
fn first_client_dir(candidates: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    candidates
        .into_iter()
        .find(|dir| dir.join("august-mcp.cjs").is_file())
}

/// Where the bundled agent client (MCP server + CLI) lives. A packaged build
/// stages the repo's `agentClient/` under the resource directory as
/// `agentClient/`; a dev checkout reads it from the repo beside `src-tauri`.
pub fn agent_client_source(app: &tauri::AppHandle) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("agentClient"));
    }
    if cfg!(debug_assertions) {
        candidates.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("../agentClient"));
    }
    first_client_dir(candidates)
}

/// The settings surface's view of the endpoint. `mcpPath` / `cliPath` come
/// from the bundled client files when the app ships them, so the settings card
/// can show the install line before the bridge has ever been enabled.
#[tauri::command]
pub async fn agent_bridge_status(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let mut status = serde_json::to_value(state.agent_bridge.status().await)
        .map_err(|error| error.to_string())?;
    // A native client needs no Node.js, so it wins wherever it is found; the
    // installed copy under <appData>/agent is checked first because its
    // `../agent-bridge.json` resolves to the live config.
    if let Some((mcp, cli)) = first_native_client(native_client_candidates(&app)) {
        status["mcpPath"] = json!(mcp.display().to_string());
        status["cliPath"] = json!(cli.display().to_string());
        return Ok(status);
    }
    // Otherwise the runtime's installed Node copy, then the bundled scripts
    // for a client that has never been installed.
    if let Some(dir) = agent_client_source(&app) {
        for (key, file) in [("mcpPath", "august-mcp.cjs"), ("cliPath", "august-cli.cjs")] {
            if status.get(key).map(Value::is_null).unwrap_or(true) {
                status[key] = json!(dir.join(file).display().to_string());
            }
        }
    }
    Ok(status)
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

/// Start at login (hidden in the tray): `{ supported, enabled }`. `supported`
/// is false in a dev build and off Windows, so the card can say why.
#[tauri::command]
pub fn agent_autostart_status() -> Value {
    let enabled = std::env::current_exe()
        .map(|exe| crate::autostart::is_enabled(&exe))
        .unwrap_or(false);
    json!({ "supported": crate::autostart::supported(), "enabled": enabled })
}

/// Turn start at login on or off for this exe; answers the new status.
#[tauri::command]
pub fn agent_autostart_set(enabled: bool) -> Result<Value, String> {
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    crate::autostart::set_enabled(&exe, enabled)?;
    Ok(agent_autostart_status())
}

#[cfg(test)]
mod tests {
    use super::first_client_dir;
    use std::fs;
    use std::path::PathBuf;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "august-agent-client-{tag}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn first_candidate_with_the_mcp_server_wins() {
        let empty = temp_dir("empty");
        let full = temp_dir("full");
        fs::write(full.join("august-mcp.cjs"), "// mcp").unwrap();
        let picked = first_client_dir([empty.clone(), full.clone()]);
        assert_eq!(picked, Some(full.clone()));
        let _ = fs::remove_dir_all(&empty);
        let _ = fs::remove_dir_all(&full);
    }

    #[test]
    fn no_candidate_with_the_mcp_server_is_none() {
        let empty = temp_dir("none");
        assert_eq!(first_client_dir([empty.clone()]), None);
        let _ = fs::remove_dir_all(&empty);
    }
}
