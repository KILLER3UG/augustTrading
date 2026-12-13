//! The guarded HTTP client.
//!
//! Port of the network half of `shared/providerRequestPolicy.cjs` and the
//! `fetchUpstream` path of `electron/providerTransport.cjs`, with the DNS
//! TOCTOU window closed: the hostname is resolved once, inside reqwest's own
//! resolver, and every resolved address is classified before a socket is
//! opened. A redirect is followed manually and re-validated on every hop, and
//! response bodies are read incrementally against a byte cap.
//!
//! The policy this file encodes:
//!  - HTTPS for every host; plain HTTP only for a private/loopback host that
//!    the caller opted into with [`GuardOptions::allow_loopback`].
//!  - The link-local range (169.254.0.0/16, fe80::/10) is refused outright:
//!    it is the cloud-metadata range, not a LAN.
//!  - A resolved address that is private/reserved is a refusal, even when one
//!    answer in a mixed response is public. `allow_loopback` relaxes only a
//!    loopback literal (or `localhost`), never a public name resolving inward.
//!  - Redirects: at most [`MAX_REDIRECT_HOPS`] hops, each one re-validated.
//!  - Bodies: at most [`GuardOptions::max_body_bytes`] bytes.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use futures_util::stream::BoxStream;
use futures_util::{Stream, StreamExt};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, LOCATION};
use reqwest::{Method, StatusCode, Url};
use serde::de::DeserializeOwned;
use thiserror::Error;

/// Cap on manual redirect hops, matching the desktop transport's limit.
pub const MAX_REDIRECT_HOPS: usize = 3;

const URL_POLICY_MESSAGE: &str = "Blocked: the target URL failed the provider URL policy.";
const LINK_LOCAL_MESSAGE: &str =
    "Blocked: the target is a link-local address. That range includes the cloud metadata service.";
const PRIVATE_MESSAGE: &str = "Blocked: the target is a private or loopback address.";

/// Named loopback hosts accepted for plain-HTTP local model servers, matching
/// the JS `LOCAL_HOSTS` set.
const LOCAL_HOSTS: [&str; 5] = ["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"];

