//! Cross-module parity tests for the Rust backend.
//!
//! These drive the real modules together rather than re-testing each one in
//! isolation: the SSE parser over provider-style wires, the guarded client
//! against a local axum server, the file store through a tempfile directory and
//! the SSRF classification in the same flows.
//!
//! Expectations are ported from `tests/waveBStateAndSecurity.test.ts`,
//! `tests/waveC1DataAndSafety.test.ts` and `tests/streamingPipeline.test.ts`
//! where the Rust API exposes the same behaviour. The browser-side SSE parser
//! (which peels ` thinking` tags) is not the Rust port: `august_core::sse` is a
//! port of `electron/sseParser.cjs`, so only the Electron-parser expectations
//! are pinned here.

use std::net::SocketAddr;

use axum::http::header;
use axum::response::{IntoResponse, Redirect};
use axum::routing::get;
use axum::Router;
use serde_json::json;
use tokio::net::TcpListener;

use august_core::policy;
use august_core::sse::{create_sse_parser, SseEvent, SseParser};
use august_runtime::net::{GuardOptions, GuardedClient, NetError};
use august_runtime::store::{file_key_for, path_for_key, Store};

// ─── Local axum server ─────────────────────────────────────────────────────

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

/// A provider-style chat-completions stream: reasoning, a content-parts array,
/// a tool call split across frames, usage, and `[DONE]`.
async fn chat_stream() -> impl IntoResponse {
    let frames = [
        json!({"choices": [{"delta": {"reasoning": "Need the tape. ", "content": "Thinking. "}}]}),
        json!({"choices": [{"delta": {"content": [
            {"type": "thinking", "thinking": "deep"},
            {"type": "text", "text": "out"}
        ]}}]}),
        json!({"choices": [{"delta": {"tool_calls": [
            {"index": 0, "id": "call_1", "function": {"name": "get_price", "arguments": "{\"sym"}}
        ]}}]}),
        json!({
            "choices": [{"delta": {"tool_calls": [
                {"index": 0, "function": {"arguments": "bol\":\"BTCUSDT\"}"}}
            ]}}],
            "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}
        }),
    ];
    let mut body = String::new();
    for frame in frames {
        body.push_str("data: ");
        body.push_str(&frame.to_string());
        body.push_str("\n\n");
    }
    body.push_str("data: [DONE]\n\n");
    ([(header::CONTENT_TYPE, "text/event-stream")], body)
}

async fn spawn_app() -> SocketAddr {
    let app = Router::new()
        .route("/ok", get(ok))
        .route("/big", get(big))
        .route("/to-private", get(to_private))
        .route("/loop", get(loop_redirect))
        .route("/v1/chat/completions", get(chat_stream));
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

// ─── Policy parity ─────────────────────────────────────────────────────────

fn lookup(host: &str) -> Vec<String> {
    match host {
        "evil.example" => vec!["127.0.0.1".to_string()],
        "meta.example" => vec!["169.254.169.254".to_string()],
        "mixed.example" => vec!["1.1.1.1".to_string(), "10.0.0.1".to_string()],
        "empty.example" => Vec::new(),
        _ => vec!["93.184.216.34".to_string()],
    }
}

/// Port of the wave B SSRF expectations: address classification and the
/// resolved-URL guard (a NAME resolving inward is refused; a literal local
/// model server survives only with the loopback opt-in).
#[test]
fn policy_parity_matches_the_wave_b_ssrf_expectations() {
    for ip in [
        "127.0.0.1",
        "10.0.0.5",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.169.254",
        "0.0.0.0",
        "100.64.0.1",
        "::1",
        "::",
        "fc00::1",
        "fe80::1",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
    ] {
        assert!(policy::is_private_or_reserved_ip(ip), "{ip} must classify private/reserved");
    }
    for ip in ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"] {
        assert!(!policy::is_private_or_reserved_ip(ip), "{ip} must classify public");
    }

    // A NAME resolving inward is refused even when literal loopback is allowed.
    for url in [
        "https://evil.example/v1",
        "https://meta.example/v1",
        "https://mixed.example/v1",
        "https://empty.example/v1",
    ] {
        let error = policy::assert_safe_resolved_url(url, true, lookup).unwrap_err();
        assert!(error.starts_with("Blocked"), "{url}: {error}");
    }
    assert_eq!(
        policy::assert_safe_resolved_url("https://good.example/v1", false, lookup).unwrap(),
        vec!["93.184.216.34".to_string()]
    );

    // LM Studio / Ollama on literal loopback keeps working…
    assert_eq!(
        policy::assert_safe_resolved_url("http://127.0.0.1:1234/v1", true, lookup).unwrap(),
        vec!["127.0.0.1".to_string()]
    );
    assert_eq!(
        policy::assert_safe_resolved_url("http://localhost:11434/v1", true, lookup).unwrap(),
        vec!["localhost".to_string()]
    );
    // …and is still refused when the caller does not permit it.
    for url in ["http://127.0.0.1:1234/v1", "http://localhost:11434/v1"] {
        let error = policy::assert_safe_resolved_url(url, false, lookup).unwrap_err();
        assert_eq!(error, "Blocked: the target is a private or loopback address.");
    }
}

