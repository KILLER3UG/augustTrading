//! The commands the window can call, one file per group of `TAURI_COMMANDS` in
//! `src/bridge/tauriBridge.ts`.

use std::collections::BTreeMap;

use august_runtime::net::{GuardOptions, GuardedClient};
use serde_json::Value;

pub mod agent_bridge;
pub mod app;
pub mod cli_provider;
pub mod crypto;
pub mod exchange;
pub mod local_models;
pub mod mcp;
pub mod mcp_connect;
pub mod notify;
pub mod paper_desk;
pub mod provider;
pub mod quant;
pub mod repo;
pub mod store;
pub mod update;
pub mod window;

/// A text field, empty when it is missing.
pub(crate) fn string_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned()
}

/// The list as texts. A value that is not a text becomes its JSON.
pub(crate) fn string_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| match item {
                    Value::String(text) => text.clone(),
                    other => other.to_string(),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The texts of a JSON object (`env`, `headers`). Other values are dropped.
pub(crate) fn string_map(value: Option<&Value>) -> BTreeMap<String, String> {
    value
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(key, item)| item.as_str().map(|text| (key.clone(), text.to_owned())))
                .collect()
        })
        .unwrap_or_default()
}

/// The HTTP client for provider and local-model commands. A local address is allowed only when the
/// target is the trader's own server. The caller sets the timeout.
pub(crate) fn guarded_client(base_url: &str) -> Result<GuardedClient, String> {
    GuardedClient::new(GuardOptions {
        allow_loopback: august_core::policy::is_local_base_url(base_url),
        max_body_bytes: 16 * 1024 * 1024,
        timeout: None,
        user_agent: None,
    })
    .map_err(|error| error.to_string())
}
