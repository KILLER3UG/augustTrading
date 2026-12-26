//! Port of `electron/agentBridge.cjs`: the loopback HTTP endpoint an external
//! agent uses to reach the desk.
//!
//! The endpoint exists only while the trader has "Agent access" switched on.
//! It binds 127.0.0.1, accepts a POST to `/rpc` with a bearer token, refuses a
//! browser `Origin`, a foreign `Host` and a non-loopback peer, caps the body at
//! 1 MiB and the in-flight requests at 8, and forwards each authenticated
//! request to the desk host, correlating the answer by request id.

use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::Router;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot, Mutex, OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinHandle;

pub const DEFAULT_PORT: u16 = 47_821;
const PORT_TRIES: u16 = 10;
const MAX_BODY: usize = 1024 * 1024;
const MAX_IN_FLIGHT: usize = 8;
const ASK_TIMEOUT: Duration = Duration::from_secs(200);
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
/// The signal skill outside agents load (`agentClient/skills/august-signal`):
/// installed beside the client so the settings card can point at it.
pub const SIGNAL_SKILL_FILE: &str = "skills/august-signal/SKILL.md";

/// The native client binaries (`crates/august-cli`), named for this platform.
pub fn native_client_files() -> [String; 2] {
    let suffix = std::env::consts::EXE_SUFFIX;
    [format!("august-mcp{suffix}"), format!("august-cli{suffix}")]
}

/// The native client pair a connect command runs from `dir`, when both binaries
/// are present. Returns `(mcp, cli)`.
pub fn preferred_client_paths(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let [mcp, cli] = native_client_files();
    let (native_mcp, native_cli) = (dir.join(mcp), dir.join(cli));
    (native_mcp.is_file() && native_cli.is_file()).then_some((native_mcp, native_cli))
}

/// The first directory among `candidates` that holds the NATIVE pair.
pub fn first_native_client(candidates: impl IntoIterator<Item = PathBuf>) -> Option<(PathBuf, PathBuf)> {
    let [mcp, cli] = native_client_files();
    candidates.into_iter().find_map(|dir| {
        let (m, c) = (dir.join(&mcp), dir.join(&cli));
        (m.is_file() && c.is_file()).then_some((m, c))
    })
}
const CONFIG_NOTE: &str = "August agent bridge. Clients read url + token from here. Turn it off in August: Settings → Data → Agent access.";

/// The access an agent was granted: `read` sees the desk, `full` may also
/// write, arm and ask August itself.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentScope {
    #[default]
    Read,
    Full,
}

/// The stored bridge settings (`agent-bridge.json`), normalised the way the JS
/// `readConfig` normalises them.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BridgeConfig {
    pub enabled: bool,
    pub scope: AgentScope,
    pub port: u16,
    pub token: Option<String>,
}

/// One forwarded request: what the desk host receives, with the scope stamped
/// from the config file (the agent cannot ask for more).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgeRequest {
    pub id: String,
    pub method: String,
    pub params: Value,
    pub agent: String,
    pub scope: AgentScope,
}

/// What the settings surface shows about the bridge.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatus {
    pub enabled: bool,
    pub scope: AgentScope,
    pub listening: bool,
    pub url: Option<String>,
    pub config_path: String,
    pub mcp_path: Option<String>,
    pub cli_path: Option<String>,
    pub error: Option<String>,
}

/// What `configure` may change. Absent fields keep their stored value.
#[derive(Debug, Clone, Default)]
pub struct ConfigureOptions {
    pub enabled: Option<bool>,
    pub scope: Option<AgentScope>,
    pub rotate: bool,
}

/// The desk side of the bridge: the app window that answers forwarded
/// requests. `send_request` hands a request to the UI, which answers through
/// [`AgentBridge::respond`].
pub trait BridgeHost: Send + Sync {
    fn is_ready(&self) -> bool;
    fn send_request(&self, request: BridgeRequest);
}

/// A host backed by an unbounded channel, for a shell that pumps requests to
/// the frontend on its own task.
pub struct ChannelHost {
    tx: mpsc::UnboundedSender<BridgeRequest>,
    ready: AtomicBool,
}

impl ChannelHost {
    /// The receiver yields every forwarded request; answer each one with
    /// [`AgentBridge::respond`] using the request id.
    pub fn new() -> (Self, mpsc::UnboundedReceiver<BridgeRequest>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (
            Self {
                tx,
                ready: AtomicBool::new(false),
            },
            rx,
        )
    }