fn resolved_lookup(host: &str) -> Vec<String> {
    match host {
        "100.64.0.1" | "198.18.0.1" => vec![host.to_string()],
        "localhost." => vec!["127.0.0.1".to_string()],
        _ => vec!["93.184.216.34".to_string()],
    }
}

/// Port of the wave C1 forged-tool case: the shared policy refuses CGNAT,
/// benchmarking and trailing-dot localhost once the address is resolved.
#[test]
fn policy_parity_refuses_forged_tool_targets_once_resolved() {
    for ip in ["100.64.0.1", "198.18.0.1"] {
        assert!(policy::is_private_or_reserved_ip(ip), "{ip} must classify reserved");
    }
    for host in ["100.64.0.1", "198.18.0.1", "localhost."] {
        let url = format!("https://{host}/api/data");
        let error = policy::assert_safe_resolved_url(&url, false, resolved_lookup).unwrap_err();
        assert!(error.starts_with("Blocked"), "{host}: {error}");
    }
    assert!(
        policy::assert_safe_resolved_url("https://example.com/api/data", false, resolved_lookup)
            .is_ok()
    );
}

// ─── Store parity ─────────────────────────────────────────────────────────

/// Port of the wave C1 `getAllKeys` expectation: the file store lists its keys
/// and an escaped spelling still finds the stored key.
#[test]
fn store_parity_lists_preferences_by_prefix() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path());

    store.write("plain-browser-key", "x").unwrap();
    let alice = file_key_for("memory_files_v1_alice");
    let robert = file_key_for("memory_files_v1_Robert Ace_1");
    store.write(&alice, "{}").unwrap();
    store.write(&robert, "{}").unwrap();
    store.write("profiles/user_profile_v1_bob", "{}").unwrap();

    let all = store.list("");
    assert!(all.contains(&"plain-browser-key".to_string()));
    assert!(all.contains(&alice));
    assert!(all.contains(&robert));
    assert!(all.contains(&"profiles/user_profile_v1_bob".to_string()));

    let prefs = store.list("prefs/");
    assert!(prefs.iter().all(|key| !key.starts_with("profiles/")));
    // A caller that spells the username with a space still finds the file key.
    assert_eq!(
        store.list(&file_key_for("memory_files_v1_Robert Ace_")),
        vec![robert]
    );
}

/// Port of the wave C1 backup-restore case: the escaped file key is a valid
/// store key and round-trips.
#[test]
fn store_parity_accepts_the_escaped_file_key_spelling() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path());

    let canonical = "skill_revision_state_v1:alice";
    let escaped = file_key_for(canonical);
    assert_ne!(escaped, canonical);
    assert_eq!(escaped, "prefs/skill_revision_state_v1-3aalice");

    store.write(&escaped, r#"{"revision":3}"#).unwrap();
    assert_eq!(
        store.read(&escaped).unwrap().as_deref(),
        Some(r#"{"revision":3}"#)
    );
}

#[test]
fn store_parity_replaces_atomically_and_keeps_the_previous_version() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path());

    store.write("profiles/ada/notebook", "first").unwrap();
    store.write("profiles/ada/notebook", "second").unwrap();
    assert_eq!(
        store.read("profiles/ada/notebook").unwrap().as_deref(),
        Some("second")
    );

    let file = path_for_key(store.root(), "profiles/ada/notebook").unwrap();
    let mut backup = file.as_os_str().to_os_string();
    backup.push(".bak");
    assert_eq!(
        std::fs::read_to_string(std::path::PathBuf::from(backup)).unwrap(),
        "first"
    );

    store.remove("profiles/ada/notebook").unwrap();
    assert_eq!(store.read("profiles/ada/notebook").unwrap(), None);
}

