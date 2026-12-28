//! Finds the AI apps on this computer (Claude Code, Claude Desktop, Antigravity, Codex CLI, Cursor,
//! Gemini CLI, LM Studio) and adds August's `august-mcp` server to the one the trader picks. Turns
//! the bridge on when it is off.
//!
//! These files belong to other programs, so:
//!
//! - Other keys and servers stay, and so do extra fields on `august` (`env`, `timeout`,
//!   `autoApprove`).
//! - A config that can't be read or parsed is never overwritten.
//! - An existing file gets a `.bak` copy with a unique name first.
//! - The new text goes to a temporary file. If the replacement fails, the backup is put back.

mod clients;
mod files;
mod json;
#[cfg(test)]
mod tests;
mod toml;

use std::fs;

use serde_json::{json, Value};
use tauri::State;

use august_runtime::agent_bridge::{first_native_client, ConfigureOptions};

use crate::commands::agent_bridge::native_client_candidates;
use crate::state::AppState;

use self::clients::{appdata_dir, build_client_specs, home_dir, ClientSpec, ConfigFormat};
use self::files::{backup_if_exists, read_existing_strict, safe_write_with_restore};
use self::json::{is_json_connected_str, merge_json_mcp_config};
use self::toml::{is_toml_connected_str, merge_codex_toml_config};

fn is_script_client(path: &str) -> bool {
    let lower = path.trim().to_ascii_lowercase();
    lower.ends_with(".cjs") || lower.ends_with(".js")
}

fn mcp_command_entry(mcp_path: &str) -> (String, Vec<String>) {
    if is_script_client(mcp_path) {
        ("node".to_owned(), vec![mcp_path.to_owned()])
    } else {
        (mcp_path.to_owned(), Vec::new())
    }
}

fn strip_utf8_bom(s: &str) -> &str {
    s.strip_prefix('\u{feff}').unwrap_or(s)
}

fn client_specs() -> Result<Vec<ClientSpec>, String> {
    let home = home_dir().ok_or("Could not resolve home directory")?;
    Ok(build_client_specs(&home, &appdata_dir(&home)))
}

fn is_connected(format: ConfigFormat, raw: &str) -> bool {
    match format {
        ConfigFormat::JsonMcpServers => is_json_connected_str(raw),
        ConfigFormat::CodexToml => is_toml_connected_str(raw),
    }
}

fn detect_client_status(spec: &ClientSpec) -> Value {
    let installed = spec.detect_dir.exists() || spec.config_path.exists();
    let connected = fs::read_to_string(&spec.config_path).is_ok_and(|raw| is_connected(spec.format, &raw));
    json!({
        "id": spec.id,
        "label": spec.label,
        "installed": installed,
        "connected": connected,
        "configPath": spec.config_path.display().to_string(),
        "format": match spec.format {
            ConfigFormat::JsonMcpServers => "json",
            ConfigFormat::CodexToml => "toml",
        },
    })
}

pub fn install_client_config(spec: &ClientSpec, mcp_path: &str) -> Result<Value, String> {
    let existing = read_existing_strict(&spec.config_path)?;
    let already_connected = existing.as_deref().is_some_and(|raw| is_connected(spec.format, raw));
    let merged = match spec.format {
        ConfigFormat::JsonMcpServers => merge_json_mcp_config(existing.as_deref(), mcp_path)?,
        ConfigFormat::CodexToml => merge_codex_toml_config(existing.as_deref(), mcp_path)?,
    };
    let backup = backup_if_exists(&spec.config_path)?;
    safe_write_with_restore(&spec.config_path, &merged, backup.as_deref())?;

    Ok(json!({
        "ok": true,
        "clientId": spec.id,
        "label": spec.label,
        "configPath": spec.config_path.display().to_string(),
        "backupPath": backup.map(|p| p.display().to_string()),
        "alreadyConnected": already_connected,
        "message": format!("Connected {} to August MCP ({}).", spec.label, spec.config_path.display()),
    }))
}

#[tauri::command]
pub fn agent_clients_detect() -> Result<Value, String> {
    let specs = client_specs()?;
    let clients: Vec<Value> = specs.iter().map(detect_client_status).collect();
    Ok(json!({ "clients": clients }))
}

#[tauri::command]
pub async fn agent_client_connect(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    client_id: String,
) -> Result<Value, String> {
    let specs = client_specs()?;
    let spec = specs
        .iter()
        .find(|s| s.id == client_id.trim())
        .ok_or_else(|| format!("Unknown MCP client \"{client_id}\""))?;

    // Find the program and merge the config before turning the bridge on, so a failure changes
    // nothing.
    let mut status = state.agent_bridge.status().await;
    let mcp_path = first_native_client(native_client_candidates(&app))
        .map(|(mcp, _)| mcp.display().to_string())
        .or_else(|| status.mcp_path.clone())
        .ok_or("Could not locate august-mcp binary; build native clients first.")?;

    let mut out = install_client_config(spec, &mcp_path)?;

    if !status.enabled || !status.listening {
        status = state
            .agent_bridge
            .configure(ConfigureOptions {
                enabled: Some(true),
                scope: None,
                rotate: false,
            })
            .await;
    }

    out["bridgeEnabled"] = json!(status.enabled);
    out["bridgeListening"] = json!(status.listening);
    out["mcpPath"] = json!(mcp_path);
    if !status.listening {
        out["message"] = json!(format!(
            "Saved {} MCP config ({}), but the local bridge is not listening yet — toggle Agent access off and on.",
            spec.label,
            spec.config_path.display()
        ));
    }
    Ok(out)
}
