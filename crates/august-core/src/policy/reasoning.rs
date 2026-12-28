//! Finds the reasoning text in an answer, whatever field the gateway uses.

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{Map, Value};
use url::Url;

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

/// Merge reasoning fragments without dropping a populated alias or repeating
/// a fragment another field already contains.
pub fn merge_reasoning_parts(parts: &[&str], separator: &str) -> String {
    let mut unique: Vec<&str> = Vec::new();
    for &part in parts {
        if part.is_empty() {
            continue;
        }
        if unique.iter().any(|existing| existing.contains(part)) {
            continue;
        }
        unique.retain(|existing| !part.contains(*existing));
        unique.push(part);
    }
    unique.join(separator)
}

const NULL_VALUE: Value = Value::Null;

fn payload_keys() -> [&'static str; 7] {
    [
        "text",
        "summary",
        "thinking",
        "thought",
        "content",
        "reasoning",
        "reasoning_content",
    ]
}

/// Normalize every structured reasoning spelling used by OpenAI-compatible
/// gateways.
pub fn extract_reasoning_payload(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(extract_reasoning_payload)
            .collect::<Vec<String>>()
            .concat(),
        Value::Object(map) => {
            let parts: Vec<String> = payload_keys()
                .iter()
                .map(|key| extract_reasoning_payload(map.get(*key).unwrap_or(&NULL_VALUE)))
                .collect();
            let refs: Vec<&str> = parts.iter().map(String::as_str).collect();
            merge_reasoning_parts(&refs, "")
        }
        _ => String::new(),
    }
}

/// Read all top-level reasoning aliases together.
pub fn extract_reasoning_fields(record: &Value) -> String {
    let Some(map) = record.as_object() else {
        return String::new();
    };
    let keys = [
        "reasoning_content",
        "reasoning",
        "reasoning_text",
        "thinking",
        "thought",
        "reasoning_details",
    ];
    let parts: Vec<String> = keys
        .iter()
        .map(|key| extract_reasoning_payload(map.get(*key).unwrap_or(&NULL_VALUE)))
        .collect();
    let refs: Vec<&str> = parts.iter().map(String::as_str).collect();
    merge_reasoning_parts(&refs, "")
}

/// The result of splitting a chat content payload.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ChatContentPayload {
    pub text: String,
    pub reasoning: String,
}

/// Split chat content parts without painting thinking/reasoning blocks as the
/// answer.
pub fn split_chat_content_payload(content: &Value) -> ChatContentPayload {
    if let Value::String(text) = content {
        return ChatContentPayload {
            text: text.clone(),
            reasoning: String::new(),
        };
    }
    let Value::Array(parts) = content else {
        return ChatContentPayload::default();
    };
    let mut texts: Vec<&str> = Vec::new();
    let mut thoughts: Vec<&str> = Vec::new();
    for part in parts {
        match part {
            Value::String(text) => texts.push(text.as_str()),
            Value::Object(map) => {
                let kind = match map.get("type") {
                    Some(Value::String(value)) => value.clone(),
                    Some(Value::Null) | None => String::new(),
                    Some(other) => other.to_string(),
                };
                let is_thought = matches!(kind.as_str(), "thinking" | "reason" | "reasoning")
                    || map.get("thought").and_then(Value::as_bool) == Some(true);
                if is_thought {
                    let inner = map
                        .get("thinking")
                        .and_then(Value::as_str)
                        .or_else(|| map.get("text").and_then(Value::as_str));
                    if let Some(inner) = inner {
                        thoughts.push(inner);
                    }
                } else if let Some(text) = map.get("text").and_then(Value::as_str) {
                    texts.push(text);
                }
            }
            _ => {}
        }
    }
    ChatContentPayload {
        text: texts.join("\n"),
        reasoning: thoughts.concat(),
    }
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
