//! Requests to AI providers: the model list, chats in four API formats, streamed answers,
//! cancelling by request id, and downloading a local model.
//!
//! [`august_runtime::net::GuardedClient`] sends them, [`august_core::policy`] decides on addresses
//! and thinking fields, and [`august_core::sse`] reads the stream.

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

mod answer;
mod discovery;
mod js_values;
mod local_pull;
mod request;
mod request_formats;
mod send;
mod stream;
#[cfg(test)]
mod tests;

pub use discovery::{discover_provider_details, send_discover_request, DiscoveryDetails, DiscoveryResult};
pub use local_pull::{pull_local_model, PullOutcome, PullProgress, PullRequest};
pub use request::{normalize_provider_url, provider_request_details, stream_requested};
pub use send::send_provider_request;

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

/// One chat request as the app sends it.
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

/// A tool call as the app expects it.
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
