//! Finds the reasoning text in an answer, whatever field the gateway uses.

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{Map, Value};
use url::Url;

use crate::js::{js_string, js_truthy};

static OPENROUTER_HOST_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(^|\.)openrouter\.ai$").unwrap());

static KILOCODE_HOST_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(^|\.)(?:kilocode\.ai|kilocode\.com|kilo\.ai)$").unwrap());

static REASONING_HOST_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:deepseek|groq\.com|together\.xyz|fireworks\.ai|siliconflow)").unwrap()
});

/// Classify gateway hosts by the configured URL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReasoningGateway {
    OpenRouter,
    Kilocode,
}

impl ReasoningGateway {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenRouter => "openrouter",
            Self::Kilocode => "kilocode",
        }
    }
}

/// Which reasoning gateway a base URL belongs to. Text that is not a URL is matched as it is.
pub fn classify_reasoning_gateway(base_url: &str) -> Option<ReasoningGateway> {
    let host = match Url::parse(base_url) {
        Ok(parsed) => parsed.host_str().unwrap_or("").to_lowercase(),
        Err(_) => base_url.to_lowercase(),
    };
    if OPENROUTER_HOST_RE.is_match(&host) {
        return Some(ReasoningGateway::OpenRouter);
    }
    if KILOCODE_HOST_RE.is_match(&host) {
        return Some(ReasoningGateway::Kilocode);
    }
    None
}

/// Joins pieces of reasoning. A piece that another one already contains is left out.
pub fn merge_reasoning_parts(parts: &[&str], separator: &str) -> String {
    let mut unique: Vec<&str> = Vec::new();
    for &part in parts {
        if part.is_empty() || unique.iter().any(|existing| existing.contains(part)) {
            continue;
        }
        unique.retain(|existing| !part.contains(*existing));
        unique.push(part);
    }
    unique.join(separator)
}

/// The reasoning under any of `keys`.
fn reasoning_under(json: &Value, keys: &[&str]) -> String {
    let parts: Vec<String> =
        keys.iter().filter_map(|key| json.get(key)).map(extract_reasoning_payload).collect();
    let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
    merge_reasoning_parts(&parts, "")
}

/// The text of a reasoning value, which can be a text, a list or an object.
pub fn extract_reasoning_payload(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(items) => items.iter().map(extract_reasoning_payload).collect(),
        Value::Object(_) => reasoning_under(
            value,
            &["text", "summary", "thinking", "thought", "content", "reasoning", "reasoning_content"],
        ),
        _ => String::new(),
    }
}

/// All reasoning fields together. A gateway can send a plain field and `reasoning_details` at once,
/// and taking only the first would lose text.
pub fn extract_reasoning_fields(record: &Value) -> String {
    reasoning_under(
        record,
        &[
            "reasoning_content",
            "reasoning",
            "reasoning_text",
            "thinking",
            "thought",
            "reasoning_details",
        ],
    )
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ChatContentPayload {
    pub text: String,
    pub reasoning: String,
}

/// Whether one part of a chat `content` list is reasoning and not the answer.
pub fn is_thinking_part(part: &Value) -> bool {
    let kind = part.get("type").filter(|v| js_truthy(v)).map(js_string).unwrap_or_default();
    matches!(kind.as_str(), "thinking" | "reason" | "reasoning")
        || part.get("thought") == Some(&Value::Bool(true))
}

/// The answer and the reasoning in a chat `content`, which is a text or a list of parts.
pub fn split_chat_content_payload(content: &Value) -> ChatContentPayload {
    let Value::Array(parts) = content else {
        let text = content.as_str().unwrap_or_default().to_owned();
        return ChatContentPayload { text, reasoning: String::new() };
    };
    let mut texts: Vec<&str> = Vec::new();
    let mut thoughts: Vec<&str> = Vec::new();
    for part in parts {
        let text = part.get("text").and_then(Value::as_str);
        if is_thinking_part(part) {
            thoughts.extend(part.get("thinking").and_then(Value::as_str).or(text));
        } else {
            texts.extend(part.as_str().or(text));
        }
    }
    ChatContentPayload { text: texts.join("\n"), reasoning: thoughts.concat() }
}

/// Ask a host that can return a separate reasoning channel to do so.
pub fn request_reasoning_side_channel(
    base_url: &str,
    selected_model: &str,
    reasoning_effort: &str,
    params: &mut Map<String, Value>,
) {
    if reasoning_effort == "off" {
        return;
    }
    let host = format!("{base_url} {selected_model}");
    if classify_reasoning_gateway(base_url).is_some() || REASONING_HOST_RE.is_match(&host) {
        params.insert("include_reasoning".to_string(), Value::Bool(true));
    }
}