/// Port of the wave C1 failed-migration case: a failed write never replaces the
/// bytes already on disk with a seed.
#[test]
fn store_parity_a_failed_write_keeps_the_loaded_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path());

    store
        .write("memory_files_v1_trader", "KEEP THE TRADER BYTES")
        .unwrap();
    let file = path_for_key(store.root(), "memory_files_v1_trader").unwrap();
    let mut tmp = file.as_os_str().to_os_string();
    tmp.push(".tmp");
    // A directory where the temp file belongs makes the write fail.
    std::fs::create_dir(std::path::PathBuf::from(tmp)).unwrap();

    let error = store.write("memory_files_v1_trader", "seed").unwrap_err();
    assert!(error.message().starts_with("write failed"), "{error}");
    assert_eq!(
        store.read("memory_files_v1_trader").unwrap().as_deref(),
        Some("KEEP THE TRADER BYTES")
    );
}

// ─── SSE parity ──────────────────────────────────────────────────────────

fn text(delta: &str) -> SseEvent {
    SseEvent::Text {
        delta: delta.to_string(),
    }
}

fn reasoning(delta: &str) -> SseEvent {
    SseEvent::Reasoning {
        delta: delta.to_string(),
    }
}

/// The Electron parser's google expectation from `streamingPipeline.test.ts`.
#[test]
fn sse_parity_google_thought_and_text_parts() {
    let mut parser = create_sse_parser("google");
    let result = parser.push(
        "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Thinking step\",\"thought\":true},{\"text\":\"Visible answer\"}]}}]}\n\n",
    );
    assert_eq!(
        result.events,
        vec![reasoning("Thinking step"), text("Visible answer")]
    );
    assert!(parser.finish().saw_data);
}

/// The Electron parser's single-newline SSE, bare NDJSON and content-array
/// expectation from `streamingPipeline.test.ts`.
#[test]
fn sse_parity_single_newline_ndjson_and_content_array_parts() {
    let mut parser = create_sse_parser("chat_completions");
    let first = parser.push(
        "data: {\"choices\":[{\"delta\":{\"content\":[{\"type\":\"reasoning\",\"text\":\"R1 \"},{\"type\":\"text\",\"text\":\"V1 \"}]}}]}\n",
    );
    assert_eq!(first.events, vec![reasoning("R1 "), text("V1 ")]);
    let second = parser.push("{\"choices\":[{\"delta\":{\"content\":\"NDJSON\"}}]}\n");
    assert_eq!(second.events, vec![text("NDJSON")]);
    assert!(parser.finish().saw_data);
}

#[test]
fn sse_parity_multiline_data_crlf_and_done() {
    let mut parser = create_sse_parser("chat_completions");
    let first = parser.push("data: {\"choices\":[{\"delta\":\n");
    assert!(first.events.is_empty());
    let second = parser.push("data: {\"content\":\"split\"}}]}\n\n");
    assert_eq!(second.events, vec![text("split")]);

    let mut parser = create_sse_parser("chat_completions");
    let first = parser.push("data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\r");
    assert!(first.events.is_empty());
    let second = parser.push("\n\r\n");
    assert_eq!(second.events, vec![text("a")]);

    let mut parser = create_sse_parser("chat_completions");
    assert!(parser.push("data: [DONE]\n\n").done);
    assert!(parser.finish().saw_data);
}

#[test]
fn sse_parity_surfaces_mid_stream_errors_as_events() {
    let mut parser = create_sse_parser("chat_completions");
    let result = parser.push("data: {\"error\":{\"message\":\"rate limited\",\"status\":429}}\n\n");
    assert_eq!(
        result.events,
        vec![SseEvent::Error {
            message: "rate limited".to_string(),
            status: Some(429),
        }]
    );
    assert!(result.done);

    let mut parser = create_sse_parser("messages");
    let result = parser.push(
        "data: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n",
    );
    assert_eq!(
        result.events,
        vec![SseEvent::Error {
            message: "Overloaded".to_string(),
            status: None,
        }]
    );
    assert!(result.done);
}

#[test]
fn sse_parity_messages_wire_accumulates_tool_calls_and_usage() {
    let mut parser = create_sse_parser("messages");
    assert!(parser
        .push("event: message_start\ndata: {\"type\":\"message_start\"}\n\n")
        .events
        .is_empty());
    parser.push(
        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"lookup\"}}\n\n",
    );
    parser.push(
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"q\\\":\"}}\n\n",
    );
    parser.push(
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"rust\\\"}\"}}\n\n",
    );
    let thought = parser.push(
        "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"hmm\"}}\n\n",
    );
    assert_eq!(thought.events, vec![reasoning("hmm")]);
    let answer = parser.push(
        "data: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"text_delta\",\"text\":\"Answer\"}}\n\n",
    );
    assert_eq!(answer.events, vec![text("Answer")]);
    parser.push(
        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":7}}\n\n",
    );

    let finished = parser.finish();
    assert!(finished.saw_data);
    assert_eq!(finished.usage, Some(json!({"output_tokens": 7})));
    assert_eq!(finished.tool_calls.len(), 1);
    assert_eq!(finished.tool_calls[0].id, "toolu_1");
    assert_eq!(finished.tool_calls[0].name, "lookup");
    assert_eq!(finished.tool_calls[0].arguments, json!({"q": "rust"}));
}

