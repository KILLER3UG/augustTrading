//! Sends a chat request, tries again without what the provider refuses, and reads the answer.

use august_core::js::js_truthy;

use super::*;
use super::answer::{read_answer, read_chat_message, refusal_message};
use super::request::header_text;
use super::stream::{consume_provider_stream, is_event_stream_content_type, StreamOutcome};
use super::usage::extract_token_usage;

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
    let RequestDetails { url, headers, body } = provider_request_details(request)?;
    let body = body.as_object().cloned().unwrap_or_default();
    let wants_json = request.json_mode || request.json_schema.is_some();
    let target = Target { client, url: &url, headers: &headers, cancel };

    let (response, streaming) = send_with_retries(&target, request, &body, wants_json).await?;
    let mut status = response.status().as_u16();
    let mut ok = response.status().is_success();

    let content_type = header_text(response.headers(), &CONTENT_TYPE);
    let mut raw_text = if streaming
        && ok
        && request.request_id.is_some()
        && sender.is_some()
        && is_event_stream_content_type(&content_type)
    {
        let out = consume_provider_stream(
            response,
            &request.config.api_format,
            request.request_id.as_deref(),
            sender,
            cancel,
        )
        .await?;
        if let Some(error) = out.error {
            return Err(ProviderError::Stream {
                message: error.message,
                status: error.status,
            });
        }
        if out.saw_data {
            return Ok(streamed_response(out));
        }
        // The provider ignored `stream: true` and answered with one JSON body.
        out.raw
    } else {
        guarded_phase(cancel, response.text()).await?
    };
    let mut data = parse_or_empty(&raw_text);

    // Some providers accept a JSON format and then answer with nothing.
    if ok && wants_json && body.contains_key("response_format") {
        let (text, reasoning) = read_chat_message(&data);
        if text.is_empty() && reasoning.is_empty() {
            let mut fallback = body.clone();
            fallback.remove("response_format");
            let retried = target.post(&fallback).await?;
            status = retried.status().as_u16();
            ok = retried.status().is_success();
            raw_text = guarded_phase(cancel, retried.text()).await?;
            data = parse_or_empty(&raw_text);
        }
    }

    if !ok {
        return Err(ProviderError::Status {
            message: refusal_message(&raw_text, status),
            status,
        });
    }
    Ok(read_answer(&request.config.api_format, &data))
}

/// Where one chat request goes. Its retries change only the body.
struct Target<'a> {
    client: &'a GuardedClient,
    url: &'a str,
    headers: &'a HeaderMap,
    cancel: &'a CancellationToken,
}

impl Target<'_> {
    async fn post(&self, body: &Map<String, Value>) -> Result<HttpResponse, ProviderError> {
        let bytes = serde_json::to_vec(&Value::Object(body.clone())).unwrap_or_default();
        let mut request = HttpRequest::post(self.url, bytes);
        for (name, value) in self.headers {
            request = request.header(name.clone(), value.clone());
        }
        guarded_phase(self.cancel, self.client.stream(request)).await
    }
}

/// The two statuses for a body that the provider does not accept.
fn body_refused(response: &HttpResponse) -> bool {
    matches!(response.status().as_u16(), 400 | 422)
}

fn asks_to_think(body: &Map<String, Value>) -> bool {
    ["reasoning", "thinking", "reasoning_effort"]
        .iter()
        .any(|key| body.get(*key).is_some_and(js_truthy))
}

/// Sends the body, and as long as it is refused, sends it again without the next field that providers differ on.
/// Also tells whether the last request still asked for a stream.
async fn send_with_retries(
    target: &Target<'_>,
    request: &ProviderRequest,
    body: &Map<String, Value>,
    wants_json: bool,
) -> Result<(HttpResponse, bool), ProviderError> {
    let mut streaming = stream_requested(request);
    let mut response = target.post(body).await?;

    // JSON: from a schema to any JSON object, then to no format at all.
    if wants_json && body_refused(&response) && body.contains_key("response_format") {
        let mut fallback = body.clone();
        let is_schema = body
            .get("response_format")
            .and_then(|format| format.get("type"))
            .and_then(Value::as_str)
            == Some("json_schema");
        if is_schema && request.json_mode {
            fallback.insert("response_format".to_string(), json!({ "type": "json_object" }));
        } else {
            fallback.remove("response_format");
        }
        response = target.post(&fallback).await?;
        if body_refused(&response) && fallback.remove("response_format").is_some() {
            response = target.post(&fallback).await?;
        }
    }

    // A stream: each step also leaves out what the steps before it left out.
    if streaming && body_refused(&response) {
        let mut reduced = body.clone();
        if reduced.remove("stream_options").is_some() {
            response = target.post(&reduced).await?;
        }
        if body_refused(&response) && reduced.remove("include_reasoning").is_some() {
            response = target.post(&reduced).await?;
        }
        if body_refused(&response) && asks_to_think(&reduced) && reduced.remove("temperature").is_some() {
            response = target.post(&reduced).await?;
        }
        if body_refused(&response) {
            reduced.remove("stream");
            response = target.post(&reduced).await?;
            streaming = false;
        }
    }

    // No stream: each step starts from the full body again.
    if !streaming && body_refused(&response) {
        let mut reduced = body.clone();
        if reduced.remove("include_reasoning").is_some() {
            response = target.post(&reduced).await?;
        }
    }
    if !streaming && body_refused(&response) && asks_to_think(body) {
        let mut reduced = body.clone();
        if reduced.remove("temperature").is_some() {
            response = target.post(&reduced).await?;
        }
    }
    Ok((response, streaming))
}

/// The answer of a finished stream.
fn streamed_response(out: StreamOutcome) -> ProviderResponse {
    let assistant_message = (!out.tool_calls.is_empty()).then(|| {
        json!({
            "role": "assistant",
            "content": out.text,
            "tool_calls": out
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
        })
    });
    ProviderResponse {
        // The parser keeps the provider's own usage fields.
        usage: extract_token_usage(&json!({ "usage": out.usage })),
        text: out.text,
        reasoning: out.reasoning,
        finish_reason: out.stop_reason,
        tool_calls: out.tool_calls,
        assistant_message,
    }
}

/// The body as JSON, or an empty object when it is not JSON.
fn parse_or_empty(raw_text: &str) -> Value {
    serde_json::from_str(raw_text).unwrap_or_else(|_| Value::Object(Map::new()))
}

/// Waits for one step, and stops at a cancel or after [`PROVIDER_STREAM_TIMEOUT`].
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