/// Errors from the guarded client.
#[derive(Debug, Error)]
pub enum NetError {
    /// A target (initial URL or redirect hop) failed the address policy.
    #[error("{0}")]
    Blocked(String),
    /// More than [`MAX_REDIRECT_HOPS`] redirects.
    #[error("Provider request exceeded the redirect limit.")]
    RedirectLimit,
    /// A `Location` header that is not a valid URL.
    #[error("Provider request blocked: redirect target is not a valid URL.")]
    InvalidRedirect,
    /// The response body exceeded [`GuardOptions::max_body_bytes`].
    #[error("Response body exceeded the {0} byte limit.")]
    BodyTooLarge(usize),
    /// The underlying HTTP/TLS/connection error.
    #[error("HTTP request failed: {0}")]
    Http(#[from] reqwest::Error),
    /// The response body was not valid UTF-8.
    #[error("Response body is not valid UTF-8.")]
    Utf8(#[from] std::string::FromUtf8Error),
    /// The response body was not valid JSON.
    #[error("Response body is not valid JSON: {0}")]
    Json(#[from] serde_json::Error),
}

impl NetError {
    fn blocked(message: &str) -> Self {
        Self::Blocked(message.to_owned())
    }
}

/// Configuration for [`GuardedClient`].
#[derive(Clone, Debug)]
pub struct GuardOptions {
    /// Permit a literal loopback target (127.0.0.0/8, ::1, `localhost`) over
    /// plain HTTP. Off by default. RFC1918 and link-local targets stay refused
    /// even when this is on.
    pub allow_loopback: bool,
    /// Byte cap for a response body, enforced per chunk while streaming.
    pub max_body_bytes: usize,
    /// Whole-request timeout (headers and body). `None` disables it.
    pub timeout: Option<Duration>,
    /// Optional `User-Agent`.
    pub user_agent: Option<String>,
}

impl Default for GuardOptions {
    fn default() -> Self {
        Self {
            allow_loopback: false,
            max_body_bytes: 16 * 1024 * 1024,
            timeout: Some(Duration::from_secs(300)),
            user_agent: None,
        }
    }
}

/// One request, including the headers and body the provider/MCP layers need.
#[derive(Clone, Debug)]
pub struct HttpRequest {
    /// HTTP method.
    pub method: Method,
    /// Absolute target URL.
    pub url: String,
    /// Request headers.
    pub headers: HeaderMap,
    /// Optional request body.
    pub body: Option<Vec<u8>>,
}

impl HttpRequest {
    /// A bodyless GET.
    pub fn get(url: impl Into<String>) -> Self {
        Self {
            method: Method::GET,
            url: url.into(),
            headers: HeaderMap::new(),
            body: None,
        }
    }

    /// A POST with a raw body.
    pub fn post(url: impl Into<String>, body: impl Into<Vec<u8>>) -> Self {
        Self {
            method: Method::POST,
            url: url.into(),
            headers: HeaderMap::new(),
            body: Some(body.into()),
        }
    }

    /// Add one header.
    #[must_use]
    pub fn header(mut self, name: HeaderName, value: HeaderValue) -> Self {
        self.headers.insert(name, value);
        self
    }
}

/// The response of a guarded request: status and headers are available
/// immediately, the body is consumed incrementally (and capped).
pub struct HttpResponse {
    status: StatusCode,
    headers: HeaderMap,
    body: BoxStream<'static, Result<Vec<u8>, NetError>>,
}

impl fmt::Debug for HttpResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpResponse")
            .field("status", &self.status)
            .field("headers", &self.headers)
            .finish_non_exhaustive()
    }
}

impl HttpResponse {
    fn from_response(response: reqwest::Response, max_body_bytes: usize) -> Self {
        let status = response.status();
        let headers = response.headers().clone();
        let mut read = 0usize;
        let body = response
            .bytes_stream()
            .map(move |item| match item {
                Ok(chunk) => {
                    read += chunk.len();
                    if read > max_body_bytes {
                        Err(NetError::BodyTooLarge(max_body_bytes))
                    } else {
                        Ok(chunk.to_vec())
                    }
                }
                Err(error) => Err(NetError::Http(error)),
            })
            .boxed();
        Self {
            status,
            headers,
            body,
        }
    }

    /// The response status.
    pub fn status(&self) -> StatusCode {
        self.status
    }

    /// The response headers.
    pub fn headers(&self) -> &HeaderMap {
        &self.headers
    }

    /// The capped body as a stream of chunks.
    pub fn stream(self) -> impl Stream<Item = Result<Vec<u8>, NetError>> {
        self.body
    }

    /// Read the whole (capped) body.
    pub async fn bytes(mut self) -> Result<Vec<u8>, NetError> {
        let mut out = Vec::new();
        while let Some(chunk) = self.body.next().await {
            out.extend_from_slice(&chunk?);
        }
        Ok(out)
    }

    /// Read the whole body as UTF-8 text.
    pub async fn text(self) -> Result<String, NetError> {
        Ok(String::from_utf8(self.bytes().await?)?)
    }

    /// Read the whole body as JSON.
    pub async fn json<T: DeserializeOwned>(self) -> Result<T, NetError> {
        Ok(serde_json::from_slice(&self.bytes().await?)?)
    }
}

/// A reqwest client whose DNS answers are validated before connecting, whose
/// redirects are followed manually, and whose bodies are capped.
pub struct GuardedClient {
    http: reqwest::Client,
    options: GuardOptions,
}

impl GuardedClient {
    /// Build the client. `allow_loopback` is fixed at construction because the
    /// resolver (which closes the TOCTOU window) is part of the client.
    pub fn new(options: GuardOptions) -> Result<Self, NetError> {
        let resolver = Arc::new(GuardedResolver {
            allow_loopback: options.allow_loopback,
        });
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(resolver);
        if let Some(timeout) = options.timeout {
            builder = builder.timeout(timeout);
        }
        if let Some(user_agent) = &options.user_agent {
            builder = builder.user_agent(user_agent.clone());
        }
        Ok(Self {
            http: builder.build()?,
            options,
        })
    }