    pub fn set_ready(&self, ready: bool) {
        self.ready.store(ready, Ordering::SeqCst);
    }
}

impl BridgeHost for ChannelHost {
    fn is_ready(&self) -> bool {
        self.ready.load(Ordering::SeqCst)
    }

    fn send_request(&self, request: BridgeRequest) {
        let _ = self.tx.send(request);
    }
}

type Pending = StdMutex<HashMap<String, oneshot::Sender<Value>>>;

fn lock_pending(pending: &Pending) -> std::sync::MutexGuard<'_, HashMap<String, oneshot::Sender<Value>>> {
    pending.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Default)]
struct LifecycleState {
    server: Option<ServerHandle>,
    port: Option<u16>,
    last_error: Option<String>,
}

struct ServerHandle {
    task: JoinHandle<()>,
    shutdown: Option<oneshot::Sender<()>>,
}

struct Endpoint {
    config_path: PathBuf,
    host: Arc<dyn BridgeHost>,
    pending: Arc<Pending>,
    in_flight: Arc<Semaphore>,
    port: u16,
}

/// The running (or stopped) agent bridge for one user-data directory.
pub struct AgentBridge {
    user_data_dir: PathBuf,
    config_path: PathBuf,
    client_dir: PathBuf,
    client_source: Option<PathBuf>,
    host: Arc<dyn BridgeHost>,
    pending: Arc<Pending>,
    state: Mutex<LifecycleState>,
    lifecycle: Mutex<()>,
}

impl AgentBridge {
    pub fn new(user_data_dir: impl Into<PathBuf>, host: Arc<dyn BridgeHost>) -> Self {
        let user_data_dir = user_data_dir.into();
        Self {
            config_path: user_data_dir.join("agent-bridge.json"),
            client_dir: user_data_dir.join("agent"),
            user_data_dir,
            client_source: None,
            host,
            pending: Arc::new(StdMutex::new(HashMap::new())),
            state: Mutex::new(LifecycleState::default()),
            lifecycle: Mutex::new(()),
        }
    }

    /// Where the client files (MCP server + CLI) are copied from on start.
    /// Without a source, `start` leaves the client directory alone.
    pub fn with_client_source(mut self, dir: impl Into<PathBuf>) -> Self {
        self.client_source = Some(dir.into());
        self
    }

    pub fn config_path(&self) -> &Path {
        &self.config_path
    }

    /// The stored settings, read synchronously from `agent-bridge.json` (a
    /// missing or broken file reads as the default: disabled). For a caller
    /// that cannot await, such as the shell's window-close handler.
    pub fn config(&self) -> BridgeConfig {
        read_config(&self.config_path)
    }

    /// Answer one forwarded request. Returns false when the id is unknown
    /// (already answered or timed out).
    pub fn respond(&self, id: &str, payload: Value) -> bool {
        match lock_pending(&self.pending).remove(id) {
            Some(sender) => sender.send(payload).is_ok(),
            None => false,
        }
    }

    pub async fn start(&self) {
        let _guard = self.lifecycle.lock().await;
        self.start_locked().await;
    }

    pub async fn stop(&self) {
        let _guard = self.lifecycle.lock().await;
        self.stop_locked().await;
    }

    pub async fn configure(&self, options: ConfigureOptions) -> BridgeStatus {
        let _guard = self.lifecycle.lock().await;
        let mut config = read_config(&self.config_path);
        if let Some(enabled) = options.enabled {
            config.enabled = enabled;
        }
        if let Some(scope) = options.scope {
            config.scope = scope;
        }
        if options.rotate || config.token.is_none() {
            config.token = Some(random_token());
        }
        let port = self.state.lock().await.port;
        let listening = port.is_some();
        if let Err(error) = self.write_config(&config, port) {
            self.state.lock().await.last_error = Some(error.to_string());
        }
        if config.enabled != listening {
            self.start_locked().await;
        }
        self.status().await
    }

