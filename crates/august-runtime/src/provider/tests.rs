use axum::body::Body;
use axum::http::{header, StatusCode as AxumStatus};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use reqwest::header::{ACCEPT, AUTHORIZATION};
use tokio::net::TcpListener;

use crate::net::GuardOptions;

use super::answer::extract_stop_reason_from_sse;
use super::request::encode_uri_component;
use super::stream::Utf8StreamDecoder;
use super::*;

// ── A local provider server ────────────────────────────────────────────

async fn spawn() -> std::net::SocketAddr {
    let app = Router::new()
        .route("/ok/chat/completions", post(ok_chat))
        .route("/ok/messages", post(ok_messages))
        .route("/stream/chat/completions", post(stream_chat))
        .route("/jsonstream/chat/completions", post(json_stream))
        .route("/slow/chat/completions", post(slow))
        .route("/err401/chat/completions", post(err_401_body))
        .route("/err401empty/chat/completions", post(err_401_empty))
        .route("/err403/chat/completions", post(err_403))
        .route("/err429/chat/completions", post(err_429))
        .route("/err500/chat/completions", post(err_500))
        .route("/plain400/chat/completions", post(plain_400))
        .route("/empty400/chat/completions", post(empty_400))
        .route("/pull/api/pull", post(pull))
        .fallback(|| async { (AxumStatus::NOT_FOUND, "missing") });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    addr
}

fn client() -> GuardedClient {
    GuardedClient::new(GuardOptions {
        allow_loopback: true,
        ..GuardOptions::default()
    })
    .unwrap()
}

async fn ok_chat() -> Json<Value> {
    Json(json!({
        "choices": [{
            "message": {
                "content": "hello",
                "reasoning_content": "why",
                "tool_calls": [{
                    "id": "call_1",
                    "function": { "name": "lookup", "arguments": "{\"q\":1}" }
                }]
            },
            "finish_reason": "tool_calls"
        }],
        "usage": { "prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5 }
    }))
}

async fn ok_messages() -> Json<Value> {
    Json(json!({
        "content": [
            { "type": "thinking", "thinking": "why" },
            { "type": "text", "text": "Checking." },
            { "type": "tool_use", "id": "toolu_1", "name": "lookup", "input": { "q": 1 } },
        ],
        "stop_reason": "tool_use",
        "usage": { "input_tokens": 3, "output_tokens": 2 }
    }))
}

async fn stream_chat() -> Response {
    let chunks: Vec<Result<Vec<u8>, std::convert::Infallible>> = vec![
        Ok(b"data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"think\"}}]}\n\n".to_vec()),
        Ok(b"data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"}}]}\n\n".to_vec()),
        Ok(b"data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2,\"total_tokens\":5}}\n\n".to_vec()),
        Ok(b"data: [DONE]\n\n".to_vec()),
    ];
    Response::builder()
        .header(header::CONTENT_TYPE, "text/event-stream")
        .body(Body::from_stream(futures_util::stream::iter(chunks)))
        .unwrap()
}

async fn json_stream() -> Json<Value> {
    Json(json!({ "choices": [{ "message": { "content": "buffered" } }] }))
}

async fn slow() -> &'static str {
    tokio::time::sleep(Duration::from_secs(30)).await;
    "late"
}

async fn err_401_body() -> impl IntoResponse {
    (
        AxumStatus::UNAUTHORIZED,
        r#"{"error":{"message":"bad key"}}"#,
    )
}

async fn err_401_empty() -> impl IntoResponse {
    (AxumStatus::UNAUTHORIZED, "")
}

async fn err_403() -> impl IntoResponse {
    (AxumStatus::FORBIDDEN, "")
}

async fn err_429() -> impl IntoResponse {
    (AxumStatus::TOO_MANY_REQUESTS, "")
}

async fn err_500() -> impl IntoResponse {
    (AxumStatus::INTERNAL_SERVER_ERROR, "")
}

async fn plain_400() -> impl IntoResponse {
    (AxumStatus::BAD_REQUEST, "  weird   body ")
}

async fn empty_400() -> impl IntoResponse {
    (AxumStatus::BAD_REQUEST, "")
}