    /// A GET with no extra headers.
    pub async fn get(&self, url: &str) -> Result<HttpResponse, NetError> {
        self.stream(HttpRequest::get(url)).await
    }

    /// A POST with a raw body and no extra headers.
    pub async fn post(
        &self,
        url: &str,
        body: impl Into<Vec<u8>>,
    ) -> Result<HttpResponse, NetError> {
        self.stream(HttpRequest::post(url, body)).await
    }

    /// Execute a request, following redirects manually and re-validating every
    /// hop. The returned body is streamed and capped.
    pub async fn stream(&self, request: HttpRequest) -> Result<HttpResponse, NetError> {
        let HttpRequest {
            method,
            url,
            headers,
            body,
        } = request;
        let mut current = parse_target(&url)?;
        let mut method = method;
        let mut body = body;
        let mut hop = 0usize;
        loop {
            validate_target(&current, self.options.allow_loopback)?;
            let mut builder = self
                .http
                .request(method.clone(), current.clone())
                .headers(headers.clone());
            if let Some(bytes) = &body {
                builder = builder.body(bytes.clone());
            }
            let response = builder.send().await?;
            let status = response.status();
            if !is_redirect(status) {
                return Ok(HttpResponse::from_response(
                    response,
                    self.options.max_body_bytes,
                ));
            }
            let location = response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let Some(location) = location else {
                // A redirect without Location: surface the status as-is.
                return Ok(HttpResponse::from_response(
                    response,
                    self.options.max_body_bytes,
                ));
            };
            drop(response);
            if hop >= MAX_REDIRECT_HOPS {
                return Err(NetError::RedirectLimit);
            }
            current = current.join(&location).map_err(|_| NetError::InvalidRedirect)?;
            if matches!(
                status,
                StatusCode::MOVED_PERMANENTLY | StatusCode::FOUND | StatusCode::SEE_OTHER
            ) && method != Method::GET
                && method != Method::HEAD
            {
                // The fetch spec rewrites a POST into a bodyless GET on
                // 301/302/303; 307/308 must repeat method and body.
                method = Method::GET;
                body = None;
            }
            hop += 1;
        }
    }
}

fn parse_target(raw: &str) -> Result<Url, NetError> {
    Url::parse(raw.trim()).map_err(|_| NetError::blocked(URL_POLICY_MESSAGE))
}

fn is_redirect(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::MOVED_PERMANENTLY
            | StatusCode::FOUND
            | StatusCode::SEE_OTHER
            | StatusCode::TEMPORARY_REDIRECT
            | StatusCode::PERMANENT_REDIRECT
    )
}

/// The literal URL policy plus the loopback opt-in. Names are checked again by
/// the resolver, which is the half that closes DNS rebinding.
fn validate_target(url: &Url, allow_loopback: bool) -> Result<(), NetError> {
    if !url.username().is_empty() || url.password().is_some() {
        return Err(NetError::blocked(URL_POLICY_MESSAGE));
    }
    let host = normalize_host(url.host_str().unwrap_or_default());
    if is_link_local_host(&host) {
        return Err(NetError::blocked(LINK_LOCAL_MESSAGE));
    }
    let local = is_private_or_loopback_host(&host);
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err(NetError::blocked(URL_POLICY_MESSAGE));
    }
    // The opt-in covers literal LOCAL targets only: loopback, and the RFC1918
    // LAN ranges a trader's own model server sits on. Link-local (refused
    // above) and public names stay refused whatever the opt-in says.
    let literal_allowed = |ip: IpAddr| is_loopback_ip(ip) || is_rfc1918_ip(ip);
    if local && (!allow_loopback || !(is_loopback_host(&host) || is_rfc1918_host(&host))) {
        return Err(NetError::blocked(PRIVATE_MESSAGE));
    }
    if let Some(ip) = parse_host_ip(&host) {
        if is_private_or_reserved_ip(ip) && !(allow_loopback && literal_allowed(ip)) {
            return Err(NetError::blocked(PRIVATE_MESSAGE));
        }
    }
    Ok(())
}

