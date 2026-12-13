//! Port of `electron/mcpHost.cjs`: the MCP JSON-RPC 2.0 client.
//!
//! Two transports:
//!  - **stdio**: spawn the configured command with no shell, a strict base
//!    environment plus the configured pairs, and newline-delimited JSON-RPC
//!    over stdout. On Windows the child is created with `CREATE_NO_WINDOW`.
//!  - **http**: POST Streamable HTTP through [`GuardedClient`], carrying
//!    `Mcp-Session-Id`, with an incremental byte cap and the same
//!    provider-URL policy as the rest of the wire layer.
//!
//! The surface is [`McpHost::connect_server`], [`McpHost::disconnect_server`],
//! [`McpHost::disconnect_all`], [`McpHost::list_tools`],
//! [`McpHost::call_tool`] and [`McpHost::status`]. Status rows carry no headers
//! or environment values.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use august_core::policy::{is_local_base_url, normalize_provider_url};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::{oneshot, Mutex};
use tokio::time::timeout;

use crate::net::{GuardOptions, GuardedClient, HttpRequest, NetError};

/// Default JSON-RPC request timeout, in milliseconds.
pub const DEFAULT_TIMEOUT_MS: u64 = 20_000;
/// Byte ceiling for one MCP response (stdio buffer or HTTP body).
pub const MAX_RESPONSE_BYTES: usize = 256 * 1024;
/// Maximum `tools/list` pages followed through `nextCursor`.
pub const MAX_TOOL_PAGES: usize = 10;
/// Protocol version offered first.
pub const PRIMARY_PROTOCOL: &str = "2025-03-26";
/// Protocol version offered when the primary one is refused.
pub const FALLBACK_PROTOCOL: &str = "2024-11-05";
/// The client name an MCP server sees during `initialize`.
pub const CLIENT_NAME: &str = "August Trading";

/// The environment keys a stdio MCP child inherits from the host process.
pub const BASE_ENV_KEYS: [&str; 15] = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "windir",
    "COMSPEC",
    "PATHEXT",
    "TEMP",
    "TMP",
    "APPDATA",
    "LOCALAPPDATA",
    "SHELL",
    "TERM",
    "LANG",
    "LC_ALL",
];

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const STDERR_KEEP: usize = 4_000;

/// Which transport an MCP server uses. Anything that is not `http` is stdio,
/// matching the JS `config.transport === 'http' ? 'http' : 'stdio'`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpTransport {
    /// A child process speaking JSON-RPC over stdin/stdout.
    #[default]
    Stdio,
    /// Streamable HTTP.
    Http,
}

impl McpTransport {
    /// Normalise a wire value the way the JS host does.
    pub fn from_wire(value: &str) -> Self {
        if value == "http" {
            Self::Http
        } else {
            Self::Stdio
        }
    }
}

/// The lifecycle state of one configured MCP server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum McpServerState {
    /// The transport is starting and `initialize` is in flight.
    Connecting,
    /// `initialize` and tool discovery succeeded.
    Connected,
    /// A connect attempt or the child failed.
    Error,
    /// Disconnected explicitly or because the child exited.
    Disconnected,
}

/// One MCP server configuration, the Rust counterpart of the loose JS object.
#[derive(Debug, Clone, Default)]
pub struct McpServerConfig {
    /// Stable identifier, trimmed on connect.
    pub id: String,
    /// Display name, trimmed on connect.
    pub name: String,
    /// Transport; `http` only when explicitly set.
    pub transport: McpTransport,
    /// Executable for the stdio transport.
    pub command: String,
    /// Arguments for the stdio transport.
    pub args: Vec<String>,
    /// Extra environment pairs for the stdio transport.
    pub env: BTreeMap<String, String>,
    /// Streamable HTTP endpoint.
    pub url: String,
    /// Extra request headers for the HTTP transport.
    pub headers: BTreeMap<String, String>,
}

