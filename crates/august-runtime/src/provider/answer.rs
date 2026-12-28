//! Reads a provider's answer: text, thinking, tool calls, token use, the stop reason, and error messages.

use august_core::js::{js_truthy, utf16_slice_lossy};

use super::*;

/// The whole answer of a request that was not streamed.
pub(super) fn read_answer(api_format: &str, data: &Value) -> ProviderResponse {
    let mut text = String::new();
    let mut reasoning = String::new();
    // OpenAI-shaped, whichever format the answer came in.
    let mut raw_tool_calls: Vec<Value> = Vec::new();
    match api_format {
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
            let (gemini_text, gemini_reasoning) = parse_gemini_response(data);
            text = gemini_text;
            reasoning = gemini_reasoning;
        }
        _ => {
            (text, reasoning) = read_chat_message(data);
            if let Some(calls) = data.pointer("/choices/0/message/tool_calls").and_then(Value::as_array) {
                raw_tool_calls = calls.clone();
            }
        }
    }

    let tool_calls = raw_tool_calls
        .iter()
        .enumerate()
        .map(|(index, call)| read_tool_call(index, call))
        .filter(|call| !call.name.is_empty())
        .collect();
    let assistant_message = (!raw_tool_calls.is_empty()).then(|| {
        json!({
            "role": "assistant",
            "content": text,
            "tool_calls": raw_tool_calls,
        })
    });
    ProviderResponse {
        text,
        reasoning,
        usage: extract_token_usage(data),
        finish_reason: extract_stop_reason(data),
        tool_calls,
        assistant_message,
    }
}

/// Text and thinking of a chat-completions answer.
pub(super) fn read_chat_message(data: &Value) -> (String, String) {
    let message = data
        .pointer("/choices/0/message")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let split = policy::split_chat_content_payload(message.get("content").unwrap_or(&Value::Null));
    let fields = policy::extract_reasoning_fields(&message);
    let reasoning = policy::merge_reasoning_parts(&[fields.as_str(), split.reasoning.as_str()], "\n");
    (split.text, reasoning)
}

/// The message for a refused request: the provider's own words, or ours for the status.
pub(super) fn refusal_message(raw_text: &str, status: u16) -> String {
    let parsed = parse_provider_error_body(raw_text);
    if !parsed.is_empty() {
        return parsed;
    }
    match status {
        401 => "Invalid API key. Check your provider settings.".to_string(),
        403 => "Access denied. Check your provider permissions or credits.".to_string(),
        429 => "Rate limit reached. Please wait and try again.".to_string(),
        status if status >= 500 => "Provider server error. Try again later.".to_string(),
        status => format!("Provider request failed ({status})."),
    }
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
            Err(_) => return utf16_slice_lossy(&collapse_whitespace(raw), 300),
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
        Some(Value::String(text)) => utf16_slice_lossy(text.trim(), 300),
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

pub(super) fn extract_token_usage(data: &Value) -> Option<TokenUsage> {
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

pub(super) fn extract_stop_reason(data: &Value) -> Option<String> {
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
pub(super) fn extract_stop_reason_from_sse(raw: &str) -> Option<String> {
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
