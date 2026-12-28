//! Downloads a model into a local Ollama server.

use august_core::js::utf16_slice_lossy;

use super::*;
use super::stream::Utf8StreamDecoder;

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
    pub(super) fn success() -> Self {
        Self {
            ok: true,
            status: None,
            cancelled: None,
            message: None,
        }
    }

    pub(super) fn failure(message: &str) -> Self {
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
        let text = utf16_slice_lossy(&text, 300);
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
                return PullOutcome::failure(&utf16_slice_lossy(error, 300));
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
