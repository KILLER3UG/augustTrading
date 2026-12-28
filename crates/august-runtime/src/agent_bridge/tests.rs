use std::fs;
use std::net::SocketAddr;
use std::net::TcpListener as StdTcpListener;
use std::sync::Arc;
use std::sync::atomic::AtomicU16;
use std::sync::atomic::Ordering;
use std::time::Duration;

use axum::http::header;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::sync::mpsc;

use super::{AgentBridge, PORT_TRIES};
use super::client_files::{
    first_native_client, native_client_files, preferred_client_paths,
};
use super::config::AgentScope;
use super::host::{BridgeRequest, ChannelHost};

const TOKEN: &str = "0123456789abcdef0123456789abcdef";

/// Whether something listens on this port. A refused connection can take seconds on Windows,
/// while a listener answers at once, so the timeout is short and all ports are checked
/// together.
async fn is_listening(port: u16) -> bool {
    tokio::time::timeout(
        Duration::from_millis(50),
        tokio::net::TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))),
    )
    .await
    .is_ok_and(|res| res.is_ok())
}

/// The first of `PORT_TRIES` free ports. They are below the range the system uses for port 0,
/// so another test's server cannot land on one.
fn free_port() -> u16 {
    static NEXT: AtomicU16 = AtomicU16::new(20_000);
    loop {
        let first = NEXT.fetch_add(PORT_TRIES, Ordering::Relaxed);
        assert!(first < 32_000, "no free port range left for this test");
        if (0..PORT_TRIES).all(|offset| StdTcpListener::bind(("127.0.0.1", first + offset)).is_ok()) {
            return first;
        }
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
    let listening: Vec<u16> = futures_util::future::join_all(probes)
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
    for (port, open) in futures_util::future::join_all(after_probes).await {
        assert!(!open, "port {port} still accepting after stop");
    }
}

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