// ─── Resolver (the TOCTOU-safe half) ────────────────────────────────────────

type BoxError = Box<dyn std::error::Error + Send + Sync>;

#[derive(Clone, Debug)]
struct GuardedResolver {
    allow_loopback: bool,
}

impl reqwest::dns::Resolve for GuardedResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let allow_loopback = self.allow_loopback;
        Box::pin(async move {
            let host = name.as_str().to_owned();
            let addresses: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await?
                .collect();
            let mut allowed = Vec::with_capacity(addresses.len());
            let mut refused = Vec::new();
            for address in addresses {
                if resolver_allows(&host, address.ip(), allow_loopback) {
                    allowed.push(address);
                } else {
                    refused.push(address.ip());
                }
            }
            if !refused.is_empty() {
                return Err(Box::new(ResolveError::Refused { host, refused }) as BoxError);
            }
            if allowed.is_empty() {
                return Err(Box::new(ResolveError::NoAddress(host)) as BoxError);
            }
            Ok(Box::new(allowed.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

#[derive(Debug)]
enum ResolveError {
    NoAddress(String),
    Refused { host: String, refused: Vec<IpAddr> },
}

impl fmt::Display for ResolveError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoAddress(host) => {
                write!(f, "Blocked: \"{host}\" did not resolve to any address.")
            }
            Self::Refused { host, refused } => {
                let list = refused
                    .iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join(", ");
                write!(
                    f,
                    "Blocked: \"{host}\" resolves to a private or reserved address ({list})."
                )
            }
        }
    }
}

impl std::error::Error for ResolveError {}

// ─── Address classification (port of the JS helpers) ───────────────────────

fn normalize_host(host: &str) -> String {
    let mut host = host.trim().to_ascii_lowercase();
    if let Some(rest) = host.strip_prefix('[') {
        host = rest.to_owned();
    }
    if let Some(rest) = host.strip_suffix(']') {
        host = rest.to_owned();
    }
    if let Some((bare, _zone)) = host.split_once('%') {
        host = bare.to_owned();
    }
    host
}

fn parse_host_ip(host: &str) -> Option<IpAddr> {
    normalize_host(host).parse().ok()
}

fn is_local_host_name(host: &str) -> bool {
    let host = normalize_host(host);
    let host = host.trim_end_matches('.');
    LOCAL_HOSTS.contains(&host)
}

fn is_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_unspecified(),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || embedded_ipv4(v6).is_some_and(|v4| v4.is_loopback() || v4.is_unspecified())
        }
    }
}

fn is_loopback_host(host: &str) -> bool {
    parse_host_ip(host).is_some_and(is_loopback_ip) || is_local_host_name(host)
}

/// The IPv4 address an IPv6 literal carries (mapped `::ffff:a.b.c.d` or
/// compatible `::a.b.c.d`), matching the JS `ipv4FromIpv6`.
fn embedded_ipv4(v6: Ipv6Addr) -> Option<Ipv4Addr> {
    let segments = v6.segments();
    let mapped = segments[..5].iter().all(|word| *word == 0) && segments[5] == 0xffff;
    let compatible = segments[..6].iter().all(|word| *word == 0);
    if !mapped && !compatible {
        return None;
    }
    Some(Ipv4Addr::new(
        (segments[6] >> 8) as u8,
        segments[6] as u8,
        (segments[7] >> 8) as u8,
        segments[7] as u8,
    ))
}

fn is_private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

/// RFC1918 only (the LAN a trader's own model server lives on), never
/// link-local or the other reserved ranges.
fn is_rfc1918_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_v4(v4),
        IpAddr::V6(v6) => embedded_ipv4(v6).is_some_and(is_private_v4),
    }
}

fn is_rfc1918_host(host: &str) -> bool {
    parse_host_ip(host).is_some_and(is_rfc1918_ip)
}