async fn pull() -> Response {
    let chunks: Vec<Result<Vec<u8>, std::convert::Infallible>> = vec![
        Ok(b"{\"status\":\"pulling manifest\"}\n".to_vec()),
        Ok(b"{\"status\":\"downloading\",\"total\":10,\"completed\":5}\n".to_vec()),
        Ok(b"{\"status\":\"success\"}\n".to_vec()),
    ];
    Response::builder()
        .header(header::CONTENT_TYPE, "application/x-ndjson")
        .body(Body::from_stream(futures_util::stream::iter(chunks)))
        .unwrap()
}

fn chat_request(base: &str) -> ProviderRequest {
    ProviderRequest {
        config: ProviderConfig {
            base_url: base.to_string(),
            api_key: "sk-test".to_string(),
            api_format: "chat_completions".to_string(),
            selected_model: "gpt-test".to_string(),
            ..ProviderConfig::default()
        },
        messages: vec![json!({ "role": "user", "content": "hi" })],
        ..ProviderRequest::default()
    }
}

// ── providerRequestDetails: each wire format ──────────────────────────

#[test]
fn chat_completions_details_shape_the_wire() {
    let request = ProviderRequest {
        config: ProviderConfig {
            base_url: "https://api.example.com/v1/".to_string(),
            api_key: "sk-1".to_string(),
            api_format: "chat_completions".to_string(),
            selected_model: "gpt-4o".to_string(),
            ..ProviderConfig::default()
        },
        messages: vec![json!({ "role": "user", "content": "hi" })],
        max_tokens: Some(100),
        temperature: Some(0.2),
        json_mode: true,
        tools: Some(vec![json!({ "type": "function" })]),
        reasoning_effort: Some("high".to_string()),
        ..ProviderRequest::default()
    };
    let details = provider_request_details(&request).unwrap();
    assert_eq!(details.url, "https://api.example.com/v1/chat/completions");
    assert_eq!(
        details.headers.get(AUTHORIZATION).unwrap(),
        "Bearer sk-1"
    );
    let body = &details.body;
    assert_eq!(body["model"], "gpt-4o");
    assert_eq!(body["max_tokens"], 100);
    assert_eq!(body["temperature"], 0.2);
    assert_eq!(body["response_format"], json!({ "type": "json_object" }));
    assert_eq!(body["tools"], json!([{ "type": "function" }]));
    assert_eq!(body["tool_choice"], "auto");
    assert_eq!(body["messages"], json!([{ "role": "user", "content": "hi" }]));
}

#[test]
fn chat_completions_forwards_an_object_tool_choice_verbatim() {
    let object = json!({ "type": "function", "function": { "name": "get_chart_view" } });
    let request = ProviderRequest {
        config: ProviderConfig {
            base_url: "https://api.example.com/v1".to_string(),
            api_key: "sk-1".to_string(),
            api_format: "chat_completions".to_string(),
            selected_model: "gpt-4o".to_string(),
            ..ProviderConfig::default()
        },
        messages: vec![json!({ "role": "user", "content": "hi" })],
        tools: Some(vec![json!({ "type": "function" })]),
        tool_choice: Some(object.clone()),
        ..ProviderRequest::default()
    };
    let body = provider_request_details(&request).unwrap().body;
    assert_eq!(body["tool_choice"], object);
}

#[test]
fn chat_completions_stream_adds_stream_options_and_reasoning_flag() {
    let mut request = chat_request("https://api.deepseek.com/v1");
    request.stream = true;
    request.reasoning_effort = Some("high".to_string());
    let details = provider_request_details(&request).unwrap();
    assert_eq!(details.body["stream"], true);
    assert_eq!(
        details.body["stream_options"],
        json!({ "include_usage": true })
    );
    assert_eq!(details.body["include_reasoning"], true);
}

