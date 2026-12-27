//! Port of `electron/providerTransport.cjs` (plus the Ollama pull handlers
//! that lived beside it in `electron/main.cjs`).
//!
//! This module owns the provider wire: model discovery, request shaping for
//! the four API formats, the streamed SSE consumer, cancellation keyed by
//! request id, and the local-model pull. The HTTP hop itself is
//! [`august_runtime::net::GuardedClient`]; the URL/thinking policy is
//! [`august_core::policy`]; the SSE delta parser is [`august_core::sse`].
//!
//! The semantics follow the JavaScript exactly (defaults, error strings and
//! edge cases included). Two constants live here because the Rust policy
//! module does not export them: the Anthropic API version and the Ollama tags
//! path.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::time::{Duration, Instant};

use august_core::anthropic_messages;
use august_core::policy::{self, AnthropicThinkingInput};
use august_core::sse::{create_sse_parser, SseEvent, SseParser};
use futures_util::{Stream, StreamExt};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE};
use serde::Serialize;
use serde_json::{json, Map, Value};
use thiserror::Error;
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

use crate::net::{GuardedClient, HttpRequest, HttpResponse, NetError};

/// The Anthropic API version header value.
pub const ANTHROPIC_API_VERSION: &str = "2023-06-01";

/// The Ollama model-list path appended to a local base URL for discovery.
pub const OLLAMA_TAGS_PATH: &str = "/api/tags";

/// Wall-clock budget for one provider request phase (headers, body or stream),
/// matching the browser's stream budget.
pub const PROVIDER_STREAM_TIMEOUT: Duration = Duration::from_secs(300);

/// Wall-clock budget for one discovery candidate URL.
pub const PROVIDER_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(15);

/// The provider settings a request needs.
#[derive(Debug, Clone, Default)]
pub struct ProviderConfig {
    pub base_url: String,
    pub api_key: String,
    /// `chat_completions`, `messages`, `responses` or `google`.
    pub api_format: String,
    pub selected_model: String,
    pub name: Option<String>,
    /// The provider's manual `thinkingCapable` flag.
    pub thinking_capable: Option<bool>,
}

/// A pre-resolved JSON schema request.
#[derive(Debug, Clone)]
pub struct JsonSchema {
    pub name: Option<String>,
    pub schema: Value,
}

/// One provider chat request, the Rust shape of the renderer's bridge object.
#[derive(Debug, Clone, Default)]
pub struct ProviderRequest {
    pub request_id: Option<String>,
    pub config: ProviderConfig,
    /// Raw message objects (`{role, content, …}`), passed through unchanged
    /// for the OpenAI chat format.
    pub messages: Vec<Value>,
    pub max_tokens: Option<i64>,
    pub temperature: Option<f64>,
    pub json_mode: bool,
    pub json_schema: Option<JsonSchema>,
    pub tools: Option<Vec<Value>>,
    pub tool_choice: Option<serde_json::Value>,
    pub reasoning_effort: Option<String>,
    /// Wire fields translated from the composer's effort tier.
    pub reasoning_patch: Option<Map<String, Value>>,
    pub stream: bool,
}

/// The shaped request: where to send it, with which headers, and the body.
#[derive(Debug, Clone)]
pub struct RequestDetails {
    pub url: String,
    pub headers: HeaderMap,
    pub body: Value,
}

/// Token counts normalized from either OpenAI-style `usage` or Gemini's
/// `usageMetadata`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub total_tokens: i64,
}

/// A native tool call in the renderer's shape.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

/// The final answer of a provider request.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderResponse {
    pub text: String,
    pub reasoning: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<TokenUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<ToolCall>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assistant_message: Option<Value>,
}

/// A live delta forwarded to the UI over the chunk channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderChunk {
    pub request_id: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    pub delta: String,
}

/// Errors a provider request can produce.
#[derive(Debug, Error)]
pub enum ProviderError {
    /// A configuration/URL/shape error, carrying the user-facing message.
    #[error("{0}")]
    Config(String),
    /// The provider answered with a non-success HTTP status.
    #[error("{message}")]
    Status { message: String, status: u16 },
    /// The provider reported an error mid-stream.
    #[error("{message}")]
    Stream {
        message: String,
        status: Option<u16>,
    },
    /// The trader cancelled the request.
    #[error("This operation was aborted")]
    Cancelled,
    /// The request phase exceeded [`PROVIDER_STREAM_TIMEOUT`].
    #[error("Provider request timed out.")]
    Timeout,
    /// The underlying guarded HTTP client failed.
    #[error(transparent)]
    Net(#[from] NetError),
}

impl ProviderError {
    /// Whether the trader cancelled the request.
    pub fn is_cancelled(&self) -> bool {
        matches!(self, Self::Cancelled)
    }
}

/// Cancellation tokens for provider requests in flight, keyed by request id.
#[derive(Clone, Debug, Default)]
pub struct CancellationRegistry {
    inner: std::sync::Arc<std::sync::Mutex<HashMap<String, CancellationToken>>>,
}

impl CancellationRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a fresh token for `request_id`, replacing any previous one.
    pub fn register(&self, request_id: &str) -> CancellationToken {
        let token = CancellationToken::new();
        self.lock().insert(request_id.to_string(), token.clone());
        token
    }

    /// Cancel one request. Returns false when nothing was in flight.
    pub fn cancel(&self, request_id: &str) -> bool {
        match self.lock().remove(request_id) {
            Some(token) => {
                token.cancel();
                true
            }
            None => false,
        }
    }

    /// Release a request's token once its bytes are in.
    pub fn release(&self, request_id: &str) {
        self.lock().remove(request_id);
    }