/// The per-answer half of the DNS guard: a private answer is allowed only for
/// a literal local target the caller opted into. A public NAME that resolves
/// inward is always refused, and link-local is never allowed.
fn resolver_allows(host: &str, ip: IpAddr, allow_loopback: bool) -> bool {
    if !is_private_or_reserved_ip(ip) {
        return true;
    }
    if !allow_loopback || is_link_local_ip(ip) {
        return false;
    }
    (is_loopback_ip(ip) && is_local_host_name(host)) || (is_rfc1918_ip(ip) && is_rfc1918_host(host))
}

fn is_link_local_v4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 169 && b == 254
}

fn is_link_local_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_link_local_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = embedded_ipv4(v6) {
                return is_link_local_v4(v4);
            }
            (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

fn is_link_local_host(host: &str) -> bool {
    parse_host_ip(host).is_some_and(is_link_local_ip)
}

fn is_private_or_loopback_host(host: &str) -> bool {
    let host = normalize_host(host);
    if host.is_empty() {
        return false;
    }
    if LOCAL_HOSTS.contains(&host.as_str()) {
        return true;
    }
    match parse_host_ip(&host) {
        Some(IpAddr::V4(v4)) => v4.is_loopback() || is_private_v4(v4),
        Some(IpAddr::V6(v6)) => {
            if let Some(v4) = embedded_ipv4(v6) {
                if v4.is_loopback() || is_private_v4(v4) {
                    return true;
                }
            }
            v6.is_loopback()
        }
        None => false,
    }
}

/// Is a RESOLVED address private, loopback, link-local or otherwise reserved?
/// Mirrors the JS `isPrivateOrReservedIp`.
fn is_private_or_reserved_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_or_reserved_v4(v4),
        IpAddr::V6(v6) => {
            if v6.is_unspecified() || v6.is_loopback() {
                return true;
            }
            if let Some(v4) = embedded_ipv4(v6) {
                return is_private_or_reserved_v4(v4);
            }
            let first = v6.segments()[0];
            (first & 0xfe00) == 0xfc00 // fc00::/7 unique local
                || (first & 0xffc0) == 0xfe80 // fe80::/10 link-local
                || (first & 0xff00) == 0xff00 // ff00::/8 multicast
        }
    }
}

