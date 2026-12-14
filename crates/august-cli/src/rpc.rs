//! One bridge call: `POST /rpc {method, params}` with the bearer token and the
//! agent's display name. The desk answers `{ok, result}` or `{ok:false,
//! error}`; a refusal comes back as the desk's own words.

use std::time::Duration;

use serde_json::{json, Value};

use crate::discovery::{find_bridge, Bridge, DiscoveryEnv};
use crate::http::post_json;

pub const DEFAULT_TIMEOUT_MS: u64 = 210_000;

pub fn call_bridge(bridge: &Bridge, method: &str, params: Value, agent: &str, timeout_ms: u64) -> Result<Value, String> {
    let body = json!({ "method": method, "params": params }).to_string();
    let auth = format!("Bearer {}", bridge.token);
    let (status, text) = post_json(
        &bridge.url,
        &[("Authorization", auth.as_str()), ("X-August-Agent", agent)],
        &body,
        Duration::from_millis(timeout_ms.max(1_000)),
    )
    .map_err(|e| format!("could not reach August at {} — is the app open with Agent access on? ({e})", bridge.url))?;
    let parsed: Option<Value> = serde_json::from_str(&text).ok();
    match parsed {
        Some(body) if body.get("ok").and_then(Value::as_bool) == Some(true) => {
            Ok(body.get("result").cloned().unwrap_or(Value::Null))
        }
        Some(body) => Err(body
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("August answered HTTP {status}"))),
        None => Err(format!("August answered HTTP {status}")),
    }
}

/// The live desk as the MCP server and CLI see it. A trait so tests can stand
/// in a closed (or scripted) desk without a socket.
pub trait Desk: Send + Sync {
    fn call(&self, method: &str, params: Value, timeout_ms: u64) -> Result<Value, String>;
    /// The name the activity feed shows (MCP `clientInfo.name`).
    fn set_agent(&self, _agent: &str) {}
}

/// The real desk: discovery runs on every call, so a token rotated in the app
/// is picked up without restarting the client.
pub struct LiveDesk {
    pub env: DiscoveryEnv,
    pub agent: std::sync::RwLock<String>,
}

impl LiveDesk {
    pub fn new(env: DiscoveryEnv, agent: impl Into<String>) -> Self {
        Self { env, agent: std::sync::RwLock::new(agent.into()) }
    }

    pub fn set_agent(&self, agent: impl Into<String>) {
        if let Ok(mut slot) = self.agent.write() {
            *slot = agent.into();
        }
    }
}

impl Desk for LiveDesk {
    fn call(&self, method: &str, params: Value, timeout_ms: u64) -> Result<Value, String> {
        let bridge = find_bridge(&self.env)?;
        let agent = self.agent.read().map(|a| a.clone()).unwrap_or_else(|_| "external agent".into());
        call_bridge(&bridge, method, params, &agent, timeout_ms)
    }

    fn set_agent(&self, agent: &str) {
        LiveDesk::set_agent(self, agent);
    }
}
