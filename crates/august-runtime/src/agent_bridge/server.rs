//! The HTTP endpoint. It answers only this computer, with the right token and no web page in between.

use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use tokio::sync::{oneshot, OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinHandle;

use super::config::{random_uuid, read_config};
use super::host::{lock_pending, BridgeHost, BridgeRequest, Pending};
use super::strip_id;

const MAX_BODY: usize = 1024 * 1024;
pub(super) const MAX_IN_FLIGHT: usize = 8;
const ASK_TIMEOUT: Duration = Duration::from_secs(200);
const CALL_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Default)]
pub(super) struct LifecycleState {
    pub server: Option<ServerHandle>,
    pub port: Option<u16>,
    pub last_error: Option<String>,
}

pub(super) struct ServerHandle {
    pub task: JoinHandle<()>,
    pub shutdown: Option<oneshot::Sender<()>>,
}

pub(super) struct Endpoint {
    pub config_path: PathBuf,
    pub host: Arc<dyn BridgeHost>,
    pub pending: Arc<Pending>,
    pub in_flight: Arc<Semaphore>,
    pub port: u16,
}

pub(super) async fn handle(State(endpoint): State<Arc<Endpoint>>, request: Request) -> Response {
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
    // Read the rest of the body even when refusing. Closing early resets the connection, and the
    // client would not see the reason.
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