#[test]
fn messages_details_join_systems_and_enable_thinking() {
    let request = ProviderRequest {
        config: ProviderConfig {
            base_url: "https://api.anthropic.com/v1".to_string(),
            api_key: "sk-ant".to_string(),
            api_format: "messages".to_string(),
            selected_model: "claude-sonnet-4-20250514".to_string(),
            name: Some("Claude".to_string()),
            ..ProviderConfig::default()
        },
        messages: vec![
            json!({ "role": "system", "content": "one" }),
            json!({ "role": "system", "content": [{ "type": "text", "text": "two" }] }),
            json!({ "role": "user", "content": "hi" }),
            json!({ "role": "assistant", "content": [{ "type": "text", "text": "ok" }] }),
        ],
        max_tokens: Some(4096),
        ..ProviderRequest::default()
    };
    let details = provider_request_details(&request).unwrap();
    assert_eq!(details.url, "https://api.anthropic.com/v1/messages");
    assert_eq!(details.headers.get("x-api-key").unwrap(), "sk-ant");
    assert_eq!(
        details.headers.get("anthropic-version").unwrap(),
        ANTHROPIC_API_VERSION
    );
    assert_eq!(
        details
            .headers
            .get("anthropic-dangerous-direct-browser-access")
            .unwrap(),
        "true"
    );
    let body = &details.body;
    assert_eq!(
        body["system"],
        json!([{
            "type": "text",
            "text": "one\n\ntwo",
            "cache_control": { "type": "ephemeral" },
        }])
    );
    assert_eq!(
        body["messages"],
        json!([
            { "role": "user", "content": [{ "type": "text", "text": "hi" }] },
            { "role": "assistant", "content": [{ "type": "text", "text": "ok", "cache_control": { "type": "ephemeral" } }] },
        ])
    );
    assert_eq!(
        body["thinking"],
        json!({ "type": "enabled", "budget_tokens": 1433 })
    );
    assert!(body.get("temperature").is_none());
}

#[test]
fn messages_details_send_current_claude_its_own_settings_and_tools() {
    let request = ProviderRequest {
        config: ProviderConfig {
            base_url: "https://api.anthropic.com/v1".to_string(),
            api_key: "sk-ant".to_string(),
            api_format: "messages".to_string(),
            selected_model: "claude-opus-5-6".to_string(),
            ..ProviderConfig::default()
        },
        messages: vec![json!({ "role": "user", "content": "Read BTC" })],
        max_tokens: Some(16384),
        reasoning_effort: Some("high".to_string()),
        tools: Some(vec![json!({
            "type": "function",
            "function": {
                "name": "get_quote",
                "description": "Quote",
                "parameters": { "type": "object", "properties": {} },
            },
        })]),
        tool_choice: Some(json!("required")),
        ..ProviderRequest::default()
    };
    let body = provider_request_details(&request).unwrap().body;
    assert_eq!(
        body["thinking"],
        json!({ "type": "adaptive", "display": "summarized" })
    );
    assert_eq!(body["output_config"], json!({ "effort": "high" }));
    assert!(body.get("temperature").is_none());
    assert_eq!(body["tool_choice"], json!({ "type": "auto" }));
    assert_eq!(
        body["tools"],
        json!([{
            "name": "get_quote",
            "description": "Quote",
            "input_schema": { "type": "object", "properties": {} },
            "cache_control": { "type": "ephemeral" },
        }])
    );
}

