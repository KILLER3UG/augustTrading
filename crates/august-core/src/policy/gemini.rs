//! Thinking for Gemini.

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Value};

use super::claude::MIN_EFFECTIVE_THINKING_TOKENS;

static GEMINI_MODEL_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)(?:gemini|thinking)").unwrap());

/// `thinkingBudget` for an effort tier, clamped to the call's output budget.
pub fn gemini_thinking_budget(
    effort: Option<&str>,
    max_output_tokens: Option<i64>,
) -> Option<u32> {
    let requested: u32 = match effort {
        Some("low") => 2048,
        Some("medium") => 4096,
        Some("high") => 8192,
        Some("max") => 16384,
        _ => 8192,
    };
    match max_output_tokens {
        None => Some(requested),
        Some(n) if n <= 0 => Some(requested),
        Some(n) if n <= MIN_EFFECTIVE_THINKING_TOKENS => None,
        Some(n) => Some(requested.min((n - 1) as u32)),
    }
}

/// `generationConfig.thinkingConfig` for Google generateContent.
pub fn gemini_thinking_params(
    json_mode: bool,
    model: Option<&str>,
    effort: Option<&str>,
    max_output_tokens: Option<i64>,
) -> Option<Value> {
    if json_mode {
        return None;
    }
    if effort == Some("off") {
        return None;
    }
    let id = model.unwrap_or("").to_lowercase();
    let probe = if id.is_empty() { "gemini" } else { id.as_str() };
    if !GEMINI_MODEL_RE.is_match(probe) {
        return None;
    }
    let budget = gemini_thinking_budget(effort, max_output_tokens)?;
    Some(json!({ "includeThoughts": true, "thinkingBudget": budget }))
}