    pub async fn status(&self) -> BridgeStatus {
        let config = read_config(&self.config_path);
        let (port, error) = {
            let state = self.state.lock().await;
            (state.port, state.last_error.clone())
        };
        let installed = preferred_client_paths(&self.client_dir);
        BridgeStatus {
            enabled: config.enabled,
            scope: config.scope,
            listening: port.is_some(),
            url: port.map(|port| format!("http://127.0.0.1:{port}/rpc")),
            config_path: self.config_path.display().to_string(),
            mcp_path: installed.as_ref().map(|(mcp, _)| mcp.display().to_string()),
            cli_path: installed.as_ref().map(|(_, cli)| cli.display().to_string()),
            error,
        }
    }

    async fn start_locked(&self) {
        self.stop_locked().await;
        self.state.lock().await.last_error = None;
        let mut config = read_config(&self.config_path);
        if !config.enabled {
            let port = self.state.lock().await.port;
            let _ = self.write_config(&config, port);
            return;
        }
        if config.token.is_none() {
            config.token = Some(random_token());
        }
        if let Err(error) = self.install_client() {
            self.state.lock().await.last_error = Some(format!("could not install the agent client: {error}"));
        }
        let mut bound = None;
        let mut fatal = None;
        for offset in 0..PORT_TRIES {
            let port = config.port.saturating_add(offset);
            match self.listen_on(port).await {
                Ok(server) => {
                    bound = Some(server);
                    break;
                }
                Err(error) if error.kind() == io::ErrorKind::AddrInUse => {}
                Err(error) => {
                    fatal = Some(error.to_string());
                    break;
                }
            }
        }
        let port = {
            let mut state = self.state.lock().await;
            match bound {
                Some((port, server)) => {
                    state.port = Some(port);
                    state.server = Some(server);
                }
                None => {
                    if state.last_error.is_none() {
                        state.last_error = Some(match fatal {
                            Some(error) => error,
                            None => format!(
                                "ports {}–{} are all in use",
                                config.port,
                                config.port.saturating_add(PORT_TRIES - 1)
                            ),
                        });
                    }
                }
            }
            state.port
        };
        let _ = self.write_config(&config, port);
    }

    async fn stop_locked(&self) {
        let server = {
            let mut state = self.state.lock().await;
            state.port = None;
            state.server.take()
        };
        let Some(mut server) = server else {
            return;
        };
        if let Some(shutdown) = server.shutdown.take() {
            let _ = shutdown.send(());
        }
        if tokio::time::timeout(Duration::from_secs(2), &mut server.task).await.is_err() {
            server.task.abort();
            let _ = server.task.await;
        }
    }

    async fn listen_on(&self, port: u16) -> io::Result<(u16, ServerHandle)> {
        let listener = TcpListener::bind(("127.0.0.1", port)).await?;
        let port = listener.local_addr()?.port();
        let endpoint = Arc::new(Endpoint {
            config_path: self.config_path.clone(),
            host: self.host.clone(),
            pending: self.pending.clone(),
            in_flight: Arc::new(Semaphore::new(MAX_IN_FLIGHT)),
            port,
        });
        let app = Router::new()
            .route("/rpc", any(handle))
            .fallback(handle)
            .with_state(endpoint);
        let (shutdown, shutdown_rx) = oneshot::channel();
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
                .with_graceful_shutdown(async move {
                    let _ = shutdown_rx.await;
                })
                .await;
        });
        Ok((
            port,
            ServerHandle {
                task,
                shutdown: Some(shutdown),
            },
        ))
    }

    /// Copy the skill and the client programs beside the config. One that cannot
    /// be written does not hold back the others; the first refusal is returned.
    fn install_client(&self) -> io::Result<()> {
        let Some(source) = &self.client_source else {
            return Ok(());
        };
        std::fs::create_dir_all(&self.client_dir)?;
        let skill = self.client_dir.join(SIGNAL_SKILL_FILE);
        if let Some(parent) = skill.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let skill_from = source.join(SIGNAL_SKILL_FILE);
        let programs = native_client_files().map(|file| (source.join(&file), self.client_dir.join(&file)));
        let mut done = Ok(());
        for (from, to) in std::iter::once((skill_from, skill)).chain(programs) {
            if from.is_file() {
                done = done.and(crate::client_files::replace_file(&from, &to));
            }
        }
        done
    }

    fn write_config(&self, config: &BridgeConfig, listening_port: Option<u16>) -> io::Result<()> {
        #[derive(Serialize)]
        struct ConfigFile<'a> {
            enabled: bool,
            scope: AgentScope,
            port: u16,
            url: Option<String>,
            token: Option<&'a str>,
            note: &'static str,
        }

        std::fs::create_dir_all(&self.user_data_dir)?;
        let file = ConfigFile {
            enabled: config.enabled,
            scope: config.scope,
            port: config.port,
            url: listening_port.map(|port| format!("http://127.0.0.1:{port}/rpc")),
            token: config.token.as_deref(),
            note: CONFIG_NOTE,
        };
        let text = serde_json::to_string_pretty(&file)
            .map_err(io::Error::other)?;
        let mut tmp = self.config_path.clone().into_os_string();
        tmp.push(".tmp");
        let tmp = PathBuf::from(tmp);
        std::fs::write(&tmp, text)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        }
        std::fs::rename(&tmp, &self.config_path)
    }
}