#[test]
fn responses_details_shape_input_and_skip_temperature_with_reasoning() {
    let mut patch = Map::new();
    patch.insert("reasoning".to_string(), json!({ "effort": "high" }));
    let request = ProviderRequest {
        config: ProviderConfig {
            base_url: "https://api.openai.com/v1".to_string(),
            api_key: "sk".to_string(),
            api_format: "responses".to_string(),
            selected_model: "gpt-5".to_string(),
            ..ProviderConfig::default()
        },
        messages: vec![
            json!({ "role": "system", "content": "sys" }),
            json!({ "role": "user", "content": [
                { "type": "text", "text": "hi" },
                { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAA" } },
            ] }),
        ],
        max_tokens: Some(500),
        reasoning_patch: Some(patch),
        ..ProviderRequest::default()
    };
    let details = provider_request_details(&request).unwrap();
    assert_eq!(details.url, "https://api.openai.com/v1/responses");
    let body = &details.body;
    assert_eq!(body["instructions"], "sys");
    assert_eq!(body["max_output_tokens"], 500);
    assert_eq!(
        body["input"][0]["content"][1],
        json!({ "type": "input_image", "image_url": "data:image/png;base64,AAA" })
    );
    assert!(body.get("temperature").is_none());
    assert_eq!(body["reasoning"], json!({ "effort": "high" }));
}

#[test]
fn google_details_merge_roles_and_clamp_thinking() {
    let request = ProviderRequest {
        config: ProviderConfig {
            base_url: "https://generativelanguage.googleapis.com/v1beta".to_string(),
            api_key: "k".to_string(),
            api_format: "google".to_string(),
            selected_model: "models/gemini-2.5-pro".to_string(),
            ..ProviderConfig::default()
        },
        messages: vec![
            json!({ "role": "system", "content": "sys" }),
            json!({ "role": "user", "content": "hi" }),
            json!({ "role": "assistant", "content": "there" }),
            json!({ "role": "user", "content": "again" }),
        ],
        max_tokens: Some(8192),
        reasoning_effort: Some("high".to_string()),
        ..ProviderRequest::default()
    };
    let details = provider_request_details(&request).unwrap();
    assert_eq!(
        details.url,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent?key=k"
    );
    assert_eq!(details.headers.get("x-goog-api-key").unwrap(), "k");
    let body = &details.body;
    assert_eq!(
        body["contents"],
        json!([
            { "role": "user", "parts": [{ "text": "hi" }] },
            { "role": "model", "parts": [{ "text": "there" }] },
            { "role": "user", "parts": [{ "text": "again" }] },
        ])
    );
    assert_eq!(
        body["systemInstruction"],
        json!({ "parts": [{ "text": "sys" }] })
    );
    assert_eq!(
        body["generationConfig"]["thinkingConfig"],
        json!({ "includeThoughts": true, "thinkingBudget": 8191 })
    );
}

#[test]
fn google_stream_uses_the_sse_url_and_no_stream_field() {
    let mut request = ProviderRequest {
        config: ProviderConfig {
            base_url: "https://generativelanguage.googleapis.com/v1beta".to_string(),
            api_key: "k".to_string(),
            api_format: "google".to_string(),
            selected_model: "gemini-2.0-flash".to_string(),
            ..ProviderConfig::default()
        },
        messages: vec![json!({ "role": "user", "content": "hi" })],
        stream: true,
        ..ProviderRequest::default()
    };
    request.json_mode = false;
    let details = provider_request_details(&request).unwrap();
    assert_eq!(
        details.url,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse&key=k"
    );
    assert!(details.body.get("stream").is_none());
}

#[test]
fn details_reject_missing_model_and_unknown_format() {
    let request = ProviderRequest {
        config: ProviderConfig {
            base_url: "https://api.example.com/v1".to_string(),
            api_format: "chat_completions".to_string(),
            ..ProviderConfig::default()
        },
        ..ProviderRequest::default()
    };
    assert_eq!(
        provider_request_details(&request).unwrap_err().to_string(),
        "Choose a model before sending a provider request."
    );

    let request = ProviderRequest {
        config: ProviderConfig {
            base_url: "https://api.example.com/v1".to_string(),
            api_format: "carrier_pigeon".to_string(),
            selected_model: "m".to_string(),
            ..ProviderConfig::default()
        },
        ..ProviderRequest::default()
    };
    assert_eq!(
        provider_request_details(&request).unwrap_err().to_string(),
        "Unknown provider API format."
    );
}

#[test]
fn discovery_candidates_cover_v1_local_and_gemini() {
    let public = ProviderConfig {
        base_url: "https://api.example.com/v1".to_string(),
        api_key: "sk".to_string(),
        api_format: "chat_completions".to_string(),
        ..ProviderConfig::default()
    };
    let details = discover_provider_details(&public).unwrap();
    assert_eq!(
        details.urls,
        vec![
            "https://api.example.com/v1/models",
            "https://api.example.com/models",
        ]
    );
    assert_eq!(details.headers.get(ACCEPT).unwrap(), "application/json");

    let anthropic = ProviderConfig {
        base_url: "https://api.anthropic.com/v1".to_string(),
        api_key: "sk".to_string(),
        api_format: "messages".to_string(),
        ..ProviderConfig::default()
    };
    let details = discover_provider_details(&anthropic).unwrap();
    assert_eq!(
        details.urls,
        vec![
            "https://api.anthropic.com/v1/models?limit=1000",
            "https://api.anthropic.com/models?limit=1000",
        ]
    );

    let local = ProviderConfig {
        base_url: "http://127.0.0.1:11434/v1".to_string(),
        api_format: "chat_completions".to_string(),
        ..ProviderConfig::default()
    };
    let details = discover_provider_details(&local).unwrap();
    assert_eq!(
        details.urls,
        vec![
            "http://127.0.0.1:11434/v1/models",
            "http://127.0.0.1:11434/models",
            "http://127.0.0.1:11434/api/tags",
        ]
    );

    let gemini = ProviderConfig {
        base_url: "https://generativelanguage.googleapis.com/v1beta".to_string(),
        api_key: "k".to_string(),
        api_format: "google".to_string(),
        ..ProviderConfig::default()
    };
    let details = discover_provider_details(&gemini).unwrap();
    assert_eq!(
        details.urls,
        vec![
            "https://generativelanguage.googleapis.com/v1beta/models?key=k&pageSize=1000"
        ]
    );
    assert!(details.headers.get("authorization").is_none());
}

#[test]
fn discovery_requires_a_key_only_for_remote_hosts() {
    let remote = ProviderConfig {
        base_url: "https://api.example.com/v1".to_string(),
        ..ProviderConfig::default()
    };
    assert_eq!(
        discover_provider_details(&remote).unwrap_err().to_string(),
        "API key is required to discover models."
    );
    let local = ProviderConfig {
        base_url: "http://127.0.0.1:11434".to_string(),
        ..ProviderConfig::default()
    };
    assert!(discover_provider_details(&local).is_ok());
}

// ── Stream / non-stream against a local axum server ───────────────────

#[tokio::test]
async fn non_streaming_chat_parses_text_reasoning_usage_and_tool_calls() {
    let addr = spawn().await;
    let client = client();
    let request = chat_request(&format!("http://{addr}/ok"));
    let registry = CancellationRegistry::new();
    let response = send_provider_request(&client, &request, None, &registry)
        .await
        .unwrap();
    assert_eq!(response.text, "hello");
    assert_eq!(response.reasoning, "why");
    assert_eq!(
        response.usage,
        Some(TokenUsage {
            prompt_tokens: 3,
            completion_tokens: 2,
            total_tokens: 5,
        })
    );
    assert_eq!(response.finish_reason.as_deref(), Some("tool_calls"));
    assert_eq!(
        response.tool_calls,
        vec![ToolCall {
            id: "call_1".to_string(),
            name: "lookup".to_string(),
            arguments: json!({ "q": 1 }),
        }]
    );
    assert!(response.assistant_message.is_some());
    assert!(!registry.is_active("r1"));
}

#[tokio::test]
async fn non_streaming_messages_return_native_tool_calls() {
    let addr = spawn().await;
    let mut request = chat_request(&format!("http://{addr}/ok"));
    request.config.api_format = "messages".to_string();
    let registry = CancellationRegistry::new();
    let response = send_provider_request(&client(), &request, None, &registry)
        .await
        .unwrap();
    assert_eq!(response.text, "Checking.");
    assert_eq!(response.reasoning, "why");
    assert_eq!(response.finish_reason.as_deref(), Some("tool_use"));
    assert_eq!(
        response.tool_calls,
        vec![ToolCall {
            id: "toolu_1".to_string(),
            name: "lookup".to_string(),
            arguments: json!({ "q": 1 }),
        }]
    );
    assert_eq!(
        response.assistant_message.unwrap()["tool_calls"][0]["function"]["name"],
        "lookup"
    );
}

#[tokio::test]
async fn streaming_chat_forwards_chunks_and_finishes() {
    let addr = spawn().await;
    let client = client();
    let mut request = chat_request(&format!("http://{addr}/stream"));
    request.stream = true;
    request.request_id = Some("r1".to_string());
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
    let registry = CancellationRegistry::new();
    let response = send_provider_request(&client, &request, Some(&sender), &registry)
        .await
        .unwrap();
    assert_eq!(response.text, "Hi");
    assert_eq!(response.reasoning, "think");
    assert_eq!(response.finish_reason.as_deref(), Some("stop"));
    assert_eq!(
        response.usage,
        Some(TokenUsage {
            prompt_tokens: 3,
            completion_tokens: 2,
            total_tokens: 5,
        })
    );
    let mut chunks = Vec::new();
    while let Ok(chunk) = receiver.try_recv() {
        chunks.push(chunk);
    }
    assert_eq!(
        chunks,
        vec![
            ProviderChunk {
                request_id: Some("r1".to_string()),
                kind: "reasoning".to_string(),
                delta: "think".to_string(),
            },
            ProviderChunk {
                request_id: Some("r1".to_string()),
                kind: "text".to_string(),
                delta: "Hi".to_string(),
            },
        ]
    );
    assert!(!registry.is_active("r1"));
}

#[tokio::test]
async fn a_provider_that_ignores_stream_falls_back_to_the_buffered_parse() {
    let addr = spawn().await;
    let client = client();
    let mut request = chat_request(&format!("http://{addr}/jsonstream"));
    request.stream = true;
    request.request_id = Some("r1".to_string());
    let (sender, _receiver) = tokio::sync::mpsc::unbounded_channel();
    let registry = CancellationRegistry::new();
    let response = send_provider_request(&client, &request, Some(&sender), &registry)
        .await
        .unwrap();
    assert_eq!(response.text, "buffered");
}

// ── Cancellation ──────────────────────────────────────────────────────

#[tokio::test]
async fn cancelling_by_request_id_aborts_the_request() {
    let addr = spawn().await;
    let client = client();
    let request = chat_request(&format!("http://{addr}/slow"));
    let registry = CancellationRegistry::new();
    let cancel_task = async {
        while !registry.is_active("r1") {
            tokio::task::yield_now().await;
        }
        assert!(cancel_provider_chat(&registry, "r1"));
    };
    let request_with_id = ProviderRequest {
        request_id: Some("r1".to_string()),
        ..request
    };
    let (result, ()) = tokio::join!(
        send_provider_request(&client, &request_with_id, None, &registry),
        cancel_task
    );
    assert!(matches!(result, Err(ProviderError::Cancelled)), "{result:?}");
    assert!(!registry.cancel("r1"));
}

// ── Error-body mapping ────────────────────────────────────────────────

#[tokio::test]
async fn error_bodies_map_to_the_js_messages() {
    let addr = spawn().await;
    let client = client();
    let registry = CancellationRegistry::new();
    let cases = [
        ("err401", "bad key", 401),
        ("err401empty", "Invalid API key. Check your provider settings.", 401),
        (
            "err403",
            "Access denied. Check your provider permissions or credits.",
            403,
        ),
        ("err429", "Rate limit reached. Please wait and try again.", 429),
        ("err500", "Provider server error. Try again later.", 500),
        ("plain400", "weird body", 400),
        ("empty400", "Provider request failed (400).", 400),
    ];
    for (path, expected, expected_status) in cases {
        let request = chat_request(&format!("http://{addr}/{path}"));
        let error = send_provider_request(&client, &request, None, &registry)
            .await
            .unwrap_err();
        match error {
            ProviderError::Status { message, status } => {
                assert_eq!(message, expected, "{path}");
                assert_eq!(status, expected_status, "{path}");
            }
            other => panic!("{path}: expected a status error, got {other:?}"),
        }
    }
}

#[tokio::test]
async fn mid_stream_error_is_surfaced_with_its_status() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            Response::builder()
                .header(header::CONTENT_TYPE, "text/event-stream")
                .body(Body::from(
                    "data: {\"error\":{\"message\":\"rate limited\",\"status\":429}}\n\n",
                ))
                .unwrap()
        }),
    );
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = client();
    let mut request = chat_request(&format!("http://{addr}/v1"));
    request.stream = true;
    request.request_id = Some("r1".to_string());
    let (sender, _receiver) = tokio::sync::mpsc::unbounded_channel();
    let registry = CancellationRegistry::new();
    let error = send_provider_request(&client, &request, Some(&sender), &registry)
        .await
        .unwrap_err();
    match error {
        ProviderError::Stream { message, status } => {
            assert_eq!(message, "rate limited");
            assert_eq!(status, Some(429));
        }
        other => panic!("expected a stream error, got {other:?}"),
    }
}

