//! All connected servers.

use std::sync::Arc;

use august_core::policy::{is_local_base_url, normalize_provider_url};
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::net::{GuardOptions, GuardedClient};

use super::{
    McpServerConfig, McpServerState, McpStatus, McpTransport, DEFAULT_TIMEOUT_MS,
    MAX_RESPONSE_BYTES,
};
use super::process::command_is_safe;
use super::server::Server;

/// The MCP host: a set of configured servers and their JSON-RPC sessions.
pub struct McpHost {
    servers: Mutex<Vec<(String, Arc<Server>)>>,
}

impl Default for McpHost {
    fn default() -> Self {
        Self::new()
    }
}

impl McpHost {
    /// An empty host.
    pub fn new() -> Self {
        Self {
            servers: Mutex::new(Vec::new()),
        }
    }

    async fn get(&self, id: &str) -> Option<Arc<Server>> {
        self.servers
            .lock()
            .await
            .iter()
            .find(|(key, _)| key == id)
            .map(|(_, server)| Arc::clone(server))
    }

    /// Connect to a server and list its tools. After an `Err` the failed row stays in
    /// [`Self::status`].
    pub async fn connect_server(&self, config: McpServerConfig) -> Result<McpStatus, String> {
        let id = config.id.trim().to_owned();
        let name = config.name.trim().to_owned();
        let transport = config.transport;
        if id.is_empty() || name.is_empty() {
            return Err("MCP server needs an id and a name".to_owned());
        }
        self.disconnect_server(&id).await;
        if transport == McpTransport::Stdio && !command_is_safe(&config.command) {
            return Err(
                "MCP stdio command is empty or contains shell metacharacters".to_owned(),
            );
        }
        let url = if transport == McpTransport::Http {
            normalize_provider_url(&config.url)?
        } else {
            config.url.clone()
        };
        let http = if transport == McpTransport::Http {
            Some(Arc::new(
                GuardedClient::new(GuardOptions {
                    allow_loopback: is_local_base_url(&url),
                    max_body_bytes: MAX_RESPONSE_BYTES,
                    timeout: None,
                    user_agent: None,
                })
                .map_err(|error| error.to_string())?,
            ))
        } else {
            None
        };
        let server = Arc::new(Server::new(
            McpServerConfig {
                id: id.clone(),
                name,
                transport,
                url,
                ..config
            },
            http,
        ));
        self.servers
            .lock()
            .await
            .push((id, Arc::clone(&server)));
        if let Err(error) = server.connect().await {
            let mut inner = server.inner.lock().await;
            inner.status = McpServerState::Error;
            inner.error = Some(error.clone());
            drop(inner);
            server.kill_child().await;
            server.reject_pending(error.clone()).await;
            return Err(error);
        }
        Ok(server.public_status().await)
    }

    /// Disconnect a server, if there is one. Always succeeds.
    pub async fn disconnect_server(&self, id: &str) {
        let removed = {
            let mut servers = self.servers.lock().await;
            servers
                .iter()
                .position(|(key, _)| key == id)
                .map(|index| servers.remove(index).1)
        };
        if let Some(server) = removed {
            server.inner.lock().await.status = McpServerState::Disconnected;
            server
                .reject_pending("MCP server disconnected".to_owned())
                .await;
            server.kill_child().await;
        }
    }

    /// Disconnect every server.
    pub async fn disconnect_all(&self) {
        let ids: Vec<String> = self
            .servers
            .lock()
            .await
            .iter()
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.disconnect_server(&id).await;
        }
    }

    /// Refresh and return a connected server's tool list.
    pub async fn list_tools(&self, id: &str) -> Result<Vec<Value>, String> {
        let Some(server) = self.get(id).await else {
            return Err("MCP server is not connected".to_owned());
        };
        let connected = server.inner.lock().await.status == McpServerState::Connected;
        if !connected {
            return Err("MCP server is not connected".to_owned());
        }
        server.list_tools_pages().await
    }

    /// Call one tool. `timeout_ms` defaults to [`DEFAULT_TIMEOUT_MS`].
    pub async fn call_tool(
        &self,
        id: &str,
        tool_name: &str,
        args: Value,
        timeout_ms: Option<u64>,
    ) -> Result<Value, String> {
        let Some(server) = self.get(id).await else {
            return Err("MCP server is not connected".to_owned());
        };
        let connected = server.inner.lock().await.status == McpServerState::Connected;
        if !connected {
            return Err("MCP server is not connected".to_owned());
        }
        let name = tool_name.trim();
        if name.is_empty() {
            return Err("MCP tool name is required".to_owned());
        }
        let arguments = match args {
            Value::Object(map) => Value::Object(map),
            _ => json!({}),
        };
        server
            .request(
                "tools/call",
                json!({ "name": name, "arguments": arguments }),
                timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS),
            )
            .await
    }

    /// Public status rows, in connection order.
    pub async fn status(&self) -> Vec<McpStatus> {
        let servers: Vec<Arc<Server>> = self
            .servers
            .lock()
            .await
            .iter()
            .map(|(_, server)| Arc::clone(server))
            .collect();
        let mut rows = Vec::with_capacity(servers.len());
        for server in servers {
            rows.push(server.public_status().await);
        }
        rows
    }
}