fn feed_all(parser: &mut SseParser, wire: &str) -> (Vec<SseEvent>, bool) {
    let chars: Vec<char> = wire.chars().collect();
    let mut events = Vec::new();
    let mut done = false;
    for chunk in chars.chunks(7) {
        let piece: String = chunk.iter().collect();
        let result = parser.push(&piece);
        events.extend(result.events);
        done |= result.done;
    }
    (events, done)
}

// ─── Guarded client over the local server ────────────────────────────────

#[tokio::test]
async fn guarded_client_loopback_needs_the_opt_in() {
    let addr = spawn_app().await;
    let error = client(false, 1024)
        .get(&format!("http://{addr}/ok"))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("private or loopback"), "{error}");

    let response = client(true, 1024)
        .get(&format!("http://{addr}/ok"))
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(response.text().await.unwrap(), "ok");
}

#[tokio::test]
async fn guarded_client_revalidates_every_redirect_hop() {
    let addr = spawn_app().await;

    // Every hop is re-validated: the opt-in covers the initial loopback
    // address, never the link-local metadata endpoint it redirects to.
    let error = client(true, 1024)
        .get(&format!("http://{addr}/to-private"))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("link-local"), "{error}");

    let error = client(true, 1024)
        .get(&format!("http://{addr}/loop"))
        .await
        .unwrap_err();
    assert!(matches!(error, NetError::RedirectLimit), "{error}");
}

#[tokio::test]
async fn guarded_client_refuses_metadata_and_plain_http_to_a_public_host() {
    // Link-local is refused before any socket is opened.
    let error = client(true, 1024)
        .get("http://169.254.169.254/latest/meta-data")
        .await
        .unwrap_err();
    assert!(error.to_string().contains("link-local"), "{error}");

    // Plain HTTP is only for a private/loopback host.
    let error = client(true, 1024)
        .get("http://93.184.216.34/")
        .await
        .unwrap_err();
    assert!(error.to_string().contains("provider URL policy"), "{error}");
}

#[tokio::test]
async fn guarded_client_caps_the_streamed_body() {
    let addr = spawn_app().await;
    let response = client(true, 8)
        .get(&format!("http://{addr}/big"))
        .await
        .unwrap();
    let error = response.bytes().await.unwrap_err();
    assert!(matches!(error, NetError::BodyTooLarge(8)), "{error}");
}

// ─── End to end: store → policy → guarded client → SSE parser ────────────

#[tokio::test]
async fn provider_config_flows_from_the_store_through_policy_into_a_guarded_stream() {
    let addr = spawn_app().await;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path());
    let base_url = format!("http://{addr}/v1");
    let config = json!({"baseUrl": base_url, "apiFormat": "chat_completions"}).to_string();
    store.write("providers/mock", &config).unwrap();

    let loaded: serde_json::Value =
        serde_json::from_str(&store.read("providers/mock").unwrap().unwrap()).unwrap();
    let base = loaded["baseUrl"].as_str().unwrap();
    assert_eq!(policy::normalize_provider_url(base).unwrap(), base);
    assert_eq!(
        policy::assert_safe_resolved_url(base, true, |_| vec!["127.0.0.1".to_string()]).unwrap(),
        vec!["127.0.0.1".to_string()]
    );
    assert_eq!(store.list("providers/"), vec!["providers/mock".to_string()]);

    let response = client(true, 1024)
        .get(&format!("{base}/chat/completions"))
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    let wire = response.text().await.unwrap();

    let mut parser = create_sse_parser("chat_completions");
    let (events, done) = feed_all(&mut parser, &wire);
    assert_eq!(
        events,
        vec![
            reasoning("Need the tape. "),
            text("Thinking. "),
            reasoning("deep"),
            text("out"),
        ]
    );
    assert!(done);

    let finished = parser.finish();
    assert!(finished.saw_data);
    assert_eq!(
        finished.usage,
        Some(json!({"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}))
    );
    assert_eq!(finished.tool_calls.len(), 1);
    assert_eq!(finished.tool_calls[0].id, "call_1");
    assert_eq!(finished.tool_calls[0].name, "get_price");
    assert_eq!(finished.tool_calls[0].arguments, json!({"symbol": "BTCUSDT"}));
}