async fn handle(State(endpoint): State<Arc<Endpoint>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let remote = parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0);
    if !remote.map(|addr| is_loopback_addr(addr.ip())).unwrap_or(false) {
        return refuse(body, StatusCode::FORBIDDEN, json!({ "ok": false, "error": "loopback only" })).await;
    }
    let host = parts
        .headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if host != format!("127.0.0.1:{}", endpoint.port) && host != format!("localhost:{}", endpoint.port) {
        return refuse(body, StatusCode::FORBIDDEN, json!({ "ok": false, "error": "bad host" })).await;
    }
    if parts
        .headers
        .get(header::ORIGIN)
        .map(|value| !value.is_empty())
        .unwrap_or(false)
    {
        return refuse(
            body,
            StatusCode::FORBIDDEN,
            json!({ "ok": false, "error": "browser requests are refused" }),
        )
        .await;
    }
    if parts.method != Method::POST || parts.uri.path() != "/rpc" {
        return refuse(body, StatusCode::NOT_FOUND, json!({ "ok": false, "error": "POST /rpc" })).await;
    }
    let authorization = parts
        .headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let token = authorization.strip_prefix("Bearer ").map(str::trim).unwrap_or("");
    let config = read_config(&endpoint.config_path);
    if !config
        .token
        .as_deref()
        .map(|expected| same_secret(token, expected))
        .unwrap_or(false)
    {
        return refuse(
            body,
            StatusCode::UNAUTHORIZED,
            json!({ "ok": false, "error": "bad or missing token — read it from agent-bridge.json" }),
        )
        .await;
    }
    let permit = match endpoint.in_flight.clone().try_acquire_owned() {
        Ok(permit) => permit,
        Err(_) => {
            return refuse(
                body,
                StatusCode::TOO_MANY_REQUESTS,
                json!({ "ok": false, "error": "too many requests in flight" }),
            )
            .await
        }
    };
    let bytes = match to_bytes(body, MAX_BODY).await {
        Ok(bytes) => bytes,
        Err(_) => return send(StatusCode::PAYLOAD_TOO_LARGE, json!({ "ok": false, "error": "body over 1 MB" })),
    };
    let text = String::from_utf8_lossy(&bytes);
    let parsed: Value = if text.is_empty() {
        json!({})
    } else {
        match serde_json::from_str(&text) {
            Ok(value) => value,
            Err(_) => return send(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "body is not JSON" })),
        }
    };
    if !parsed.is_object() && !parsed.is_array() {
        return send(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "body must be an object" }));
    }
    // Re-read the scope per request: a downgrade in Settings applies at once.
    let live = read_config(&endpoint.config_path);
    if !live.enabled {
        return send(
            StatusCode::FORBIDDEN,
            json!({ "ok": false, "error": "Agent access is off in August" }),
        );
    }
    let agent_header = parts
        .headers
        .get("x-august-agent")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let params = match parsed.get("params") {
        Some(value) if value.is_object() || value.is_array() => value.clone(),
        _ => json!({}),
    };
    let request = BridgeRequest {
        id: random_uuid(),
        method: parsed.get("method").and_then(Value::as_str).unwrap_or("").to_owned(),
        params,
        agent: if agent_header.is_empty() {
            parsed.get("agent").and_then(Value::as_str).unwrap_or("").to_owned()
        } else {
            agent_header.to_owned()
        },
        scope: live.scope,
    };
    let timeout = if request.method == "desk.ask" { ASK_TIMEOUT } else { CALL_TIMEOUT };
    let (status, payload) = forward(&endpoint, request, timeout, permit).await;
    send(status, payload)
}

