//! The apps that keep `mcpServers` in a JSON file.

use serde_json::{json, Map, Value};

use super::{mcp_command_entry, strip_utf8_bom};

pub(super) fn is_json_connected_str(raw: &str) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(strip_utf8_bom(raw)) else { return false };
    val.get("mcpServers")
        .and_then(Value::as_object)
        .is_some_and(|servers| servers.contains_key("august"))
}

/// Add August to a JSON config. Everything else stays, also extra fields on `mcpServers.august`.
pub(super) fn merge_json_mcp_config(existing: Option<&str>, mcp_path: &str) -> Result<String, String> {
    let mut root: Value = match existing.map(strip_utf8_bom).map(str::trim).filter(|s| !s.is_empty()) {
        Some(text) => serde_json::from_str(text)
            .map_err(|e| format!("existing JSON config is invalid (refusing to overwrite): {e}"))?,
        None => Value::Object(Map::new()),
    };
    let obj = root
        .as_object_mut()
        .ok_or("existing JSON config root is not an object (refusing to overwrite)")?;
    let servers = obj
        .entry("mcpServers")
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or("existing \"mcpServers\" field is not an object (refusing to overwrite)")?;

    let (cmd, args) = mcp_command_entry(mcp_path);
    match servers.get_mut("august") {
        Some(Value::Object(existing_entry)) => {
            existing_entry.insert("command".to_owned(), json!(cmd));
            existing_entry.insert("args".to_owned(), json!(args));
        }
        _ => {
            servers.insert(
                "august".to_owned(),
                json!({
                    "command": cmd,
                    "args": args,
                }),
            );
        }
    }

    serde_json::to_string_pretty(&root)
        .map(|s| format!("{s}\n"))
        .map_err(|e| e.to_string())
}