/// The public status row for one server. It never carries a header or env value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    /// Server id.
    pub id: String,
    /// Server name.
    pub name: String,
    /// Transport.
    pub transport: McpTransport,
    /// Lifecycle state.
    pub status: McpServerState,
    /// Number of discovered tools.
    pub tool_count: usize,
    /// Negotiated protocol version, once `initialize` succeeded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<String>,
    /// Last error, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Whether a stdio command is non-empty and free of shell metacharacters.
pub fn command_is_safe(command: &str) -> bool {
    let text = command.trim();
    !text.is_empty()
        && !text
            .chars()
            .any(|c| matches!(c, '&' | '|' | ';' | '<' | '>' | '`' | '$'))
}

fn is_env_key(key: &str) -> bool {
    let mut chars = key.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() || first == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Build the child environment: the base keys the host process has, then the
/// configured pairs whose names are valid shell identifiers.
pub fn make_env(configured: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for key in BASE_ENV_KEYS {
        if let Ok(value) = std::env::var(key) {
            out.insert(key.to_owned(), value);
        }
    }
    for (key, value) in configured {
        if is_env_key(key) {
            out.insert(key.clone(), value.clone());
        }
    }
    out
}

// ─── Framing and reply parsing ───────────────────────────────────────────────

/// Newline framing with the JS host's incremental byte ceiling. The ceiling is
/// checked on the accumulated buffer right after a chunk is appended, exactly
/// like `state.stdout.length > MAX_RESPONSE_BYTES`, before lines are drained.
struct LineFramer {
    buffer: Vec<u8>,
    cap: usize,
}

impl LineFramer {
    fn new(cap: usize) -> Self {
        Self {
            buffer: Vec::new(),
            cap,
        }
    }

    /// Append a chunk and return the complete lines it finished. `Err` means
    /// the buffer crossed the cap and the stream must be abandoned.
    fn push(&mut self, chunk: &[u8]) -> Result<Vec<Vec<u8>>, ()> {
        self.buffer.extend_from_slice(chunk);
        if self.buffer.len() > self.cap {
            return Err(());
        }
        let mut lines = Vec::new();
        while let Some(index) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let mut line: Vec<u8> = self.buffer.drain(..=index).collect();
            line.pop();
            lines.push(line);
        }
        Ok(lines)
    }
}

/// JS truthiness for a parsed JSON value.
fn json_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|float| float != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// A JSON-RPC id as a `u64`, accepting an integral float the way JS number
/// equality does (`1.0 === 1`).
fn id_as_u64(value: &Value) -> Option<u64> {
    if let Some(id) = value.as_u64() {
        return Some(id);
    }
    let number = value.as_f64()?;
    if number >= 0.0 && number.fract() == 0.0 && number <= u64::MAX as f64 {
        Some(number as u64)
    } else {
        None
    }
}

/// Port of `parseRpcBody`: a plain JSON body as-is, or the first SSE `data:`
/// event whose JSON-RPC id matches. Empty and `[DONE]` events are skipped.
fn parse_rpc_body(text: &str, content_type: &str, id: u64) -> Option<Value> {
    if text.trim().is_empty() {
        return None;
    }
    if content_type.to_ascii_lowercase().contains("text/event-stream") {
        let normalized = text.replace("\r\n", "\n");
        for block in normalized.split("\n\n") {
            let data = block
                .split('\n')
                .filter_map(|line| line.strip_prefix("data:"))
                .map(str::trim_start)
                .collect::<Vec<_>>()
                .join("\n");
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            if let Ok(message) = serde_json::from_str::<Value>(data) {
                if json_truthy(&message)
                    && message.get("id").and_then(id_as_u64) == Some(id)
                {
                    return Some(message);
                }
            }
        }
        return None;
    }
    let parsed = serde_json::from_str::<Value>(text).ok()?;
    if json_truthy(&parsed) {
        Some(parsed)
    } else {
        None
    }
}