async fn refuse(body: Body, status: StatusCode, payload: Value) -> Response {
    // A refusal still drains the body: closing on unread bytes resets the
    // socket and the client sees ECONNRESET instead of the reason.
    let _ = to_bytes(body, MAX_BODY).await;
    send(status, payload)
}

fn send(status: StatusCode, body: Value) -> Response {
    let text = serde_json::to_string(&body).unwrap_or_else(|_| "{}".to_owned());
    (
        status,
        [
            (header::CONTENT_TYPE, "application/json; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        text,
    )
        .into_response()
}

async fn forward(
    endpoint: &Endpoint,
    request: BridgeRequest,
    timeout: Duration,
    permit: OwnedSemaphorePermit,
) -> (StatusCode, Value) {
    let _permit = permit;
    if !endpoint.host.is_ready() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "ok": false, "error": "August is not ready — open the app window and wait for it to load" }),
        );
    }
    let (sender, receiver) = oneshot::channel();
    lock_pending(&endpoint.pending).insert(request.id.clone(), sender);
    endpoint.host.send_request(request.clone());
    match tokio::time::timeout(timeout, receiver).await {
        Ok(Ok(payload)) => (StatusCode::OK, strip_id(payload)),
        _ => {
            lock_pending(&endpoint.pending).remove(&request.id);
            (
                StatusCode::GATEWAY_TIMEOUT,
                json!({ "ok": false, "error": format!("August did not answer within {}s", timeout.as_secs()) }),
            )
        }
    }
}

fn strip_id(mut payload: Value) -> Value {
    if let Value::Object(map) = &mut payload {
        map.remove("id");
    }
    payload
}

fn read_config(path: &Path) -> BridgeConfig {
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

fn same_secret(a: &str, b: &str) -> bool {
    let (x, y) = (a.as_bytes(), b.as_bytes());
    if x.len() != y.len() {
        return false;
    }
    let mut difference = 0u8;
    for (left, right) in x.iter().zip(y) {
        difference |= left ^ right;
    }
    difference == 0
}

fn is_loopback_addr(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback() || v6.to_ipv4_mapped().map(|v4| v4.is_loopback()).unwrap_or(false)
        }
    }
}

