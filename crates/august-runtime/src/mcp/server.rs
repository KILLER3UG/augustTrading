//! One connected server: its requests, its state and its two ways to talk (stdio and HTTP).

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, CONTENT_TYPE};
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use tokio::process::{ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};
use tokio::time::timeout;

use crate::net::{GuardedClient, HttpRequest};

use super::{
    McpServerConfig, McpServerState, McpStatus, McpTransport, CLIENT_NAME, DEFAULT_TIMEOUT_MS,
    FALLBACK_PROTOCOL, PRIMARY_PROTOCOL,
};
use super::process::{make_env, read_stderr, read_stdout, watch_child};
use super::wire::{
    await_reply, collect_tool_pages, id_as_u64, json_truthy, map_net_error, parse_rpc_body,
    request_duration, rpc_error_text, timeout_message,
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(super) struct Inner {
    pub status: McpServerState,
    pub tools: Vec<Value>,
    pub session_id: Option<String>,
    pub protocol_version: Option<String>,
    pub error: Option<String>,
}

pub(super) struct Server {
    pub config: McpServerConfig,
    pub inner: Mutex<Inner>,
    pub pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    pub next_id: AtomicU64,
    pub stdin: Mutex<Option<ChildStdin>>,
    pub kill: Mutex<Option<oneshot::Sender<()>>>,
    pub http: Option<Arc<GuardedClient>>,
    pub stderr: Mutex<String>,
}

impl Server {
    pub(super) fn new(config: McpServerConfig, http: Option<Arc<GuardedClient>>) -> Self {
        Self {
            config,
            inner: Mutex::new(Inner {
                status: McpServerState::Connecting,
                tools: Vec::new(),
                session_id: None,
                protocol_version: None,
                error: None,
            }),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(0),
            stdin: Mutex::new(None),
            kill: Mutex::new(None),
            http,
            stderr: Mutex::new(String::new()),
        }
    }

    pub(super) async fn public_status(&self) -> McpStatus {
        let inner = self.inner.lock().await;
        McpStatus {
            id: self.config.id.clone(),
            name: self.config.name.clone(),
            transport: self.config.transport,
            status: inner.status,
            tool_count: inner.tools.len(),
            protocol_version: inner.protocol_version.clone(),
            error: inner.error.clone().filter(|error| !error.is_empty()),
        }
    }

    pub(super) async fn reject_pending(&self, error: String) {
        let mut pending = self.pending.lock().await;
        for (_, sender) in pending.drain() {
            let _ = sender.send(Err(error.clone()));
        }
    }

    async fn reject_pending_id(&self, id: u64, error: String) {
        if let Some(sender) = self.pending.lock().await.remove(&id) {
            let _ = sender.send(Err(error));
        }
    }

    pub(super) async fn dispatch_message(&self, message: Value) {
        if !message.is_object() {
            return;
        }
        let Some(id) = message.get("id") else {
            return;
        };
        let Some(id) = id_as_u64(id) else {
            return;
        };
        let Some(sender) = self.pending.lock().await.remove(&id) else {
            return;
        };
        match message.get("error") {
            Some(error) if json_truthy(error) => {
                let _ = sender.send(Err(rpc_error_text(error)));
            }
            _ => {
                let result = message.get("result").cloned().unwrap_or(Value::Null);
                let _ = sender.send(Ok(result));
            }
        }
    }

    async fn write_line(&self, message: &Value) -> Result<(), String> {
        let mut line = serde_json::to_string(message).map_err(|error| error.to_string())?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        let Some(stdin) = stdin.as_mut() else {
            return Err("MCP server is not connected".to_owned());
        };
        stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|error| error.to_string())?;
        stdin.flush().await.map_err(|error| error.to_string())
    }

    pub(super) async fn request(
        self: &Arc<Self>,
        method: &str,
        params: Value,
        timeout_ms: u64,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let params = if params.is_null() { json!({}) } else { params };
        let message = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let (sender, receiver) = oneshot::channel();
        self.pending.lock().await.insert(id, sender);
        match self.config.transport {
            McpTransport::Stdio => {
                if let Err(error) = self.write_line(&message).await {
                    self.pending.lock().await.remove(&id);
                    return Err(error);
                }
            }
            McpTransport::Http => {
                let server = Arc::clone(self);
                tokio::spawn(async move {
                    if let Err(error) = server.post_http(&message, timeout_ms).await {
                        server.reject_pending_id(id, error).await;
                    }
                });
            }
        }
        await_reply(&self.pending, id, receiver, method, timeout_ms).await
    }

    async fn notify(self: &Arc<Self>, method: &str, params: Value) {
        let message = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        match self.config.transport {
            McpTransport::Stdio => {
                let _ = self.write_line(&message).await;
            }
            McpTransport::Http => {
                let server = Arc::clone(self);
                tokio::spawn(async move {
                    let _ = server.post_http(&message, DEFAULT_TIMEOUT_MS).await;
                });
            }
        }
    }

    async fn post_http(&self, message: &Value, timeout_ms: u64) -> Result<(), String> {
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("MCP request");
        match timeout(
            request_duration(timeout_ms),
            self.post_http_inner(message),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => Err(timeout_message(method, timeout_ms)),
        }
    }

    async fn post_http_inner(&self, message: &Value) -> Result<(), String> {
        let Some(client) = self.http.as_ref() else {
            return Err("HTTP MCP requires a fetch implementation".to_owned());
        };
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("application/json, text/event-stream"),
        );
        for (name, value) in &self.config.headers {
            if value.is_empty() {
                continue;
            }
            let header_name = HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| format!("Invalid MCP header name: {name}"))?;
            let header_value = HeaderValue::from_str(value)
                .map_err(|_| format!("Invalid MCP header value for {name}"))?;
            headers.insert(header_name, header_value);
        }
        if let Some(session) = self.inner.lock().await.session_id.clone() {
            let value = HeaderValue::from_str(&session)
                .map_err(|_| "Invalid MCP session id".to_owned())?;
            headers.insert(HeaderName::from_static("mcp-session-id"), value);
        }
        let body = serde_json::to_vec(message).map_err(|error| error.to_string())?;
        let mut request = HttpRequest::post(self.config.url.clone(), body);
        request.headers = headers;
        let response = client.stream(request).await.map_err(map_net_error)?;
        if let Some(session) = response
            .headers()
            .get("mcp-session-id")
            .and_then(|value| value.to_str().ok())
        {
            self.inner.lock().await.session_id = Some(session.to_owned());
        }
        let status = response.status();
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let Some(id) = message.get("id").and_then(id_as_u64) else {
            let _ = response.text().await;
            return Ok(());
        };
        let text = response.text().await.map_err(map_net_error)?;
        if !status.is_success() {
            return Err(format!("MCP HTTP {}", status.as_u16()));
        }
        let Some(parsed) = parse_rpc_body(&text, &content_type, id) else {
            return Err("MCP HTTP response carried no matching JSON-RPC reply".to_owned());
        };
        self.dispatch_message(parsed).await;
        Ok(())
    }

    async fn initialize(self: &Arc<Self>) -> Result<(), String> {
        for protocol in [PRIMARY_PROTOCOL, FALLBACK_PROTOCOL] {
            let params = json!({
                "protocolVersion": protocol,
                "capabilities": {},
                "clientInfo": {
                    "name": CLIENT_NAME,
                    "version": env!("CARGO_PKG_VERSION"),
                },
            });
            match self
                .request("initialize", params, DEFAULT_TIMEOUT_MS)
                .await
            {
                Ok(result) => {
                    let negotiated = result
                        .get("protocolVersion")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let version = if negotiated.is_empty() {
                        protocol
                    } else {
                        negotiated
                    };
                    self.inner.lock().await.protocol_version = Some(version.to_owned());
                    self.notify("notifications/initialized", json!({})).await;
                    return Ok(());
                }
                Err(error) => {
                    if protocol == PRIMARY_PROTOCOL {
                        continue;
                    }
                    return Err(error);
                }
            }
        }
        Ok(())
    }

    pub(super) async fn list_tools_pages(self: &Arc<Self>) -> Result<Vec<Value>, String> {
        let server = Arc::clone(self);
        let tools = collect_tool_pages(move |cursor| {
            let server = Arc::clone(&server);
            async move {
                let params = match cursor {
                    Some(cursor) => json!({ "cursor": cursor }),
                    None => json!({}),
                };
                server
                    .request("tools/list", params, DEFAULT_TIMEOUT_MS)
                    .await
            }
        })
        .await?;
        self.inner.lock().await.tools = tools.clone();
        Ok(tools)
    }

    async fn spawn_stdio(self: &Arc<Self>) -> Result<(), String> {
        let mut command = Command::new(&self.config.command);
        command.args(&self.config.args);
        command.env_clear();
        for (key, value) in make_env(&self.config.env) {
            command.env(key, value);
        }
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        command.creation_flags(CREATE_NO_WINDOW);
        let mut child = command.spawn().map_err(|error| error.to_string())?;
        *self.stdin.lock().await = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (kill_sender, kill_receiver) = oneshot::channel();
        *self.kill.lock().await = Some(kill_sender);
        if let Some(stdout) = stdout {
            tokio::spawn(read_stdout(Arc::clone(self), stdout));
        }
        if let Some(stderr) = stderr {
            tokio::spawn(read_stderr(Arc::clone(self), stderr));
        }
        tokio::spawn(watch_child(Arc::clone(self), child, kill_receiver));
        Ok(())
    }

    pub(super) async fn connect(self: &Arc<Self>) -> Result<(), String> {
        if self.config.transport == McpTransport::Stdio {
            self.spawn_stdio().await?;
        }
        self.initialize().await?;
        self.inner.lock().await.status = McpServerState::Connected;
        self.list_tools_pages().await?;
        Ok(())
    }

    pub(super) async fn kill_child(&self) {
        drop(self.stdin.lock().await.take());
        if let Some(kill) = self.kill.lock().await.take() {
            let _ = kill.send(());
        }
    }

    pub(super) async fn on_child_exit(&self, code: Option<i32>) {
        let mut inner = self.inner.lock().await;
        if inner.status == McpServerState::Connected {
            inner.status = McpServerState::Disconnected;
            inner.error = Some(match code {
                Some(code) => format!("MCP server exited ({code})"),
                None => "MCP server exited".to_owned(),
            });
        }
        let error = inner
            .error
            .clone()
            .unwrap_or_else(|| "MCP server exited".to_owned());
        drop(inner);
        self.reject_pending(error).await;
    }

    pub(super) async fn on_stdout_cap(&self) {
        self.inner.lock().await.error =
            Some("MCP stdio output exceeded the response cap".to_owned());
        self.kill_child().await;
    }
}
