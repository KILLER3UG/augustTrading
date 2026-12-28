//! The HTTP endpoint. It answers only this computer, with the right token and no web page in between.

use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::body::to_bytes;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::request::Parts;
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

/// Why a request is refused.
type Refusal = (StatusCode, &'static str);

pub(super) async fn handle(State(endpoint): State<Arc<Endpoint>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let permit = match admit(&endpoint, &parts) {
        Ok(permit) => permit,
        Err(refusal) => {
            // Read the rest of the body even when refusing. Closing early resets the connection, and
            // the client would not see the reason.
            let _ = to_bytes(body, MAX_BODY).await;
            return refuse(refusal);
        }
    };
    let Ok(body) = to_bytes(body, MAX_BODY).await else {
        return refuse((StatusCode::PAYLOAD_TOO_LARGE, "body over 1 MB"));
    };
    let request = match read_call(&endpoint, &parts, &body) {
        Ok(request) => request,
        Err(refusal) => return refuse(refusal),
    };
    let timeout = if request.method == "desk.ask" { ASK_TIMEOUT } else { CALL_TIMEOUT };
    let (status, payload) = forward(&endpoint, request, timeout, permit).await;
    send(status, payload)
}

/// Let in only a program on this computer that has the token, and not too many at once.
fn admit(endpoint: &Endpoint, parts: &Parts) -> Result<OwnedSemaphorePermit, Refusal> {
    let remote = parts.extensions.get::<ConnectInfo<SocketAddr>>();
    if !remote.is_some_and(|info| is_loopback_addr(info.0.ip())) {
        return Err((StatusCode::FORBIDDEN, "loopback only"));
    }
    // A web page can point its own name at 127.0.0.1, but then the host is that name.
    let host = header_text(parts, header::HOST.as_str()).to_ascii_lowercase();
    if host != format!("127.0.0.1:{}", endpoint.port) && host != format!("localhost:{}", endpoint.port) {
        return Err((StatusCode::FORBIDDEN, "bad host"));
    }
    if parts.headers.get(header::ORIGIN).is_some_and(|origin| !origin.is_empty()) {
        return Err((StatusCode::FORBIDDEN, "browser requests are refused"));
    }
    if parts.method != Method::POST || parts.uri.path() != "/rpc" {
        return Err((StatusCode::NOT_FOUND, "POST /rpc"));
    }
    let authorization = header_text(parts, header::AUTHORIZATION.as_str());
    let token = authorization.strip_prefix("Bearer ").map(str::trim).unwrap_or("");
    let expected = read_config(&endpoint.config_path).token;
    if !expected.is_some_and(|expected| same_secret(token, &expected)) {
        return Err((
            StatusCode::UNAUTHORIZED,
            "bad or missing token — read it from agent-bridge.json",
        ));
    }
    let permit = endpoint.in_flight.clone().try_acquire_owned();
    permit.map_err(|_| (StatusCode::TOO_MANY_REQUESTS, "too many requests in flight"))
}

/// The call in the body. The scope is read again for every request, so that a lower one in Settings
/// applies at once.
fn read_call(endpoint: &Endpoint, parts: &Parts, body: &[u8]) -> Result<BridgeRequest, Refusal> {
    let text = String::from_utf8_lossy(body);
    let call: Value = if text.is_empty() {
        json!({})
    } else {
        serde_json::from_str(&text).map_err(|_| (StatusCode::BAD_REQUEST, "body is not JSON"))?
    };
    if !call.is_object() && !call.is_array() {
        return Err((StatusCode::BAD_REQUEST, "body must be an object"));
    }
    let config = read_config(&endpoint.config_path);
    if !config.enabled {
        return Err((StatusCode::FORBIDDEN, "Agent access is off in August"));
    }
    let text_of = |key: &str| call.get(key).and_then(Value::as_str).unwrap_or("");
    let agent = match header_text(parts, "x-august-agent") {
        "" => text_of("agent"),
        agent => agent,
    };
    let params = call.get("params").filter(|params| params.is_object() || params.is_array());
    Ok(BridgeRequest {
        id: random_uuid(),
        method: text_of("method").to_owned(),
        params: params.cloned().unwrap_or_else(|| json!({})),
        agent: agent.to_owned(),
        scope: config.scope,
    })
}

/// A header's text, empty when it is missing or not plain text.
fn header_text<'a>(parts: &'a Parts, name: &str) -> &'a str {
    parts.headers.get(name).and_then(|value| value.to_str().ok()).unwrap_or("")
}

fn refuse((status, reason): Refusal) -> Response {
    send(status, json!({ "ok": false, "error": reason }))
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