/// Port of `handleMessage`'s error text.
fn rpc_error_text(error: &Value) -> String {
    if let Some(message) = error.get("message").and_then(Value::as_str) {
        if !message.is_empty() {
            return message.to_owned();
        }
    }
    let code = match error.get("code") {
        Some(Value::String(code)) => code.clone(),
        Some(Value::Number(code)) => code.to_string(),
        _ => String::new(),
    };
    format!("MCP error {code}").trim().to_owned()
}

fn request_duration(timeout_ms: u64) -> Duration {
    Duration::from_millis(timeout_ms.max(1_000))
}

fn timeout_message(method: &str, timeout_ms: u64) -> String {
    let seconds = (timeout_ms as f64 / 1_000.0).round() as u64;
    format!("{method} timed out after {seconds}s")
}

fn map_net_error(error: NetError) -> String {
    match error {
        NetError::BodyTooLarge(_) => format!("MCP response exceeded {MAX_RESPONSE_BYTES} bytes"),
        other => other.to_string(),
    }
}

/// Follow `tools/list` cursors for at most [`MAX_TOOL_PAGES`] pages.
async fn collect_tool_pages<F, Fut>(mut page: F) -> Result<Vec<Value>, String>
where
    F: FnMut(Option<String>) -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    let mut tools = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..MAX_TOOL_PAGES {
        let result = page(cursor.clone()).await?;
        if let Some(rows) = result.get("tools").and_then(Value::as_array) {
            tools.extend(rows.iter().cloned());
        }
        cursor = result
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    Ok(tools)
}

/// Await one pending reply, honouring the JS timeout semantics: the wait is at
/// least one second, and a timeout removes the pending entry.
async fn await_reply(
    pending: &Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    id: u64,
    receiver: oneshot::Receiver<Result<Value, String>>,
    method: &str,
    timeout_ms: u64,
) -> Result<Value, String> {
    match timeout(request_duration(timeout_ms), receiver).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("MCP reply channel closed".to_owned()),
        Err(_) => {
            pending.lock().await.remove(&id);
            Err(timeout_message(method, timeout_ms))
        }
    }
}

// ─── Per-server state ───────────────────────────────────────────────────────

struct Inner {
    status: McpServerState,
    tools: Vec<Value>,
    session_id: Option<String>,
    protocol_version: Option<String>,
    error: Option<String>,
}

struct Server {
    config: McpServerConfig,
    inner: Mutex<Inner>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    next_id: AtomicU64,
    stdin: Mutex<Option<ChildStdin>>,
    kill: Mutex<Option<oneshot::Sender<()>>>,
    http: Option<Arc<GuardedClient>>,
    stderr: Mutex<String>,
}

