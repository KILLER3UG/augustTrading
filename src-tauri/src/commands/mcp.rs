//! `mcp:*` → `mcp_*`. The host and its JSON-RPC sessions live in
//! `august_runtime::mcp`; these handlers translate the bridge payloads and
//! wrap results in the `{ok, ...}` envelopes `electron/mcpHost.cjs` returned.

use serde_json::{json, Value};
use tauri::State;

use august_runtime::mcp::{McpServerConfig, McpTransport};

use crate::state::AppState;

use super::{string_field, string_list, string_map};

fn server_config(value: &Value) -> McpServerConfig {
    McpServerConfig {
        id: string_field(value, "id"),
        name: string_field(value, "name"),
        transport: McpTransport::from_wire(&string_field(value, "transport")),
        command: string_field(value, "command"),
        args: string_list(value.get("args")),
        env: string_map(value.get("env")),
        url: string_field(value, "url"),
        headers: string_map(value.get("headers")),
    }
}

/// `{ok:true, status}` or `{ok:false, error}`.
#[tauri::command]
pub async fn mcp_connect(state: State<'_, AppState>, config: Value) -> Result<Value, String> {
    Ok(match state.mcp.connect_server(server_config(&config)).await {
        Ok(status) => json!({ "ok": true, "status": status }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

/// Always `{ok:true}`, like the JS host.
#[tauri::command]
pub async fn mcp_disconnect(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    state.mcp.disconnect_server(&id).await;
    Ok(json!({ "ok": true }))
}

/// `{ok:true, tools}` or `{ok:false, error}`.
#[tauri::command]
pub async fn mcp_list_tools(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    Ok(match state.mcp.list_tools(&id).await {
        Ok(tools) => json!({ "ok": true, "tools": tools }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

/// `{ok:true, result}` or `{ok:false, error}`.
#[tauri::command]
pub async fn mcp_call_tool(
    state: State<'_, AppState>,
    server_id: String,
    tool_name: String,
    args: Value,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    Ok(match state
        .mcp
        .call_tool(&server_id, &tool_name, args, timeout_ms)
        .await
    {
        Ok(result) => json!({ "ok": true, "result": result }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

/// The public status rows, never a header or env value.
#[tauri::command]
pub async fn mcp_status(state: State<'_, AppState>) -> Result<Value, String> {
    serde_json::to_value(state.mcp.status().await).map_err(|error| error.to_string())
}