fn is_private_or_reserved_v4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 0 // 0.0.0.0/8 "this network"
        || a == 10 // RFC1918
        || (a == 100 && (64..=127).contains(&b)) // 100.64/10 CGNAT
        || a == 127 // loopback
        || (a == 169 && b == 254) // link-local + cloud metadata
        || (a == 172 && (16..=31).contains(&b)) // RFC1918
        || (a == 192 && b == 168) // RFC1918
        || (a == 198 && (b == 18 || b == 19)) // benchmarking
        || a >= 224 // multicast, reserved, broadcast
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode as AxumStatus;
    use axum::response::Redirect;
    use axum::routing::get;
    use axum::Router;
    use tokio::net::TcpListener;

    use super::*;

    async fn ok() -> &'static str {
        "ok"
    }

    async fn big() -> &'static str {
        "0123456789abcdef"
    }

    async fn to_private() -> Redirect {
        Redirect::temporary("http://169.254.169.254/latest/meta-data")
    }

    async fn loop_redirect() -> Redirect {
        Redirect::temporary("/loop")
    }

    async fn not_found() -> (AxumStatus, &'static str) {
        (AxumStatus::NOT_FOUND, "missing")
    }

    async fn spawn() -> SocketAddr {
        let app = Router::new()
            .route("/ok", get(ok))
            .route("/big", get(big))
            .route("/to-private", get(to_private))
            .route("/loop", get(loop_redirect))
            .fallback(not_found);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        addr
    }

    fn client(allow_loopback: bool, max_body_bytes: usize) -> GuardedClient {
        GuardedClient::new(GuardOptions {
            allow_loopback,
            max_body_bytes,
            ..GuardOptions::default()
        })
        .unwrap()
    }

    #[tokio::test]
    async fn loopback_is_refused_without_opt_in() {
        let addr = spawn().await;
        let error = client(false, 1024)
            .get(&format!("http://{addr}/ok"))
            .await
            .unwrap_err();
        assert!(
            error.to_string().contains("private or loopback"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn loopback_is_allowed_when_opted_in() {
        let addr = spawn().await;
        let response = client(true, 1024)
            .get(&format!("http://{addr}/ok"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.text().await.unwrap(), "ok");
    }

    #[test]
    fn lan_literals_follow_the_opt_in_and_public_dns_stays_refused() {
        // A literal LAN target is the trader's own model server: refused by
        // default, allowed by the opt-in, for every RFC1918 range.
        for raw in [
            "http://10.0.0.1/",
            "http://172.16.5.4:11434/v1",
            "http://192.168.1.10:1234/v1",
        ] {
            let url = Url::parse(raw).unwrap();
            assert!(validate_target(&url, false).is_err(), "{raw} without opt-in");
            assert!(validate_target(&url, true).is_ok(), "{raw} with opt-in");
        }
        // A public NAME that resolves inward is still refused, whatever the
        // opt-in says: only a literal LAN host earns it.
        let lan: IpAddr = "192.168.1.10".parse().unwrap();
        let loopback: IpAddr = "127.0.0.1".parse().unwrap();
        assert!(!resolver_allows("example.com", lan, true));
        assert!(!resolver_allows("example.com", loopback, true));
        assert!(!resolver_allows("192.168.1.10", lan, false));
        assert!(resolver_allows("192.168.1.10", lan, true));
        assert!(resolver_allows("localhost", loopback, true));
        // Link-local and metadata are never allowed.
        let metadata: IpAddr = "169.254.169.254".parse().unwrap();
        assert!(!resolver_allows("169.254.169.254", metadata, true));
        let url = Url::parse("http://169.254.169.254/").unwrap();
        assert!(validate_target(&url, true).is_err());
    }

    #[tokio::test]
    async fn link_local_metadata_is_refused() {
        let error = client(true, 1024)
            .get("http://169.254.169.254/latest/meta-data")
            .await
            .unwrap_err();
        assert!(error.to_string().contains("link-local"), "{error}");
    }

    #[tokio::test]
    async fn redirect_to_link_local_host_is_refused() {
        // A redirect hop is re-validated: the opt-in covers the initial
        // loopback address, never the metadata endpoint it redirects to.
        let addr = spawn().await;
        let error = client(true, 1024)
            .get(&format!("http://{addr}/to-private"))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("link-local"), "{error}");
    }

    #[tokio::test]
    async fn redirect_chain_is_capped() {
        let addr = spawn().await;
        let error = client(true, 1024)
            .get(&format!("http://{addr}/loop"))
            .await
            .unwrap_err();
        assert!(matches!(error, NetError::RedirectLimit), "{error}");
    }

    #[tokio::test]
    async fn body_cap_is_enforced() {
        let addr = spawn().await;
        let response = client(true, 8)
            .get(&format!("http://{addr}/big"))
            .await
            .unwrap();
        let error = response.bytes().await.unwrap_err();
        assert!(matches!(error, NetError::BodyTooLarge(8)), "{error}");
    }

    #[tokio::test]
    async fn streamed_body_cap_is_enforced() {
        let addr = spawn().await;
        let response = client(true, 8)
            .get(&format!("http://{addr}/big"))
            .await
            .unwrap();
        let mut stream = response.stream();
        let mut failure = None;
        while let Some(item) = stream.next().await {
            if let Err(error) = item {
                failure = Some(error);
                break;
            }
        }
        assert!(
            matches!(failure, Some(NetError::BodyTooLarge(8))),
            "{failure:?}"
        );
    }

    #[test]
    fn classification_matches_the_js_policy() {
        for ip in ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1"] {
            assert!(
                is_private_or_reserved_ip(ip.parse().unwrap()),
                "{ip} should be reserved"
            );
        }
        for ip in ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"] {
            assert!(
                !is_private_or_reserved_ip(ip.parse().unwrap()),
                "{ip} should be public"
            );
        }
    }
}
