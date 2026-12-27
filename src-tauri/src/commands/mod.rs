//! The Tauri command handlers, one module per `TAURI_COMMANDS` group in
//! `src/bridge/tauriBridge.ts`. Every handler returns the same value shape its
//! Electron IPC channel returned, so the renderer sees no difference between
//! the two shells.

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

/// A string field with the JS `String(x || '')` fallback for a missing key.
pub(crate) fn string_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned()
}

/// `config.args.map(String)`: strings pass through, anything else is its JSON
/// text (`null` → `"null"`, matching JS `String(null)`).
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

/// A JSON object of string values (`env`, `headers`); non-strings are dropped
/// the way the JS host's `asObject` use tolerates them.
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

/// The guarded HTTP client the provider and local-model commands share.
/// Loopback is allowed exactly when the target is the trader's own local
/// server, the rule the JS policy applies. The timeout stays with the caller:
/// `august-runtime` arms its own per-phase 300 s guard.
pub(crate) fn guarded_client(base_url: &str) -> Result<GuardedClient, String> {
    GuardedClient::new(GuardOptions {
        allow_loopback: august_core::policy::is_local_base_url(base_url),
        max_body_bytes: 16 * 1024 * 1024,
        timeout: None,
        user_agent: None,
    })
    .map_err(|error| error.to_string())
}