impl Server {
    fn new(config: McpServerConfig, http: Option<Arc<GuardedClient>>) -> Self {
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

    async fn public_status(&self) -> McpStatus {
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

    async fn reject_pending(&self, error: String) {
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

    async fn dispatch_message(&self, message: Value) {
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

    async fn request(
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

    async fn list_tools_pages(self: &Arc<Self>) -> Result<Vec<Value>, String> {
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

    async fn connect(self: &Arc<Self>) -> Result<(), String> {
        if self.config.transport == McpTransport::Stdio {
            self.spawn_stdio().await?;
        }
        self.initialize().await?;
        self.inner.lock().await.status = McpServerState::Connected;
        self.list_tools_pages().await?;
        Ok(())
    }

    async fn kill_child(&self) {
        drop(self.stdin.lock().await.take());
        if let Some(kill) = self.kill.lock().await.take() {
            let _ = kill.send(());
        }
    }

    async fn on_child_exit(&self, code: Option<i32>) {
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

    async fn on_stdout_cap(&self) {
        self.inner.lock().await.error =
            Some("MCP stdio output exceeded the response cap".to_owned());
        self.kill_child().await;
    }
}

// ─── Background tasks ────────────────────────────────────────────────────────

async fn read_stdout(server: Arc<Server>, mut stdout: ChildStdout) {
    let mut framer = LineFramer::new(MAX_RESPONSE_BYTES);
    let mut chunk = [0u8; 8_192];
    loop {
        match stdout.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(read) => match framer.push(&chunk[..read]) {
                Ok(lines) => {
                    for line in lines {
                        if line.iter().all(u8::is_ascii_whitespace) {
                            continue;
                        }
                        if let Ok(message) = serde_json::from_slice::<Value>(&line) {
                            server.dispatch_message(message).await;
                        }
                    }
                }
                Err(()) => {
                    server.on_stdout_cap().await;
                    return;
                }
            },
        }
    }
}

async fn read_stderr(server: Arc<Server>, mut stderr: ChildStderr) {
    let mut chunk = [0u8; 4_096];
    loop {
        match stderr.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                let text = String::from_utf8_lossy(&chunk[..read]);
                let mut stored = server.stderr.lock().await;
                stored.push_str(&text);
                if stored.chars().count() > STDERR_KEEP {
                    let kept: String = stored
                        .chars()
                        .rev()
                        .take(STDERR_KEEP)
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect();
                    *stored = kept;
                }
            }
        }
    }
}

async fn watch_child(server: Arc<Server>, mut child: Child, kill: oneshot::Receiver<()>) {
    enum Stop {
        Exited(std::io::Result<std::process::ExitStatus>),
        Killed,
    }
    let stop = tokio::select! {
        status = child.wait() => Stop::Exited(status),
        _ = kill => Stop::Killed,
    };
    let status = match stop {
        Stop::Exited(status) => status.ok(),
        Stop::Killed => {
            let _ = child.start_kill();
            child.wait().await.ok()
        }
    };
    let code = status.and_then(|status| status.code());
    server.on_child_exit(code).await;
}

// ─── Host ───────────────────────────────────────────────────────────────────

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

    /// Connect (or reconnect) one server and discover its tools. `Err` carries
    /// the JS host's `error` string; the failed row stays in [`Self::status`].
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

    /// Disconnect one server if it exists. Always succeeds, like the JS
    /// `{ ok: true }`.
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

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::http::StatusCode;
    use axum::response::{IntoResponse, Response};
    use axum::routing::post;
    use axum::{Json, Router};
    use tokio::net::TcpListener;

    use super::*;

    #[test]
    fn command_safety_matches_the_js_check() {
        assert!(command_is_safe("node"));
        assert!(command_is_safe("  npx server.js  "));
        assert!(!command_is_safe(""));
        assert!(!command_is_safe("   "));
        for command in ["a & b", "a|b", "a;b", "a<b", "a>b", "`x`", "$HOME"] {
            assert!(!command_is_safe(command), "{command}");
        }
    }

    #[test]
    fn make_env_keeps_base_keys_and_valid_configured_pairs() {
        let configured = BTreeMap::from([
            ("FOO".to_owned(), "bar".to_owned()),
            ("OK_2".to_owned(), "yes".to_owned()),
            ("1BAD".to_owned(), "no".to_owned()),
            ("has-dash".to_owned(), "no".to_owned()),
        ]);
        let env = make_env(&configured);
        assert_eq!(env.get("FOO").map(String::as_str), Some("bar"));
        assert_eq!(env.get("OK_2").map(String::as_str), Some("yes"));
        assert!(!env.contains_key("1BAD"));
        assert!(!env.contains_key("has-dash"));
        if std::env::var("PATH").is_ok() {
            assert!(env.contains_key("PATH"));
        }
    }

    #[test]
    fn line_framer_holds_partial_lines() {
        let mut framer = LineFramer::new(1_024);
        assert!(framer.push(br#"{"a":"#).unwrap().is_empty());
        let lines = framer.push(b"1}\n{\"b\":2}\npartial").unwrap();
        assert_eq!(
            lines,
            vec![br#"{"a":1}"#.to_vec(), br#"{"b":2}"#.to_vec()]
        );
        let lines = framer.push(b" tail\n").unwrap();
        assert_eq!(lines, vec![b"partial tail".to_vec()]);
    }

    #[test]
    fn line_framer_enforces_the_incremental_cap() {
        let mut framer = LineFramer::new(4);
        assert!(framer.push(b"1234").is_ok());
        assert!(framer.push(b"5").is_err());
        let mut framer = LineFramer::new(4);
        assert!(framer.push(b"1234\n").is_err());
    }

    #[test]
    fn parses_plain_json_replies() {
        let text = r#"{"jsonrpc":"2.0","id":1,"result":{"ok":true}}"#;
        let parsed = parse_rpc_body(text, "application/json", 1).unwrap();
        assert_eq!(parsed["result"]["ok"], true);
        assert!(parse_rpc_body("null", "application/json", 1).is_none());
        assert!(parse_rpc_body("   ", "application/json", 1).is_none());
        assert!(parse_rpc_body("not json", "application/json", 1).is_none());
    }

    #[test]
    fn parses_sse_replies_only_for_the_matching_id() {
        let text = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"n\":2}}\n\ndata: [DONE]\n\n";
        assert!(parse_rpc_body(text, "text/event-stream; charset=utf-8", 1).is_none());
        let parsed = parse_rpc_body(text, "text/event-stream", 2).unwrap();
        assert_eq!(parsed["result"]["n"], 2);
        assert!(parse_rpc_body("data: not json\n\n", "text/event-stream", 2).is_none());
    }

    #[test]
    fn net_body_cap_maps_to_the_mcp_message() {
        assert_eq!(
            map_net_error(NetError::BodyTooLarge(MAX_RESPONSE_BYTES)),
            format!("MCP response exceeded {MAX_RESPONSE_BYTES} bytes")
        );
    }

    #[test]
    fn timeout_messages_round_to_seconds() {
        assert_eq!(
            timeout_message("tools/call", 1_500),
            "tools/call timed out after 2s"
        );
        assert_eq!(
            timeout_message("initialize", DEFAULT_TIMEOUT_MS),
            "initialize timed out after 20s"
        );
        assert_eq!(request_duration(10), Duration::from_millis(1_000));
        assert_eq!(request_duration(1_500), Duration::from_millis(1_500));
    }

    #[tokio::test(start_paused = true)]
    async fn request_times_out_and_drops_the_pending_entry() {
        let pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>> =
            Mutex::new(HashMap::new());
        let (sender, receiver) = oneshot::channel();
        pending.lock().await.insert(7, sender);
        let error = await_reply(
            &pending,
            7,
            receiver,
            "initialize",
            DEFAULT_TIMEOUT_MS,
        )
        .await
        .unwrap_err();
        assert_eq!(error, "initialize timed out after 20s");
        assert!(pending.lock().await.is_empty());
    }

    #[tokio::test]
    async fn tool_pagination_follows_cursors() {
        let calls = Arc::new(AtomicUsize::new(0));
        let tools = collect_tool_pages(|cursor| {
            let calls = Arc::clone(&calls);
            async move {
                let page = calls.fetch_add(1, Ordering::SeqCst);
                Ok(match (page, cursor.as_deref()) {
                    (0, None) => {
                        json!({"tools":[{"name":"a"},{"name":"b"}], "nextCursor":"page-2"})
                    }
                    (1, Some("page-2")) => json!({"tools":[{"name":"c"}]}),
                    _ => json!({"tools":[], "nextCursor":"unexpected"}),
                })
            }
        })
        .await
        .unwrap();
        assert_eq!(tools.len(), 3);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn tool_pagination_stops_at_the_page_cap() {
        let calls = Arc::new(AtomicUsize::new(0));
        let tools = collect_tool_pages(|_| {
            let calls = Arc::clone(&calls);
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(json!({"tools":[], "nextCursor":"more"}))
            }
        })
        .await
        .unwrap();
        assert!(tools.is_empty());
        assert_eq!(calls.load(Ordering::SeqCst), MAX_TOOL_PAGES);
    }

    async fn mcp_handler(Json(message): Json<Value>) -> Response {
        let id = message.get("id").cloned();
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("");
        match method {
            "initialize" => Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": PRIMARY_PROTOCOL,
                    "capabilities": {},
                    "serverInfo": {"name": "test", "version": "1"},
                },
            }))
            .into_response(),
            "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
            "tools/list" => {
                let cursor = message.pointer("/params/cursor").and_then(Value::as_str);
                let body = match cursor {
                    None => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "tools": [{"name": "ping"}, {"name": "echo"}],
                            "nextCursor": "page-2",
                        },
                    }),
                    Some("page-2") => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {"tools": [{"name": "status"}]},
                    }),
                    Some(_) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {"tools": []},
                    }),
                };
                Json(body).into_response()
            }
            "tools/call" => {
                let name = message
                    .pointer("/params/name")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let arguments = message
                    .pointer("/params/arguments")
                    .cloned()
                    .unwrap_or(Value::Null);
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{"type": "text", "text": format!("called {name}")}],
                        "echo": arguments,
                    },
                }))
                .into_response()
            }
            _ => Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {"code": -32601, "message": "method not found"},
            }))
            .into_response(),
        }
    }

    async fn fail_handler() -> StatusCode {
        StatusCode::INTERNAL_SERVER_ERROR
    }

    async fn spawn_mcp_server() -> std::net::SocketAddr {
        let app = Router::new()
            .route("/mcp", post(mcp_handler))
            .route("/fail", post(fail_handler));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        addr
    }

    fn http_config(addr: std::net::SocketAddr, path: &str) -> McpServerConfig {
        McpServerConfig {
            id: "srv".to_owned(),
            name: "Test server".to_owned(),
            transport: McpTransport::Http,
            url: format!("http://{addr}{path}"),
            ..McpServerConfig::default()
        }
    }

    #[tokio::test]
    async fn http_round_trip_through_axum() {
        let addr = spawn_mcp_server().await;
        let host = McpHost::new();
        let status = host.connect_server(http_config(addr, "/mcp")).await.unwrap();
        assert_eq!(status.status, McpServerState::Connected);
        assert_eq!(status.tool_count, 3);
        assert_eq!(
            status.protocol_version.as_deref(),
            Some(PRIMARY_PROTOCOL)
        );
        assert_eq!(host.list_tools("srv").await.unwrap().len(), 3);
        let result = host
            .call_tool("srv", "echo", json!({"x": 1}), None)
            .await
            .unwrap();
        assert_eq!(result["echo"]["x"], 1);
        let rows = host.status().await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].tool_count, 3);
        host.disconnect_server("srv").await;
        assert!(host.status().await.is_empty());
    }

    #[tokio::test]
    async fn http_status_errors_are_reported() {
        let addr = spawn_mcp_server().await;
        let host = McpHost::new();
        let error = host
            .connect_server(http_config(addr, "/fail"))
            .await
            .unwrap_err();
        assert_eq!(error, "MCP HTTP 500");
        let rows = host.status().await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, McpServerState::Error);
        assert_eq!(rows[0].error.as_deref(), Some("MCP HTTP 500"));
    }

    #[tokio::test]
    async fn stdio_command_safety_is_enforced_before_connecting() {
        let host = McpHost::new();
        let error = host
            .connect_server(McpServerConfig {
                id: "x".to_owned(),
                name: "X".to_owned(),
                command: "node & evil".to_owned(),
                ..McpServerConfig::default()
            })
            .await
            .unwrap_err();
        assert_eq!(
            error,
            "MCP stdio command is empty or contains shell metacharacters"
        );
        assert!(host.status().await.is_empty());
    }

    #[tokio::test]
    async fn call_tool_requires_a_connected_server() {
        let host = McpHost::new();
        assert_eq!(
            host.call_tool("missing", "ping", json!({}), None)
                .await
                .unwrap_err(),
            "MCP server is not connected"
        );
    }
}
