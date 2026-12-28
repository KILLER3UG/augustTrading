//! Reads a provider's answer: text, thinking, tool calls and error messages.

use august_core::js::{js_truthy, utf16_slice_lossy};

use super::usage::{extract_stop_reason, extract_token_usage};
use super::*;

/// The whole answer of a request that was not streamed.
pub(super) fn read_answer(api_format: &str, data: &Value) -> ProviderResponse {
    // The tool calls are OpenAI-shaped, whichever format the answer came in.
    let (text, reasoning, raw_tool_calls) = match api_format {
        "messages" => {
            let content = data.get("content");
            (messages_text(data), messages_thinking(content), anthropic_messages::tool_calls(content))
        }
        "responses" => (responses_text(data), responses_reasoning(data), Vec::new()),
        "google" => {
            let (text, reasoning) = read_gemini(data);
            (text, reasoning, Vec::new())
        }
        _ => {
            let (text, reasoning) = read_chat_message(data);
            let calls = data.pointer("/choices/0/message/tool_calls").and_then(Value::as_array);
            (text, reasoning, calls.cloned().unwrap_or_default())
        }
    };

    let tool_calls = raw_tool_calls
        .iter()
        .enumerate()
        .map(|(index, call)| read_tool_call(index, call))
        .filter(|call| !call.name.is_empty())
        .collect();
    let assistant_message = (!raw_tool_calls.is_empty())
        .then(|| json!({ "role": "assistant", "content": text, "tool_calls": raw_tool_calls }));
    ProviderResponse {
        text,
        reasoning,
        usage: extract_token_usage(data),
        finish_reason: extract_stop_reason(data),
        tool_calls,
        assistant_message,
    }
}

/// The entries of `list` with this `type`.
fn of_type<'a>(list: Option<&'a Value>, kind: &'a str) -> impl Iterator<Item = &'a Value> {
    list.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(move |entry| entry.get("type").and_then(Value::as_str) == Some(kind))
}

fn text_of(block: &Value) -> Option<&str> {
    block.get("text").and_then(Value::as_str)
}

fn join_lines<'a>(lines: impl Iterator<Item = &'a str>) -> String {
    lines.collect::<Vec<_>>().join("\n")
}

/// Anthropic's text blocks. Some servers send a plain `text` instead of a list.
fn messages_text(data: &Value) -> String {
    let content = data.get("content");
    if content.is_some_and(Value::is_array) {
        join_lines(of_type(content, "text").map(|block| text_of(block).unwrap_or("")))
    } else {
        text_of(data).unwrap_or("").to_string()
    }
}

fn messages_thinking(content: Option<&Value>) -> String {
    let thinking = of_type(content, "thinking")
        .filter_map(|block| block.get("thinking").and_then(Value::as_str))
        .map(str::trim)
        .filter(|thinking| !thinking.is_empty());
    let redacted = of_type(content, "redacted_thinking").next().map(|_| "[Thinking redacted by provider]");
    join_lines(thinking.chain(redacted))
}

fn output_items(data: &Value) -> impl Iterator<Item = &Value> {
    data.get("output").and_then(Value::as_array).into_iter().flatten()
}

/// `output_text` when the server sends it, else the text blocks of every output item.
fn responses_text(data: &Value) -> String {
    match data.get("output_text").and_then(Value::as_str) {
        Some(text) if !text.is_empty() => text.to_string(),
        _ => join_lines(
            output_items(data)
                .flat_map(|item| of_type(item.get("content"), "output_text"))
                .map(|block| text_of(block).unwrap_or("")),
        ),
    }
}

fn responses_reasoning(data: &Value) -> String {
    join_lines(of_type(data.get("output"), "reasoning").flat_map(|item| {
        of_type(item.get("content"), "output_text")
            .chain(of_type(item.get("summary"), "summary_text"))
            .filter_map(text_of)
    }))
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

/// Text and thinking of a Gemini answer, over all candidates.
fn read_gemini(data: &Value) -> (String, String) {
    let candidates = data.get("candidates").and_then(Value::as_array).into_iter().flatten();
    let parts = candidates
        .filter_map(|candidate| candidate.get("content")?.get("parts")?.as_array())
        .flatten();
    let mut texts = Vec::new();
    let mut thoughts = Vec::new();
    for part in parts {
        let Some(text) = text_of(part).filter(|text| !text.is_empty()) else {
            continue;
        };
        if part.get("thought").is_some_and(js_truthy) {
            thoughts.push(text);
        } else {
            texts.push(text);
        }
    }
    (texts.join("\n").trim().to_string(), thoughts.join("\n").trim().to_string())
}

/// The provider's own words, at most 300 UTF-16 units. A body that is not JSON is used as it is.
fn parse_provider_error_body(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        let one_line = raw.split_whitespace().collect::<Vec<_>>().join(" ");
        return utf16_slice_lossy(&one_line, 300);
    };
    let error = parsed.get("error");
    let message = error
        .and_then(|error| error.get("message"))
        .or_else(|| error?.get("error")?.get("message"))
        .or_else(|| parsed.get("message"))
        .or_else(|| parsed.get("detail"));
    match message {
        Some(Value::String(text)) => utf16_slice_lossy(text.trim(), 300),
        _ => String::new(),
    }
}