fn random_uuid() -> String {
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

fn random_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::header;
    use std::collections::HashSet;
    use std::net::TcpListener as StdTcpListener;
    use std::sync::OnceLock;
    use tempfile::TempDir;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    /// A refused loopback connect can take seconds on Windows; a listener
    /// answers in microseconds, so checking all candidate ports concurrently
    /// with a short timeout catches any leaked listener in ~50ms instead of 4s.
    async fn is_listening(port: u16) -> bool {
        tokio::time::timeout(
            Duration::from_millis(50),
            tokio::net::TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))),
        )
        .await
        .is_ok_and(|res| res.is_ok())
    }

    fn free_port() -> u16 {
        static USED: OnceLock<std::sync::Mutex<HashSet<u16>>> = OnceLock::new();
        let used = USED.get_or_init(|| std::sync::Mutex::new(HashSet::new()));
        let mut held = Vec::new();
        loop {
            let listener = StdTcpListener::bind(("127.0.0.1", 0)).expect("ephemeral port");
            let port = listener.local_addr().expect("local addr").port();
            let mut set = used.lock().expect("port set");
            let range_free = port <= u16::MAX - PORT_TRIES
                && (0..PORT_TRIES).all(|o| !set.contains(&(port + o)));
            if range_free {
                for o in 0..PORT_TRIES {
                    set.insert(port + o);
                }
                drop(set);
                drop(listener);
                drop(held);
                return port;
            }
            drop(set);
            held.push(listener);
        }
    }

    struct Harness {
        _dir: TempDir,
        bridge: Arc<AgentBridge>,
        requests: mpsc::UnboundedReceiver<BridgeRequest>,
        client: reqwest::Client,
        url: String,
        configured_port: u16,
    }

    async fn harness(enabled: bool) -> Harness {
        let dir = TempDir::new().expect("temp dir");
        let configured_port = free_port();
        let config = json!({
            "enabled": enabled,
            "scope": "full",
            "port": configured_port,
            "token": TOKEN,
        });
        std::fs::write(
            dir.path().join("agent-bridge.json"),
            serde_json::to_vec_pretty(&config).expect("config json"),
        )
        .expect("write config");
        let (host, requests) = ChannelHost::new();
        host.set_ready(true);
        let bridge = Arc::new(AgentBridge::new(dir.path(), Arc::new(host)));
        bridge.start().await;
        let status = bridge.status().await;
        assert_eq!(status.listening, enabled, "unexpected listener state: {:?}", status.error);
        Harness {
            _dir: dir,
            bridge,
            requests,
            client: reqwest::Client::new(),
            url: status.url.unwrap_or_default(),
            configured_port,
        }
    }

    #[test]
    fn config_reads_the_stored_switch_without_a_runtime() {
        let dir = TempDir::new().expect("temp dir");
        let (host, _requests) = ChannelHost::new();
        let bridge = AgentBridge::new(dir.path(), Arc::new(host));
        assert!(!bridge.config().enabled, "a missing file reads as disabled");
        std::fs::write(dir.path().join("agent-bridge.json"), "{ not json").expect("write");
        assert!(!bridge.config().enabled, "a broken file reads as disabled");
        std::fs::write(dir.path().join("agent-bridge.json"), r#"{"enabled":true}"#).expect("write");
        assert!(bridge.config().enabled);
    }

    #[tokio::test]
    async fn rejects_missing_and_wrong_tokens() {
        let harness = harness(true).await;
        let missing = harness
            .client
            .post(&harness.url)
            .json(&json!({ "method": "status" }))
            .send()
            .await
            .expect("request");
        assert_eq!(missing.status(), 401);
        assert_eq!(
            missing.json::<Value>().await.expect("body"),
            json!({ "ok": false, "error": "bad or missing token — read it from agent-bridge.json" })
        );

        let wrong = harness
            .client
            .post(&harness.url)
            .header(header::AUTHORIZATION, "Bearer wrong-token")
            .json(&json!({ "method": "status" }))
            .send()
            .await
            .expect("request");
        assert_eq!(wrong.status(), 401);
        harness.bridge.stop().await;
    }

    #[tokio::test]
    async fn rejects_a_browser_origin() {
        let harness = harness(true).await;
        let response = harness
            .client
            .post(&harness.url)
            .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
            .header(header::ORIGIN, "https://example.com")
            .json(&json!({ "method": "status" }))
            .send()
            .await
            .expect("request");
        assert_eq!(response.status(), 403);
        assert_eq!(
            response.json::<Value>().await.expect("body"),
            json!({ "ok": false, "error": "browser requests are refused" })
        );
        harness.bridge.stop().await;
    }

    #[tokio::test]
    async fn rejects_a_foreign_host_header() {
        let harness = harness(true).await;
        let response = harness
            .client
            .post(&harness.url)
            .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
            .header(header::HOST, "evil.example")
            .json(&json!({ "method": "status" }))
            .send()
            .await
            .expect("request");
        assert_eq!(response.status(), 403);
        assert_eq!(
            response.json::<Value>().await.expect("body"),
            json!({ "ok": false, "error": "bad host" })
        );
        harness.bridge.stop().await;
    }

    #[tokio::test]
    async fn round_trip_correlates_request_and_response() {
        let Harness {
            _dir,
            bridge,
            mut requests,
            client,
            url,
            ..
        } = harness(true).await;
        let responder = {
            let bridge = bridge.clone();
            tokio::spawn(async move {
                let request = requests.recv().await.expect("forwarded request");
                assert_eq!(request.method, "status");
                assert_eq!(request.scope, AgentScope::Full);
                assert_eq!(request.params, json!({ "symbol": "BTCUSDT" }));
                assert!(bridge.respond(
                    &request.id,
                    json!({ "id": request.id.clone(), "ok": true, "result": { "desk": "ready" } }),
                ));
            })
        };
        let response = client
            .post(&url)
            .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
            .json(&json!({ "method": "status", "params": { "symbol": "BTCUSDT" } }))
            .send()
            .await
            .expect("request");
        assert_eq!(response.status(), 200);
        assert_eq!(
            response.json::<Value>().await.expect("body"),
            json!({ "ok": true, "result": { "desk": "ready" } })
        );
        responder.await.expect("responder");
        bridge.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_start_and_stop_never_leaks_a_listener() {
        let harness = harness(true).await;
        let bridge = harness.bridge.clone();
        let base = harness.configured_port;

        let mut starts = Vec::new();
        for _ in 0..8 {
            let bridge = bridge.clone();
            starts.push(tokio::spawn(async move { bridge.start().await; }));
        }
        for start in starts {
            start.await.expect("start task");
        }

        assert!(bridge.status().await.listening);
        let probes = (0..PORT_TRIES).map(|offset| {
            let port = base.saturating_add(offset);
            async move { (port, is_listening(port).await) }
        });
        let listening: Vec<u16> = futures::future::join_all(probes)
            .await
            .into_iter()
            .filter_map(|(port, open)| open.then_some(port))
            .collect();
        assert_eq!(listening.len(), 1, "exactly one listener expected, found {listening:?}");

        let mut stops = Vec::new();
        for _ in 0..8 {
            let bridge = bridge.clone();
            stops.push(tokio::spawn(async move { bridge.stop().await; }));
        }
        for stop in stops {
            stop.await.expect("stop task");
        }

        assert!(!bridge.status().await.listening);
        let after_probes = (0..PORT_TRIES).map(|offset| {
            let port = base.saturating_add(offset);
            async move { (port, is_listening(port).await) }
        });
        for (port, open) in futures::future::join_all(after_probes).await {
            assert!(!open, "port {port} still accepting after stop");
        }
    }

#[cfg(test)]
mod client_path_tests {
    use super::{first_native_client, native_client_files, preferred_client_paths};
    use std::fs;

    #[test]
    fn the_native_pair_requires_both_binaries() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(preferred_client_paths(dir.path()), None);
        let [native_mcp, native_cli] = native_client_files();
        fs::write(dir.path().join(&native_mcp), "").unwrap();
        assert_eq!(preferred_client_paths(dir.path()), None, "one binary is not a pair");
        fs::write(dir.path().join(&native_cli), "").unwrap();
        let (mcp, cli) = preferred_client_paths(dir.path()).unwrap();
        assert!(mcp.ends_with(&native_mcp) && cli.ends_with(&native_cli));
    }

    #[test]
    fn the_first_directory_with_the_native_pair_is_picked() {
        let empty = tempfile::tempdir().unwrap();
        let full = tempfile::tempdir().unwrap();
        for file in native_client_files() {
            fs::write(full.path().join(file), "").unwrap();
        }
        let (mcp, _) = first_native_client([empty.path().to_path_buf(), full.path().to_path_buf()]).unwrap();
        assert!(mcp.starts_with(full.path()));
        assert_eq!(first_native_client([empty.path().to_path_buf()]), None);
    }

    #[test]
    fn installing_the_client_copies_the_signal_skill_and_native_binaries() {
        use super::{AgentBridge, ChannelHost, SIGNAL_SKILL_FILE};
        use std::sync::Arc;
        let user_data = tempfile::tempdir().unwrap();
        let (host, _rx) = ChannelHost::new();
        let source = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../agentClient");
        let bridge = AgentBridge::new(user_data.path(), Arc::new(host)).with_client_source(source);
        bridge.install_client().unwrap();
        let agent = user_data.path().join("agent");
        let skill = fs::read_to_string(agent.join(SIGNAL_SKILL_FILE)).unwrap();
        assert!(skill.contains("name: august-signal") && skill.contains("## Steps"));
    }

    #[test]
    fn one_client_file_that_cannot_be_written_does_not_hold_back_the_others() {
        use super::{AgentBridge, ChannelHost};
        use std::sync::Arc;
        let (user_data, source) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let [mcp, cli] = native_client_files();
        for file in [&mcp, &cli] {
            fs::write(source.path().join(file), "version 2").unwrap();
        }
        let agent = user_data.path().join("agent");
        // A folder in the way: no copy or rename can put the first program there.
        fs::create_dir_all(agent.join(&mcp).join("in-the-way")).unwrap();
        for n in 1..=20 {
            fs::create_dir_all(agent.join(format!("{mcp}.old-{n}"))).unwrap();
        }
        let (host, _rx) = ChannelHost::new();
        let bridge = AgentBridge::new(user_data.path(), Arc::new(host)).with_client_source(source.path());
        assert!(bridge.install_client().is_err(), "the refusal is still reported");
        assert_eq!(fs::read_to_string(agent.join(&cli)).unwrap(), "version 2");
    }
}

}