// ── Local model pull ──────────────────────────────────────────────────

#[tokio::test]
async fn pull_streams_progress_and_reports_success() {
    let addr = spawn().await;
    let client = client();
    let request = PullRequest {
        base_url: format!("http://{addr}/pull"),
        model: "qwen2.5:7b".to_string(),
        request_id: "p1".to_string(),
    };
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
    let registry = CancellationRegistry::new();
    let outcome = pull_local_model(&client, &request, Some(&sender), &registry).await;
    assert_eq!(outcome, PullOutcome::success());
    let mut events = Vec::new();
    while let Ok(event) = receiver.try_recv() {
        events.push(event);
    }
    assert_eq!(events[0].status, "pulling manifest");
    assert_eq!(events[1].total, Some(10));
    assert_eq!(events[1].completed, Some(5));
    assert_eq!(events.last().unwrap().status, "success");
    assert!(!registry.is_active("p1"));
}

#[tokio::test]
async fn pull_refuses_remote_hosts_and_bad_model_names() {
    let client = client();
    let registry = CancellationRegistry::new();
    let remote = PullRequest {
        base_url: "https://example.com".to_string(),
        model: "qwen2.5:7b".to_string(),
        request_id: "p1".to_string(),
    };
    assert_eq!(
        pull_local_model(&client, &remote, None, &registry).await,
        PullOutcome::failure("Pull is only allowed from a local model server.")
    );
    let bad_model = PullRequest {
        base_url: "http://127.0.0.1:11434".to_string(),
        model: "../evil".to_string(),
        request_id: "p1".to_string(),
    };
    assert_eq!(
        pull_local_model(&client, &bad_model, None, &registry).await,
        PullOutcome::failure("That is not a model name Ollama accepts (e.g. qwen2.5:7b).")
    );
}