    /// Whether a request with this id is currently registered.
    pub fn is_active(&self, request_id: &str) -> bool {
        self.lock().contains_key(request_id)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, CancellationToken>> {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Cancel an in-flight provider chat, the Rust shape of `provider:cancel`.
pub fn cancel_provider_chat(registry: &CancellationRegistry, request_id: &str) -> bool {
    registry.cancel(request_id)
}

/// What model discovery resolved to.
#[derive(Debug, Clone)]
pub struct DiscoveryDetails {
    pub urls: Vec<String>,
    pub headers: HeaderMap,
}

/// The final answer of one discovery chain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveryResult {
    pub ok: bool,
    pub status: u16,
    pub body: String,
}

fn insert_header(headers: &mut HeaderMap, name: &str, value: impl AsRef<str>) {
    let Ok(name) = HeaderName::from_bytes(name.as_bytes()) else {
        return;
    };
    let Ok(value) = HeaderValue::from_str(value.as_ref()) else {
        return;
    };
    headers.insert(name, value);
}

fn header_text(headers: &HeaderMap, name: &HeaderName) -> String {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string()
}

/// Validate + normalize a configured provider base URL.
pub fn normalize_provider_url(url: &str) -> Result<String, ProviderError> {
    policy::normalize_provider_url(url).map_err(ProviderError::Config)
}

fn is_google_gemini_base_url(base_url: &str) -> bool {
    base_url.to_lowercase().contains("generativelanguage")
}

/// `encodeURIComponent`: unreserved characters plus the JS extras stay literal.
fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// The whole list on one page: a refresh removes the models a provider no
/// longer lists, so it must not mistake page one for everything. Google sends 50
/// and Anthropic 20 unless asked (1000 is the ceiling of both). Same rule as
/// `src/utils/modelListRequest.ts`.
fn get_discovery_candidate_urls(base_url: &str, is_gemini: bool, api_key: &str) -> Vec<String> {
    if is_gemini {
        return vec![format!(
            "{}/models?key={}&pageSize=1000",
            base_url.trim_end_matches('/'),
            encode_uri_component(api_key)
        )];
    }
    let page = match reqwest::Url::parse(base_url) {
        Ok(url) if url.host_str() == Some("api.anthropic.com") => "?limit=1000",
        _ => "",
    };
    let mut urls = vec![format!("{base_url}/models{page}")];
    if let Some(without_v1) = base_url.strip_suffix("/v1") {
        if !without_v1.is_empty() {
            urls.push(format!("{without_v1}/models{page}"));
        }
    } else {
        urls.push(format!("{base_url}/v1/models{page}"));
    }
    if policy::is_local_base_url(base_url) {
        let root = base_url.strip_suffix("/v1").unwrap_or(base_url);
        urls.push(format!("{root}{OLLAMA_TAGS_PATH}"));
    }
    let mut seen = HashSet::new();
    urls.retain(|url| seen.insert(url.clone()));
    urls
}

/// The candidate URLs and headers for model discovery.
pub fn discover_provider_details(config: &ProviderConfig) -> Result<DiscoveryDetails, ProviderError> {
    let base_url = normalize_provider_url(&config.base_url)?;
    let api_key = config.api_key.trim().to_string();
    // Local model servers answer /models with no auth; remote providers
    // still require a key.
    if api_key.is_empty() && !policy::is_local_base_url(&config.base_url) {
        return Err(ProviderError::Config(
            "API key is required to discover models.".to_string(),
        ));
    }
    let is_gemini = config.api_format == "google" || is_google_gemini_base_url(&base_url);
    let is_anthropic = config.api_format == "messages" && !is_gemini;
    let urls = get_discovery_candidate_urls(&base_url, is_gemini, &api_key);
    let mut headers = HeaderMap::new();
    insert_header(&mut headers, "accept", "application/json");
    if is_anthropic {
        insert_header(&mut headers, "x-api-key", &api_key);
        insert_header(&mut headers, "anthropic-version", ANTHROPIC_API_VERSION);
    } else if !is_gemini && !api_key.is_empty() && api_key != "not-needed" {
        insert_header(&mut headers, "authorization", format!("Bearer {api_key}"));
    }
    Ok(DiscoveryDetails { urls, headers })
}

/// Try each discovery candidate URL in order. A 404 moves to the next
/// candidate; anything else (or success) ends the chain.
pub async fn send_discover_request(
    client: &GuardedClient,
    config: &ProviderConfig,
) -> Result<DiscoveryResult, ProviderError> {
    let details = discover_provider_details(config)?;
    let mut last = DiscoveryResult {
        ok: false,
        status: 0,
        body: String::new(),
    };
    let mut timed_out = false;

    for url in details.urls {
        let mut request = HttpRequest::get(&url);
        for (name, value) in &details.headers {
            request = request.header(name.clone(), value.clone());
        }
        let outcome = tokio::time::timeout(PROVIDER_DISCOVERY_TIMEOUT, async {
            let response = client.stream(request).await?;
            let ok = response.status().is_success();
            let status = response.status().as_u16();
            let body = response.text().await?;
            Ok::<_, NetError>((ok, status, body))
        })
        .await;
        match outcome {
            Err(_) => {
                timed_out = true;
                last = DiscoveryResult {
                    ok: false,
                    status: 0,
                    body: "This operation was aborted".to_string(),
                };
            }
            Ok(Err(error)) => {
                last = DiscoveryResult {
                    ok: false,
                    status: 0,
                    body: error.to_string(),
                };
            }
            Ok(Ok((ok, status, body))) => {
                last = DiscoveryResult { ok, status, body };
                if ok || status != 404 {
                    return Ok(last);
                }
            }
        }
    }
    if timed_out {
        return Err(ProviderError::Config(
            "Model discovery timed out — check the base URL.".to_string(),
        ));
    }
    Ok(last)
}

/// Whether this request opts into streaming: the renderer asked for it, it is
/// not a JSON-mode call, and the format has a streamable wire.
pub fn stream_requested(request: &ProviderRequest) -> bool {
    request.stream
        && !request.json_mode
        && request.json_schema.is_none()
        && matches!(
            request.config.api_format.as_str(),
            "chat_completions" | "messages" | "responses" | "google"
        )
}

/// Shape the provider wire request for the configured format.
pub fn provider_request_details(request: &ProviderRequest) -> Result<RequestDetails, ProviderError> {
    let config = &request.config;
    let format = config.api_format.as_str();
    let base_url = normalize_provider_url(&config.base_url)?;
    let messages = &request.messages;
    let model = config.selected_model.trim().to_string();
    if model.is_empty() {
        return Err(ProviderError::Config(
            "Choose a model before sending a provider request.".to_string(),
        ));
    }

    let mut headers = HeaderMap::new();
    insert_header(&mut headers, "content-type", "application/json");
    let api_key = config.api_key.trim().to_string();
    let stream = stream_requested(request);
    let mut body = Map::new();
    let url;

    match format {
        "chat_completions" | "openai" => {
            url = format!("{base_url}/chat/completions");
            if !api_key.is_empty() && api_key != "not-needed" {
                insert_header(&mut headers, "authorization", format!("Bearer {api_key}"));
            }
            body.insert("model".to_string(), json!(model));
            body.insert("messages".to_string(), Value::Array(messages.clone()));
            body.insert(
                "max_tokens".to_string(),
                json!(request.max_tokens.unwrap_or(4096)),
            );
            body.insert(
                "temperature".to_string(),
                json!(request.temperature.unwrap_or(0.7)),
            );
            policy::request_reasoning_side_channel(
                &config.base_url,
                &config.selected_model,
                request.reasoning_effort.as_deref().unwrap_or(""),
                &mut body,
            );
            let schema_applied = match &request.json_schema {
                Some(schema) if js_truthy(&schema.schema) => {
                    body.insert(
                        "response_format".to_string(),
                        json!({
                            "type": "json_schema",
                            "json_schema": {
                                "name": schema.name.clone().unwrap_or_else(|| "august_json".to_string()),
                                "strict": false,
                                "schema": schema.schema,
                            },
                        }),
                    );
                    true
                }
                _ => false,
            };
            if !schema_applied && request.json_mode {
                body.insert(
                    "response_format".to_string(),
                    json!({ "type": "json_object" }),
                );
            }
            if let Some(tools) = &request.tools {
                if !tools.is_empty() {
                    body.insert("tools".to_string(), Value::Array(tools.clone()));
                    // Forward the trader's choice verbatim: a plain string
                    // ("auto", "none", a named tool) or the object form
                    // ({ type: "function", function: { name } }). An empty
                    // string is "unset", exactly as the JS treated it.
                    let choice = request
                        .tool_choice
                        .clone()
                        .filter(|choice| !choice.as_str().map(str::is_empty).unwrap_or(false))
                        .unwrap_or_else(|| serde_json::Value::String("auto".to_string()));
                    body.insert("tool_choice".to_string(), choice);
                }
            }
            policy::drop_unsupported_claude_params(&mut body);
        }
        "messages" => {
            url = format!("{base_url}/messages");
            if !api_key.is_empty() {
                insert_header(&mut headers, "x-api-key", &api_key);
            }
            insert_header(&mut headers, "anthropic-version", ANTHROPIC_API_VERSION);
            insert_header(
                &mut headers,
                "anthropic-dangerous-direct-browser-access",
                "true",
            );
            // EVERY system row, in order, joined once with two newlines.
            let system_text = messages
                .iter()
                .filter(|message| message.get("role").and_then(Value::as_str) == Some("system"))
                .map(|message| content_to_text(message.get("content").unwrap_or(&Value::Null)))
                .filter(|text| !text.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n");
            body.insert("model".to_string(), json!(model));
            body.insert(
                "max_tokens".to_string(),
                json!(request.max_tokens.unwrap_or(4096)),
            );
            let tool_continuation = anthropic_messages::insert_conversation(
                &mut body,
                messages,
                request.tools.as_deref().unwrap_or_default(),
                request.tool_choice.as_ref(),
                policy::can_force_tool_call(
                    Some(&model),
                    config.name.as_deref(),
                    config.thinking_capable,
                ),
            );
            if !system_text.is_empty() {
                if let Some(system) = policy::anthropic_cached_system(&system_text) {
                    body.insert("system".to_string(), system);
                }
            }
            policy::apply_anthropic_cache_policy(&mut body);
            let thinking = policy::anthropic_thinking_fields(&AnthropicThinkingInput {
                model_id: Some(&model),
                display_name: config.name.as_deref(),
                capability_override: config.thinking_capable,
                max_tokens: request.max_tokens,
                temperature: request.temperature,
                json_mode: request.json_mode,
                reasoning_effort: request.reasoning_effort.as_deref(),
                tool_continuation,
            });
            if let Some(temperature) = thinking.temperature {
                body.insert("temperature".to_string(), json!(temperature));
            }
            if let Some(thinking) = thinking.thinking {
                body.insert("thinking".to_string(), thinking);
            }
            if let Some(output_config) = thinking.output_config {
                body.insert("output_config".to_string(), output_config);
            }
        }
        "responses" => {
            url = format!("{base_url}/responses");
            if !api_key.is_empty() {
                insert_header(&mut headers, "authorization", format!("Bearer {api_key}"));
            }
            let system_text = messages
                .iter()
                .filter(|message| message.get("role").and_then(Value::as_str) == Some("system"))
                .map(|message| content_to_text(message.get("content").unwrap_or(&Value::Null)))
                .filter(|text| !text.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n");
            let input = messages
                .iter()
                .filter(|message| message.get("role").and_then(Value::as_str) != Some("system"))
                .map(|message| {
                    let content = message.get("content").unwrap_or(&Value::Null);
                    let shaped = match content {
                        Value::String(text) => Value::String(text.clone()),
                        Value::Array(parts) => Value::Array(
                            parts
                                .iter()
                                .map(|part| {
                                    if part.get("type").and_then(Value::as_str) == Some("text") {
                                        json!({
                                            "type": "input_text",
                                            "text": part.get("text").cloned().unwrap_or(Value::Null),
                                        })
                                    } else {
                                        json!({
                                            "type": "input_image",
                                            "image_url": part
                                                .get("image_url")
                                                .and_then(|image| image.get("url"))
                                                .cloned()
                                                .unwrap_or(Value::Null),
                                        })
                                    }
                                })
                                .collect(),
                        ),
                        other => other.clone(),
                    };
                    json!({
                        "role": message.get("role").cloned().unwrap_or(Value::Null),
                        "content": shaped,
                    })
                })
                .collect::<Vec<_>>();
            body.insert("model".to_string(), json!(model));
            body.insert("input".to_string(), Value::Array(input));
            if !system_text.is_empty() {
                body.insert("instructions".to_string(), json!(system_text));
            }
            body.insert(
                "max_output_tokens".to_string(),
                json!(request.max_tokens.unwrap_or(4096)),
            );
            let reasoning_patch_present = request
                .reasoning_patch
                .as_ref()
                .and_then(|patch| patch.get("reasoning"))
                .is_some_and(js_truthy);
            if !reasoning_patch_present {
                body.insert(
                    "temperature".to_string(),
                    json!(request.temperature.unwrap_or(0.7)),
                );
            }
        }
        "google" => {
            let gemini_model = model.strip_prefix("models/").unwrap_or(&model).to_string();
            url = if stream {
                format!(
                    "{base_url}/models/{}:streamGenerateContent?alt=sse&key={}",
                    encode_uri_component(&gemini_model),
                    encode_uri_component(&api_key)
                )
            } else {
                format!(
                    "{base_url}/models/{}:generateContent?key={}",
                    encode_uri_component(&gemini_model),
                    encode_uri_component(&api_key)
                )
            };
            if !api_key.is_empty() {
                insert_header(&mut headers, "x-goog-api-key", &api_key);
            }
            let mut system_bits = Vec::new();
            let mut contents: Vec<Value> = Vec::new();
            for message in messages {
                let role = message.get("role").and_then(Value::as_str).unwrap_or("");
                if role == "system" {
                    let text = content_to_text(message.get("content").unwrap_or(&Value::Null));
                    if !text.is_empty() {
                        system_bits.push(text);
                    }
                    continue;
                }
                let parts = to_gemini_parts(message.get("content").unwrap_or(&Value::Null));
                if parts.is_empty() {
                    continue;
                }
                let gemini_role = if role == "assistant" || role == "model" {
                    "model"
                } else {
                    "user"
                };
                if let Some(last) = contents.last_mut() {
                    if last.get("role").and_then(Value::as_str) == Some(gemini_role) {
                        if let Some(array) = last.get_mut("parts").and_then(Value::as_array_mut) {
                            array.extend(parts);
                            continue;
                        }
                    }
                }
                contents.push(json!({ "role": gemini_role, "parts": parts }));
            }
            if contents.is_empty() {
                let text = if system_bits.is_empty() {
                    " ".to_string()
                } else {
                    system_bits.join("\n\n")
                };
                contents.push(json!({ "role": "user", "parts": [{ "text": text }] }));
                system_bits.clear();
            } else if contents[0].get("role").and_then(Value::as_str) != Some("user") {
                contents.insert(
                    0,
                    json!({ "role": "user", "parts": [{ "text": "Continue." }] }),
                );
            }
            let mut generation = Map::new();
            generation.insert(
                "temperature".to_string(),
                json!(request.temperature.unwrap_or(0.7)),
            );
            generation.insert(
                "maxOutputTokens".to_string(),
                json!(request.max_tokens.unwrap_or(4096)),
            );
            if request.json_mode {
                generation.insert(
                    "responseMimeType".to_string(),
                    json!("application/json"),
                );
            }
            let thinking_cap = match request.max_tokens {
                Some(tokens) if tokens != 0 => tokens,
                _ => 4096,
            };
            if let Some(thinking) = policy::gemini_thinking_params(
                request.json_mode,
                Some(&gemini_model),
                request.reasoning_effort.as_deref(),
                Some(thinking_cap),
            ) {
                generation.insert("thinkingConfig".to_string(), thinking);
            }
            body.insert("contents".to_string(), Value::Array(contents));
            body.insert(
                "generationConfig".to_string(),
                Value::Object(generation),
            );
            if !system_bits.is_empty() {
                body.insert(
                    "systemInstruction".to_string(),
                    json!({ "parts": [{ "text": system_bits.join("\n\n") }] }),
                );
            }
        }
        _ => {
            return Err(ProviderError::Config(
                "Unknown provider API format.".to_string(),
            ));
        }
    }

    // Merge the renderer's effort-tier wire fields into whatever shape the
    // format built. Absent means no change.
    if let Some(patch) = &request.reasoning_patch {
        for (key, value) in patch {
            body.insert(key.clone(), value.clone());
        }
    }

    // Stream opt-in AFTER the patch so a patch key cannot overwrite it.
    if stream {
        if format != "google" {
            body.insert("stream".to_string(), Value::Bool(true));
        }
        if format == "chat_completions" || format == "openai" {
            body.insert("stream_options".to_string(), json!({ "include_usage": true }));
        }
    }

    Ok(RequestDetails {
        url,
        headers,
        body: Value::Object(body),
    })
}

fn content_to_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
            .map(|part| part.get("text").map(js_string).unwrap_or_default())
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

fn image_mime(header: &str, allow_jpg: bool) -> String {
    let lower = header.to_lowercase();
    let Some(rest) = lower.strip_prefix("image/") else {
        return "image/png".to_string();
    };
    let kind: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .collect();
    let valid = match kind.as_str() {
        "png" | "jpeg" | "webp" | "gif" => true,
        "jpg" => allow_jpg,
        _ => false,
    };
    if !valid {
        return "image/png".to_string();
    }
    if kind == "jpg" {
        "image/jpeg".to_string()
    } else {
        format!("image/{kind}")
    }
}

fn data_url_parts(url: &str) -> Option<(&str, &str)> {
    if !url.starts_with("data:") {
        return None;
    }
    let comma = url.find(',')?;
    Some((&url[5..comma], &url[comma + 1..]))
}

fn to_gemini_parts(content: &Value) -> Vec<Value> {
    match content {
        Value::String(text) => {
            if text.is_empty() {
                Vec::new()
            } else {
                vec![json!({ "text": text })]
            }
        }
        Value::Array(items) => items
            .iter()
            .map(|part| {
                if part.get("type").and_then(Value::as_str) == Some("text") {
                    return json!({ "text": part.get("text").cloned().unwrap_or(Value::Null) });
                }
                let url = part
                    .get("image_url")
                    .and_then(|image| image.get("url"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if let Some((header, data)) = data_url_parts(url) {
                    json!({
                        "inlineData": {
                            "mimeType": image_mime(header, true),
                            "data": data,
                        }
                    })
                } else if !url.is_empty() {
                    json!({ "text": format!("[image: {url}]") })
                } else {
                    json!({ "text": "" })
                }
            })
            .filter(|part| {
                part.get("text").is_some_and(js_truthy) || part.get("inlineData").is_some()
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn parse_gemini_response(data: &Value) -> (String, String) {
    let mut texts = Vec::new();
    let mut thoughts = Vec::new();
    if let Some(candidates) = data.get("candidates").and_then(Value::as_array) {
        for candidate in candidates {
            let Some(parts) = candidate
                .get("content")
                .and_then(|content| content.get("parts"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            for part in parts {
                let Some(text) = part.get("text").and_then(Value::as_str) else {
                    continue;
                };
                if text.is_empty() {
                    continue;
                }
                if part.get("thought").is_some_and(js_truthy) {
                    thoughts.push(text);
                } else {
                    texts.push(text);
                }
            }
        }
    }
    (
        texts.join("\n").trim().to_string(),
        thoughts.join("\n").trim().to_string(),
    )
}

fn parse_provider_error_body(raw: &str) -> String {
    let parsed: Value = if raw.is_empty() {
        json!({})
    } else {
        match serde_json::from_str(raw) {
            Ok(value) => value,
            Err(_) => return truncate_utf16(&collapse_whitespace(raw), 300),
        }
    };
    let message = parsed
        .get("error")
        .and_then(|error| error.get("message"))
        .or_else(|| {
            parsed
                .get("error")
                .and_then(|error| error.get("error"))
                .and_then(|error| error.get("message"))
        })
        .or_else(|| parsed.get("message"))
        .or_else(|| parsed.get("detail"));
    match message {
        Some(Value::String(text)) => truncate_utf16(text.trim(), 300),
        _ => String::new(),
    }
}

fn collapse_whitespace(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn token_number(value: Option<&Value>) -> i64 {
    let number = match value {
        None | Some(Value::Null) => 0.0,
        Some(Value::Bool(true)) => 1.0,
        Some(Value::Bool(false)) => 0.0,
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Array(items)) => {
            if items.is_empty() {
                0.0
            } else {
                token_number(items.first()) as f64
            }
        }
        Some(Value::Object(_)) => f64::NAN,
    };
    if number.is_finite() {
        number as i64
    } else {
        0
    }
}

fn extract_token_usage(data: &Value) -> Option<TokenUsage> {
    if let Some(usage) = data.get("usage").filter(|value| value.is_object()) {
        let prompt = token_number(
            usage
                .get("prompt_tokens")
                .or_else(|| usage.get("input_tokens")),
        );
        let completion = token_number(
            usage
                .get("completion_tokens")
                .or_else(|| usage.get("output_tokens")),
        );
        let total = token_number(usage.get("total_tokens"));
        if prompt == 0 && completion == 0 && total == 0 {
            return None;
        }
        return Some(TokenUsage {
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: if total == 0 { prompt + completion } else { total },
        });
    }
    if let Some(meta) = data.get("usageMetadata").filter(|value| value.is_object()) {
        let prompt = token_number(meta.get("promptTokenCount"));
        let completion = token_number(meta.get("candidatesTokenCount"));
        let total = token_number(meta.get("totalTokenCount"));
        if prompt == 0 && completion == 0 && total == 0 {
            return None;
        }
        return Some(TokenUsage {
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: if total == 0 { prompt + completion } else { total },
        });
    }
    None
}

fn extract_stop_reason(data: &Value) -> Option<String> {
    if !data.is_object() {
        return None;
    }
    if let Some(reason) = data
        .pointer("/choices/0/finish_reason")
        .and_then(Value::as_str)
        .filter(|reason| !reason.is_empty())
    {
        return Some(reason.to_string());
    }
    if let Some(reason) = data
        .get("stop_reason")
        .and_then(Value::as_str)
        .filter(|reason| !reason.is_empty())
    {
        return Some(reason.to_string());
    }
    let status = data
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_lowercase();
    if status == "incomplete" {
        let why = data
            .pointer("/incomplete_details/reason")
            .and_then(Value::as_str)
            .filter(|why| !why.is_empty());
        return Some(why.unwrap_or("max_output_tokens").to_string());
    }
    if !status.is_empty() && status != "completed" {
        return Some(status);
    }
    if let Some(reason) = data
        .pointer("/candidates/0/finishReason")
        .and_then(Value::as_str)
        .filter(|reason| !reason.is_empty())
    {
        return Some(reason.to_string());
    }
    None
}

/// Same signal, recovered from accumulated SSE text for a streamed turn.
fn extract_stop_reason_from_sse(raw: &str) -> Option<String> {
    if raw.is_empty() {
        return None;
    }
    if let Some(found) = last_quoted_value(raw, "finish_reason") {
        return Some(found);
    }
    if let Some(found) = last_quoted_value(raw, "stop_reason") {
        return Some(found);
    }
    if contains_key_value(raw, "status", "incomplete") {
        return Some(
            incomplete_reason(raw).unwrap_or_else(|| "max_output_tokens".to_string()),
        );
    }
    None
}

fn last_quoted_value(raw: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let bytes = raw.as_bytes();
    let mut found = None;
    let mut search = 0usize;
    while let Some(relative) = raw[search..].find(&needle) {
        let key_start = search + relative;
        let mut index = key_start + needle.len();
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index >= bytes.len() || bytes[index] != b':' {
            search = key_start + needle.len();
            continue;
        }
        index += 1;
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index >= bytes.len() || bytes[index] != b'"' {
            search = key_start + needle.len();
            continue;
        }
        index += 1;
        let Some(end) = raw[index..].find('"') else {
            break;
        };
        let value = &raw[index..index + end];
        if !value.is_empty() {
            found = Some(value.to_string());
        }
        search = index + end + 1;
    }
    found
}

fn contains_key_value(raw: &str, key: &str, expected: &str) -> bool {
    let needle = format!("\"{key}\"");
    let bytes = raw.as_bytes();
    let mut search = 0usize;
    while let Some(relative) = raw[search..].find(&needle) {
        let key_start = search + relative;
        let mut index = key_start + needle.len();
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index < bytes.len() && bytes[index] == b':' {
            index += 1;
            while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                index += 1;
            }
            if index < bytes.len() && bytes[index] == b'"' {
                index += 1;
                if let Some(end) = raw[index..].find('"') {
                    if &raw[index..index + end] == expected {
                        return true;
                    }
                }
            }
        }
        search = key_start + needle.len();
    }
    false
}

fn incomplete_reason(raw: &str) -> Option<String> {
    let key = "\"incomplete_details\"";
    let start = raw.find(key)? + key.len();
    let end = raw[start..].find('}').map(|offset| start + offset)?;
    last_quoted_value(&raw[start..end], "reason")
}

// ─── Streaming ─────────────────────────────────────────────────────────────

/// Incremental UTF-8 decoder: holds an incomplete trailing sequence until the
/// next chunk (or the final flush), matching `TextDecoder` with
/// `{stream:true}`.
#[derive(Debug, Default)]
struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    fn decode(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    out.push_str(text);
                    self.pending.clear();
                    break;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    if valid > 0 {
                        out.push_str(
                            std::str::from_utf8(&self.pending[..valid]).unwrap_or_default(),
                        );
                    }
                    match error.error_len() {
                        Some(len) => {
                            out.push('\u{FFFD}');
                            self.pending.drain(..valid + len);
                        }
                        None => {
                            self.pending.drain(..valid);
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    fn finish(&mut self) -> String {
        let tail = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        tail
    }
}

#[derive(Debug, Clone)]
struct StreamError {
    message: String,
    status: Option<u16>,
}

#[derive(Debug)]
struct StreamOutcome {
    text: String,
    reasoning: String,
    tool_calls: Vec<ToolCall>,
    usage: Option<Value>,
    saw_data: bool,
    raw: String,
    stop_reason: Option<String>,
    error: Option<StreamError>,
}

fn send_chunk(
    sender: Option<&UnboundedSender<ProviderChunk>>,
    request_id: Option<&str>,
    kind: &str,
    delta: &str,
) {
    if let Some(sender) = sender {
        let _ = sender.send(ProviderChunk {
            request_id: request_id.map(str::to_owned),
            kind: kind.to_string(),
            delta: delta.to_string(),
        });
    }
}

fn emit_events(
    events: Vec<SseEvent>,
    request_id: Option<&str>,
    sender: Option<&UnboundedSender<ProviderChunk>>,
    text: &mut String,
    reasoning: &mut String,
    stream_error: &mut Option<StreamError>,
) {
    for event in events {
        match event {
            SseEvent::Error { message, status } => {
                *stream_error = Some(StreamError {
                    message: if message.is_empty() {
                        "the provider reported an error mid-stream".to_string()
                    } else {
                        message
                    },
                    status,
                });
            }
            SseEvent::Text { delta } => {
                text.push_str(&delta);
                send_chunk(sender, request_id, "text", &delta);
            }
            SseEvent::Reasoning { delta } => {
                reasoning.push_str(&delta);
                send_chunk(sender, request_id, "reasoning", &delta);
            }
        }
    }
}

async fn consume_stream_loop<S>(
    mut stream: S,
    mut parser: SseParser,
    request_id: Option<&str>,
    sender: Option<&UnboundedSender<ProviderChunk>>,
) -> Result<StreamOutcome, NetError>
where
    S: Stream<Item = Result<Vec<u8>, NetError>> + Unpin,
{
    let mut decoder = Utf8StreamDecoder::default();
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut raw = String::new();
    let mut terminal = false;
    let mut stream_error: Option<StreamError> = None;

    while let Some(item) = stream.next().await {
        let chunk = item?;
        let chunk_text = decoder.decode(&chunk);
        raw.push_str(&chunk_text);
        let out = parser.push(&chunk_text);
        emit_events(
            out.events,
            request_id,
            sender,
            &mut text,
            &mut reasoning,
            &mut stream_error,
        );
        if out.done {
            terminal = true;
            break;
        }
    }
    if !terminal {
        // Flush the decoder: an incomplete multi-byte sequence at the end of
        // the body would otherwise be lost.
        let tail = decoder.finish();
        if !tail.is_empty() {
            raw.push_str(&tail);
            let out = parser.push(&tail);
            emit_events(
                out.events,
                request_id,
                sender,
                &mut text,
                &mut reasoning,
                &mut stream_error,
            );
        }
    }
    let fin = parser.finish();
    emit_events(
        fin.events,
        request_id,
        sender,
        &mut text,
        &mut reasoning,
        &mut stream_error,
    );

    Ok(StreamOutcome {
        text,
        reasoning,
        tool_calls: fin
            .tool_calls
            .into_iter()
            .map(|call| ToolCall {
                id: call.id,
                name: call.name,
                arguments: call.arguments,
            })
            .collect(),
        usage: fin.usage,
        saw_data: terminal || fin.saw_data,
        stop_reason: extract_stop_reason_from_sse(&raw),
        raw,
        error: stream_error,
    })
}

async fn consume_provider_stream(
    response: HttpResponse,
    api_format: &str,
    request_id: Option<&str>,
    sender: Option<&UnboundedSender<ProviderChunk>>,
    cancel: &CancellationToken,
) -> Result<StreamOutcome, ProviderError> {
    let stream = response.stream();
    let parser = create_sse_parser(api_format);
    tokio::select! {
        _ = cancel.cancelled() => Err(ProviderError::Cancelled),
        result = tokio::time::timeout(
            PROVIDER_STREAM_TIMEOUT,
            consume_stream_loop(stream, parser, request_id, sender),
        ) => match result {
            Err(_) => Err(ProviderError::Timeout),
            Ok(Err(error)) => Err(ProviderError::Net(error)),
            Ok(Ok(outcome)) => Ok(outcome),
        }
    }
}

fn is_event_stream_content_type(content_type: &str) -> bool {
    let content_type = content_type.to_lowercase();
    content_type.contains("text/event-stream") || !content_type.contains("application/json")
}

// ─── Request execution ─────────────────────────────────────────────────────

async fn guarded_phase<T, F>(cancel: &CancellationToken, future: F) -> Result<T, ProviderError>
where
    F: Future<Output = Result<T, NetError>>,
{
    tokio::select! {
        _ = cancel.cancelled() => Err(ProviderError::Cancelled),
        result = tokio::time::timeout(PROVIDER_STREAM_TIMEOUT, future) => match result {
            Err(_) => Err(ProviderError::Timeout),
            Ok(Err(error)) => Err(ProviderError::Net(error)),
            Ok(Ok(value)) => Ok(value),
        }
    }
}

async fn fetch_provider(
    client: &GuardedClient,
    url: &str,
    headers: &HeaderMap,
    body: &Map<String, Value>,
    cancel: &CancellationToken,
) -> Result<HttpResponse, ProviderError> {
    let bytes = serde_json::to_vec(&Value::Object(body.clone())).unwrap_or_default();
    let mut request = HttpRequest::post(url, bytes);
    for (name, value) in headers {
        request = request.header(name.clone(), value.clone());
    }
    guarded_phase(cancel, client.stream(request)).await
}

/// Send one provider chat request, streaming deltas to `sender` when asked.
pub async fn send_provider_request(
    client: &GuardedClient,
    request: &ProviderRequest,
    sender: Option<&UnboundedSender<ProviderChunk>>,
    registry: &CancellationRegistry,
) -> Result<ProviderResponse, ProviderError> {
    let cancel = match &request.request_id {
        Some(request_id) => registry.register(request_id),
        None => CancellationToken::new(),
    };
    let result = send_provider_request_inner(client, request, sender, &cancel).await;
    if let Some(request_id) = &request.request_id {
        registry.release(request_id);
    }
    result
}

async fn send_provider_request_inner(
    client: &GuardedClient,
    request: &ProviderRequest,
    sender: Option<&UnboundedSender<ProviderChunk>>,
    cancel: &CancellationToken,
) -> Result<ProviderResponse, ProviderError> {
    let RequestDetails {
        url,
        headers,
        body,
    } = provider_request_details(request)?;
    let body = body.as_object().cloned().unwrap_or_default();
    let mut stream_active = stream_requested(request);
    let is_json_request = request.json_mode || request.json_schema.is_some();

    let mut response = fetch_provider(client, &url, &headers, &body, cancel).await?;
    let mut status = response.status().as_u16();
    let mut ok = response.status().is_success();

    // Degrade chain for JSON modes: json_schema -> json_object -> none.
    if !ok
        && is_json_request
        && matches!(status, 400 | 422)
        && body.contains_key("response_format")
    {
        let mut fallback = body.clone();
        let is_schema = fallback
            .get("response_format")
            .and_then(|format| format.get("type"))
            .and_then(Value::as_str)
            == Some("json_schema");
        if is_schema && request.json_mode {
            fallback.insert("response_format".to_string(), json!({ "type": "json_object" }));
        } else {
            fallback.remove("response_format");
        }
        response = fetch_provider(client, &url, &headers, &fallback, cancel).await?;
        status = response.status().as_u16();
        ok = response.status().is_success();
        if !ok && matches!(status, 400 | 422) && fallback.contains_key("response_format") {
            fallback.remove("response_format");
            response = fetch_provider(client, &url, &headers, &fallback, cancel).await?;
            status = response.status().as_u16();
            ok = response.status().is_success();
        }
    }

    // Stream degrade chain: drop stream_options, include_reasoning,
    // temperature, then stream itself.
    if stream_active && !ok && matches!(status, 400 | 422) {
        let mut active = body.clone();
        if active.contains_key("stream_options") {
            active.remove("stream_options");
            response = fetch_provider(client, &url, &headers, &active, cancel).await?;
            status = response.status().as_u16();
            ok = response.status().is_success();
        }
        if !ok
            && matches!(status, 400 | 422)
            && active.contains_key("include_reasoning")
        {
            active.remove("include_reasoning");
            response = fetch_provider(client, &url, &headers, &active, cancel).await?;
            status = response.status().as_u16();
            ok = response.status().is_success();
        }
        if !ok
            && matches!(status, 400 | 422)
            && active.contains_key("temperature")
            && (active.get("reasoning").is_some_and(js_truthy)
                || active.get("thinking").is_some_and(js_truthy)
                || active.get("reasoning_effort").is_some_and(js_truthy))
        {
            active.remove("temperature");
            response = fetch_provider(client, &url, &headers, &active, cancel).await?;
            status = response.status().as_u16();
            ok = response.status().is_success();
        }
        if !ok && matches!(status, 400 | 422) {
            let mut retry = active.clone();
            retry.remove("stream");
            retry.remove("stream_options");
            response = fetch_provider(client, &url, &headers, &retry, cancel).await?;
            status = response.status().as_u16();
            ok = response.status().is_success();
            stream_active = false;
        }
    }

    if !stream_active && !ok && matches!(status, 400 | 422) && body.contains_key("include_reasoning")
    {
        let mut retry = body.clone();
        retry.remove("include_reasoning");
        response = fetch_provider(client, &url, &headers, &retry, cancel).await?;
        status = response.status().as_u16();
        ok = response.status().is_success();
    }
    if !stream_active
        && !ok
        && matches!(status, 400 | 422)
        && body.contains_key("temperature")
        && (body.get("reasoning").is_some_and(js_truthy)
            || body.get("thinking").is_some_and(js_truthy)
            || body.get("reasoning_effort").is_some_and(js_truthy))
    {
        let mut retry = body.clone();
        retry.remove("temperature");
        response = fetch_provider(client, &url, &headers, &retry, cancel).await?;
        status = response.status().as_u16();
        ok = response.status().is_success();
    }

    let mut data = Value::Object(Map::new());

    let content_type = header_text(response.headers(), &CONTENT_TYPE);
    let (response, raw_text) = if stream_active
        && ok
        && request.request_id.is_some()
        && sender.is_some()
        && is_event_stream_content_type(&content_type)
    {
        let api_format = request.config.api_format.clone();
        let stream_out = consume_provider_stream(
            response,
            &api_format,
            request.request_id.as_deref(),
            sender,
            cancel,
        )
        .await?;
        if let Some(error) = stream_out.error {
            return Err(ProviderError::Stream {
                message: error.message,
                status: error.status,
            });
        }
        if stream_out.saw_data {
            // Normalize the parser's RAW usage before it reaches the ledger.
            let usage = extract_token_usage(&json!({ "usage": stream_out.usage }));
            if !stream_out.tool_calls.is_empty() {
                let assistant = json!({
                    "role": "assistant",
                    "content": stream_out.text,
                    "tool_calls": stream_out
                        .tool_calls
                        .iter()
                        .enumerate()
                        .map(|(index, call)| {
                            let id = if call.id.is_empty() {
                                format!("call_{index}")
                            } else {
                                call.id.clone()
                            };
                            let arguments = if call.arguments.is_null() {
                                "{}".to_string()
                            } else {
                                serde_json::to_string(&call.arguments)
                                    .unwrap_or_else(|_| "{}".to_string())
                            };
                            json!({
                                "id": id,
                                "type": "function",
                                "function": { "name": call.name, "arguments": arguments },
                            })
                        })
                        .collect::<Vec<_>>(),
                });
                return Ok(ProviderResponse {
                    text: stream_out.text,
                    reasoning: stream_out.reasoning,
                    usage,
                    finish_reason: stream_out.stop_reason,
                    tool_calls: stream_out.tool_calls,
                    assistant_message: Some(assistant),
                });
            }
            return Ok(ProviderResponse {
                text: stream_out.text,
                reasoning: stream_out.reasoning,
                usage,
                finish_reason: stream_out.stop_reason,
                tool_calls: Vec::new(),
                assistant_message: None,
            });
        }
        // The provider ignored stream:true and answered with one JSON body.
        (None, stream_out.raw)
    } else {
        (Some(response), String::new())
    };

    let mut raw_text = match response {
        Some(response) => guarded_phase(cancel, response.text()).await?,
        None => raw_text,
    };
    if !raw_text.is_empty() {
        if let Ok(parsed) = serde_json::from_str::<Value>(&raw_text) {
            data = parsed;
        }
    }

    if ok && is_json_request && body.contains_key("response_format") {
        let message = data
            .pointer("/choices/0/message")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let split =
            policy::split_chat_content_payload(message.get("content").unwrap_or(&Value::Null));
        let fields = policy::extract_reasoning_fields(&message);
        let reasoning =
            policy::merge_reasoning_parts(&[fields.as_str(), split.reasoning.as_str()], "\n");
        if split.text.is_empty() && reasoning.is_empty() {
            let mut fallback = body.clone();
            fallback.remove("response_format");
            let retried = fetch_provider(client, &url, &headers, &fallback, cancel).await?;
            status = retried.status().as_u16();
            ok = retried.status().is_success();
            raw_text = guarded_phase(cancel, retried.text()).await?;
            data = if raw_text.is_empty() {
                Value::Object(Map::new())
            } else {
                serde_json::from_str(&raw_text).unwrap_or_else(|_| Value::Object(Map::new()))
            };
        }
    }

    if !ok {
        let parsed = parse_provider_error_body(&raw_text);
        let message = if !parsed.is_empty() {
            parsed
        } else {
            match status {
                401 => "Invalid API key. Check your provider settings.".to_string(),
                403 => "Access denied. Check your provider permissions or credits.".to_string(),
                429 => "Rate limit reached. Please wait and try again.".to_string(),
                status if status >= 500 => "Provider server error. Try again later.".to_string(),
                status => format!("Provider request failed ({status})."),
            }
        };
        return Err(ProviderError::Status { message, status });
    }

    let mut text = String::new();
    let mut reasoning = String::new();
    // OpenAI-shaped, whichever format the answer came in.
    let mut raw_tool_calls: Vec<Value> = Vec::new();
    match request.config.api_format.as_str() {
        "messages" => {
            text = match data.get("content") {
                Some(Value::Array(blocks)) => blocks
                    .iter()
                    .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
                    .map(|block| block.get("text").and_then(Value::as_str).unwrap_or(""))
                    .collect::<Vec<_>>()
                    .join("\n"),
                _ => data
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            };
            if let Some(Value::Array(blocks)) = data.get("content") {
                let mut thinking_blocks = Vec::new();
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) == Some("thinking") {
                        if let Some(thinking) = block.get("thinking").and_then(Value::as_str) {
                            let thinking = thinking.trim();
                            if !thinking.is_empty() {
                                thinking_blocks.push(thinking.to_string());
                            }
                        }
                    }
                }
                if blocks
                    .iter()
                    .any(|block| block.get("type").and_then(Value::as_str) == Some("redacted_thinking"))
                {
                    thinking_blocks.push("[Thinking redacted by provider]".to_string());
                }
                reasoning = thinking_blocks.join("\n");
            }
            raw_tool_calls = anthropic_messages::tool_calls(data.get("content"));
        }
        "responses" => {
            if let Some(output_text) = data.get("output_text").and_then(Value::as_str) {
                text = output_text.to_string();
            }
            if text.is_empty() {
                if let Some(output) = data.get("output").and_then(Value::as_array) {
                    text = output
                        .iter()
                        .flat_map(|item| {
                            item.get("content")
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default()
                        })
                        .filter(|block| {
                            block.get("type").and_then(Value::as_str) == Some("output_text")
                        })
                        .map(|block| {
                            block
                                .get("text")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string()
                        })
                        .collect::<Vec<_>>()
                        .join("\n");
                }
            }
            if let Some(output) = data.get("output").and_then(Value::as_array) {
                reasoning = output
                    .iter()
                    .filter(|item| item.get("type").and_then(Value::as_str) == Some("reasoning"))
                    .flat_map(|item| {
                        let mut parts = Vec::new();
                        if let Some(content) = item.get("content").and_then(Value::as_array) {
                            parts.extend(
                                content
                                    .iter()
                                    .filter(|block| {
                                        block.get("type").and_then(Value::as_str)
                                            == Some("output_text")
                                    })
                                    .filter_map(|block| {
                                        block.get("text").and_then(Value::as_str).map(str::to_string)
                                    }),
                            );
                        }
                        if let Some(summary) = item.get("summary").and_then(Value::as_array) {
                            parts.extend(
                                summary
                                    .iter()
                                    .filter(|block| {
                                        block.get("type").and_then(Value::as_str)
                                            == Some("summary_text")
                                    })
                                    .filter_map(|block| {
                                        block.get("text").and_then(Value::as_str).map(str::to_string)
                                    }),
                            );
                        }
                        parts
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
            }
        }
        "google" => {
            let (gemini_text, gemini_reasoning) = parse_gemini_response(&data);
            text = gemini_text;
            reasoning = gemini_reasoning;
        }
        _ => {
            let message = data
                .pointer("/choices/0/message")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let split = policy::split_chat_content_payload(
                message.get("content").unwrap_or(&Value::Null),
            );
            text = split.text;
            let fields = policy::extract_reasoning_fields(&message);
            reasoning =
                policy::merge_reasoning_parts(&[fields.as_str(), split.reasoning.as_str()], "\n");
            if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
                raw_tool_calls = calls.clone();
            }
        }
    }

    if !raw_tool_calls.is_empty() {
        let tool_calls = raw_tool_calls
            .iter()
            .enumerate()
            .map(|(index, call)| read_tool_call(index, call))
            .filter(|call| !call.name.is_empty())
            .collect();
        return Ok(ProviderResponse {
            text: text.clone(),
            reasoning,
            usage: extract_token_usage(&data),
            finish_reason: extract_stop_reason(&data),
            tool_calls,
            assistant_message: Some(json!({
                "role": "assistant",
                "content": text,
                "tool_calls": raw_tool_calls,
            })),
        });
    }

    Ok(ProviderResponse {
        text,
        reasoning,
        usage: extract_token_usage(&data),
        finish_reason: extract_stop_reason(&data),
        tool_calls: Vec::new(),
        assistant_message: None,
    })
}

/// One OpenAI-shaped tool call, its argument string parsed.
fn read_tool_call(index: usize, call: &Value) -> ToolCall {
    let raw_arguments = call
        .pointer("/function/arguments")
        .and_then(Value::as_str)
        .unwrap_or("");
    let arguments = if raw_arguments.is_empty() {
        json!({})
    } else {
        serde_json::from_str(raw_arguments).unwrap_or_else(|_| json!({ "raw": raw_arguments }))
    };
    ToolCall {
        id: call
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("call_{index}")),
        name: call
            .pointer("/function/name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        arguments: if arguments.is_object() || arguments.is_array() {
            arguments
        } else {
            json!({})
        },
    }
}

// ─── Local model pull ──────────────────────────────────────────────────────

/// One Ollama model pull.
#[derive(Debug, Clone)]
pub struct PullRequest {
    pub base_url: String,
    pub model: String,
    pub request_id: String,
}

/// One throttled pull progress event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullProgress {
    pub request_id: String,
    pub status: String,
    pub total: Option<i64>,
    pub completed: Option<i64>,
}

/// The final answer of a pull.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullOutcome {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl PullOutcome {
    fn success() -> Self {
        Self {
            ok: true,
            status: None,
            cancelled: None,
            message: None,
        }
    }

    fn failure(message: &str) -> Self {
        Self {
            ok: false,
            status: None,
            cancelled: None,
            message: Some(message.to_string()),
        }
    }

    fn cancelled() -> Self {
        Self {
            ok: false,
            status: None,
            cancelled: Some(true),
            message: Some("Pull cancelled.".to_string()),
        }
    }
}

fn valid_ollama_model_name(model: &str) -> bool {
    let bytes = model.as_bytes();
    if bytes.is_empty() || bytes.len() > 200 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes[1..].iter().all(|byte| {
        byte.is_ascii_alphanumeric()
            || matches!(*byte, b'.' | b'_' | b':' | b'/' | b'-')
    })
}

/// Pull a model into a local Ollama server, forwarding throttled progress.
pub async fn pull_local_model(
    client: &GuardedClient,
    request: &PullRequest,
    sender: Option<&UnboundedSender<PullProgress>>,
    registry: &CancellationRegistry,
) -> PullOutcome {
    let base_url = request.base_url.trim();
    let model = request.model.trim();
    if !policy::is_local_base_url(base_url) {
        return PullOutcome::failure("Pull is only allowed from a local model server.");
    }
    if !valid_ollama_model_name(model) {
        return PullOutcome::failure(
            "That is not a model name Ollama accepts (e.g. qwen2.5:7b).",
        );
    }
    if request.request_id.is_empty() {
        return PullOutcome::failure("Missing request id.");
    }
    let root = base_url.trim_end_matches('/');
    let root = root.strip_suffix("/v1").unwrap_or(root);
    let url = format!("{root}/api/pull");
    let cancel = registry.register(&request.request_id);
    let outcome = pull_inner(client, &url, model, request, sender, &cancel).await;
    registry.release(&request.request_id);
    outcome
}

async fn pull_inner(
    client: &GuardedClient,
    url: &str,
    model: &str,
    request: &PullRequest,
    sender: Option<&UnboundedSender<PullProgress>>,
    cancel: &CancellationToken,
) -> PullOutcome {
    let bytes = serde_json::to_vec(&json!({ "model": model, "stream": true })).unwrap_or_default();
    let request_http = HttpRequest::post(url, bytes).header(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    let response = tokio::select! {
        _ = cancel.cancelled() => return PullOutcome::cancelled(),
        result = client.stream(request_http) => match result {
            Ok(response) => response,
            Err(error) => return PullOutcome::failure(&error.to_string()),
        }
    };
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let text = tokio::select! {
            _ = cancel.cancelled() => return PullOutcome::cancelled(),
            result = response.text() => result.unwrap_or_default(),
        };
        let text = truncate_utf16(&text, 300);
        return PullOutcome {
            ok: false,
            status: Some(status),
            cancelled: None,
            message: Some(if text.is_empty() {
                format!("The server answered HTTP {status}.")
            } else {
                text
            }),
        };
    }

    let mut stream = response.stream();
    let mut decoder = Utf8StreamDecoder::default();
    let mut buffer = String::new();
    let mut last_sent: Option<Instant> = None;
    let mut last_status = String::new();
    loop {
        let item = tokio::select! {
            _ = cancel.cancelled() => return PullOutcome::cancelled(),
            item = stream.next() => item,
        };
        let Some(item) = item else {
            break;
        };
        let chunk = match item {
            Ok(chunk) => chunk,
            Err(error) => return PullOutcome::failure(&error.to_string()),
        };
        buffer.push_str(&decoder.decode(&chunk));
        while let Some(newline) = buffer.find('\n') {
            let line: String = buffer[..newline].trim().to_string();
            buffer.drain(..=newline);
            if line.is_empty() {
                continue;
            }
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(error) = event.get("error").and_then(Value::as_str) {
                return PullOutcome::failure(&truncate_utf16(error, 300));
            }
            let status = event
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let total = event.get("total").and_then(Value::as_i64);
            let completed = event.get("completed").and_then(Value::as_i64);
            let force = status == "success";
            let now = Instant::now();
            let should_send = force
                || status != last_status
                || last_sent.is_none_or(|last| now.duration_since(last) >= Duration::from_millis(250));
            if should_send {
                last_sent = Some(now);
                last_status = status.clone();
                if let Some(sender) = sender {
                    let _ = sender.send(PullProgress {
                        request_id: request.request_id.clone(),
                        status: status.clone(),
                        total,
                        completed,
                    });
                }
            }
            if status == "success" {
                return PullOutcome::success();
            }
        }
    }
    PullOutcome::success()
}

// ─── JS semantics helpers ──────────────────────────────────────────────────

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(boolean) => *boolean,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0 && !number.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(boolean) => boolean.to_string(),
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| if item.is_null() { String::new() } else { js_string(item) })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// JS `String(value).slice(0, max)` cuts UTF-16 code units.
fn truncate_utf16(value: &str, max_units: usize) -> String {
    let units: Vec<u16> = value.encode_utf16().take(max_units).collect();
    String::from_utf16_lossy(&units)
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{header, StatusCode as AxumStatus};
    use axum::response::{IntoResponse, Response};
    use axum::routing::post;
    use axum::{Json, Router};
    use reqwest::header::{ACCEPT, AUTHORIZATION};
    use tokio::net::TcpListener;

    use crate::net::GuardOptions;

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
}
