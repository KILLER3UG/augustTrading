//! How many tokens an answer used, and why it stopped.

use super::*;

/// A token count as JavaScript's `Number(value)` reads it, fractions cut. What is no number is 0.
fn token_number(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Bool(true)) => 1,
        Some(Value::Number(number)) => number.as_f64().map_or(0, whole),
        Some(Value::String(text)) => text.trim().parse::<f64>().map_or(0, whole),
        Some(Value::Array(items)) => token_number(items.first()),
        _ => 0,
    }
}

fn whole(number: f64) -> i64 {
    if number.is_finite() { number as i64 } else { 0 }
}

/// The token use, or `None` when the answer has none or only zeros.
pub(super) fn extract_token_usage(data: &Value) -> Option<TokenUsage> {
    let object = |key: &str| data.get(key).filter(|value| value.is_object());
    let (prompt, completion, total) = if let Some(usage) = object("usage") {
        (
            usage.get("prompt_tokens").or_else(|| usage.get("input_tokens")),
            usage.get("completion_tokens").or_else(|| usage.get("output_tokens")),
            usage.get("total_tokens"),
        )
    } else {
        let meta = object("usageMetadata")?;
        (meta.get("promptTokenCount"), meta.get("candidatesTokenCount"), meta.get("totalTokenCount"))
    };
    let (prompt, completion, total) =
        (token_number(prompt), token_number(completion), token_number(total));
    if prompt == 0 && completion == 0 && total == 0 {
        return None;
    }
    Some(TokenUsage {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: if total == 0 { prompt + completion } else { total },
    })
}

/// Why the answer stopped, in the provider's word. A Responses answer that finished has none.
pub(super) fn extract_stop_reason(data: &Value) -> Option<String> {
    let text_at = |pointer: &str| {
        data.pointer(pointer)
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    };
    if let Some(reason) = text_at("/choices/0/finish_reason").or_else(|| text_at("/stop_reason")) {
        return Some(reason);
    }
    match text_at("/status").map(|status| status.to_lowercase()).as_deref() {
        Some("incomplete") => {
            Some(text_at("/incomplete_details/reason").unwrap_or_else(|| "max_output_tokens".to_string()))
        }
        Some(status) if status != "completed" => Some(status.to_string()),
        _ => text_at("/candidates/0/finishReason"),
    }
}

/// The same from the raw text of a stream, whose last events can be cut off and so are no JSON.
pub(super) fn extract_stop_reason_from_sse(raw: &str) -> Option<String> {
    let last = |raw, key| quoted_values(raw, key).filter(|value| !value.is_empty()).last();
    if let Some(reason) = last(raw, "finish_reason").or_else(|| last(raw, "stop_reason")) {
        return Some(reason.to_string());
    }
    if !quoted_values(raw, "status").any(|status| status == "incomplete") {
        return None;
    }
    let details = raw
        .split_once("\"incomplete_details\"")
        .and_then(|(_, after)| after.split_once('}'))
        .and_then(|(details, _)| last(details, "reason"));
    Some(details.unwrap_or("max_output_tokens").to_string())
}

/// The text values of `"key": "value"` in `raw`, in order. A value ends at the next `"`.
fn quoted_values<'a>(raw: &'a str, key: &str) -> impl Iterator<Item = &'a str> {
    let needle = format!("\"{key}\"");
    let mut rest = raw;
    std::iter::from_fn(move || loop {
        rest = &rest[rest.find(&needle)? + needle.len()..];
        let value = after_mark(rest, ':').and_then(|value| after_mark(value, '"'));
        if let Some((value, after)) = value.and_then(|value| value.split_once('"')) {
            rest = after;
            return Some(value);
        }
    })
}

/// What follows `mark`, when only spaces stand before it.
fn after_mark(text: &str, mark: char) -> Option<&str> {
    text.trim_start_matches(|c: char| c.is_ascii_whitespace()).strip_prefix(mark)
}