// ── Helpers ──────────────────────────────────────────────────────────

#[test]
fn sse_stop_reason_scans_finish_reason_stop_reason_and_incomplete() {
    assert_eq!(
        extract_stop_reason_from_sse(
            "data: {\"choices\":[{\"finish_reason\":\"length\"}]}\n\ndata: {\"choices\":[{\"finish_reason\":\"stop\"}]}"
        ),
        Some("stop".to_string())
    );
    assert_eq!(
        extract_stop_reason_from_sse("data: {\"stop_reason\":\"end_turn\"}"),
        Some("end_turn".to_string())
    );
    assert_eq!(
        extract_stop_reason_from_sse(
            "data: {\"status\":\"incomplete\",\"incomplete_details\":{\"reason\":\"max_output_tokens\"}}"
        ),
        Some("max_output_tokens".to_string())
    );
    assert_eq!(
        extract_stop_reason_from_sse("data: {\"status\":\"incomplete\"}"),
        Some("max_output_tokens".to_string())
    );
    assert_eq!(extract_stop_reason_from_sse("data: {}"), None);
}

#[test]
fn utf8_decoder_holds_an_incomplete_trailing_sequence() {
    let euro = "€".as_bytes();
    let mut decoder = Utf8StreamDecoder::default();
    let first = decoder.decode(&euro[..2]);
    assert_eq!(first, "");
    let second = decoder.decode(&euro[2..]);
    assert_eq!(second, "€");

    let mut decoder = Utf8StreamDecoder::default();
    assert_eq!(decoder.decode(&euro[..1]), "");
    assert_eq!(decoder.finish(), "\u{FFFD}");
}

#[test]
fn uri_component_matches_the_js_encoder() {
    assert_eq!(encode_uri_component("a b/c:d"), "a%20b%2Fc%3Ad");
    assert_eq!(encode_uri_component("k-1_2.3~"), "k-1_2.3~");
}
