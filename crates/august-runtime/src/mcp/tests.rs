use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{oneshot, Mutex};

use crate::net::NetError;

use super::{
    McpServerConfig, McpServerState, McpTransport, DEFAULT_TIMEOUT_MS, MAX_RESPONSE_BYTES,
    MAX_TOOL_PAGES, PRIMARY_PROTOCOL,
};
use super::host::McpHost;
use super::process::{command_is_safe, make_env};
use super::wire::{
    await_reply, collect_tool_pages, map_net_error, parse_rpc_body, request_duration,
    timeout_message, LineFramer,
};
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use tokio::net::TcpListener;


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
