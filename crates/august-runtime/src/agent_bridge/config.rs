//! The saved settings of the bridge, with its token.

use std::path::Path;

use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::DEFAULT_PORT;

pub(super) const CONFIG_NOTE: &str = "August agent bridge. Clients read url + token from here. Turn it off in August: Settings → Data → Agent access.";

/// The access an agent was granted: `read` sees the desk, `full` may also
/// write, arm and ask August itself.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentScope {
    #[default]
    Read,
    Full,
}

/// The settings from `agent-bridge.json`, with defaults for what is missing.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BridgeConfig {
    pub enabled: bool,
    pub scope: AgentScope,
    pub port: u16,
    pub token: Option<String>,
}

pub(super) fn read_config(path: &Path) -> BridgeConfig {
    let Ok(text) = std::fs::read_to_string(path) else {
        return BridgeConfig::default();
    };
    let Ok(raw) = serde_json::from_str::<Value>(&text) else {
        return BridgeConfig::default();
    };
    BridgeConfig {
        enabled: raw.get("enabled").and_then(Value::as_bool) == Some(true),
        scope: if raw.get("scope").and_then(Value::as_str) == Some("full") {
            AgentScope::Full
        } else {
            AgentScope::Read
        },
        port: raw
            .get("port")
            .and_then(Value::as_u64)
            .filter(|port| *port > 1024 && *port < 65536)
            .map(|port| port as u16)
            .unwrap_or(DEFAULT_PORT),
        token: raw
            .get("token")
            .and_then(Value::as_str)
            .filter(|token| token.len() >= 32)
            .map(ToOwned::to_owned),
    }
}

pub(super) fn random_uuid() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex::encode(bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

pub(super) fn random_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}
