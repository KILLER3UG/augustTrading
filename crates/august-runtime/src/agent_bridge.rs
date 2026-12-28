//! The local HTTP endpoint through which an outside agent reaches the desk. It runs only while the
//! trader has "Agent access" on.
//!
//! It listens on 127.0.0.1 and accepts a POST to `/rpc` with a bearer token. A browser `Origin`,
//! another `Host` and a caller from another computer are refused. A body is at most 1 MiB, and at
//! most 8 requests run at once. Each request goes to the app window, which answers by request id.

mod client_files;
mod config;
mod host;
mod server;
#[cfg(test)]
mod tests;

use std::io;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use axum::Router;
use axum::routing::any;
use serde::Serialize;
use serde_json::Value;
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Mutex, Semaphore};

pub use self::client_files::{
    first_native_client, native_client_files, preferred_client_paths, SIGNAL_SKILL_FILE,
};
pub use self::config::{AgentScope, BridgeConfig};
pub use self::host::{BridgeHost, BridgeRequest, ChannelHost};
use self::config::{random_token, read_config, CONFIG_NOTE};
use self::host::{lock_pending, Pending};
use self::server::{handle, Endpoint, LifecycleState, ServerHandle, MAX_IN_FLIGHT};

pub const DEFAULT_PORT: u16 = 47_821;
const PORT_TRIES: u16 = 10;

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

    /// Where to copy the client programs from on start. Without it, `start` leaves the client
    /// folder alone.
    pub fn with_client_source(mut self, dir: impl Into<PathBuf>) -> Self {
        self.client_source = Some(dir.into());
        self
    }

    pub fn config_path(&self) -> &Path {
        &self.config_path
    }

    /// The settings from `agent-bridge.json`, read at once for callers that cannot await. A missing
    /// or broken file means off.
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

    /// Copy the skill and the client programs beside the config. One that fails does not stop the
    /// others. Returns the first error.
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

fn strip_id(mut payload: Value) -> Value {
    if let Value::Object(map) = &mut payload {
        map.remove("id");
    }
    payload
}
