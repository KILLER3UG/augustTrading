//! Thinking and caching for the Anthropic messages format.

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Map, Value};

use super::temperature::ANTHROPIC_DEFAULT_TEMPERATURE;

/// Anthropic's own minimum thinking budget is 1024; below that the block is
/// rejected.
pub const MIN_EFFECTIVE_THINKING_TOKENS: i64 = 1024;

const THINKING_BUDGET_DEFAULT_FRACTION: f64 = 0.35;

static EXTENDED_THINKING_MODEL_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)claude-(?:3-7|3\.7|sonnet-4|opus-4|haiku-4-5|sonnet-5|opus-5|4-5)").unwrap()
});

/// Family and version out of a Claude id or name.
static CLAUDE_VERSION_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"(?i)claude[-_ ]?(opus|sonnet|haiku|fable|mythos)(?:[-_ ]?([0-9]+)(?:[-._ ]([0-9]+))?)?",
    )
    .unwrap()
});

/// How a Claude model takes its thinking settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaudeThinking {
    /// The model decides how much to think; `output_config.effort` steers it.
    Adaptive,
    /// The older `{type:"enabled", budget_tokens}` block.
    Budget,
}

/// Mirror of `shared/claudeRequestPolicy.cjs` › `claudeModelTraits`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ClaudeModelTraits {
    pub thinking: Option<ClaudeThinking>,
    /// A `temperature` below 1 and a forced tool call are a 400 (4.7+).
    pub rejects_sampling: bool,
}

pub fn claude_model_traits(
    model_id: Option<&str>,
    display_name: Option<&str>,
) -> ClaudeModelTraits {
    for name in [model_id, display_name].into_iter().flatten() {
        let captures = CLAUDE_VERSION_RE.captures(name);
        if let Some(captures) = &captures {
            let family = captures[1].to_ascii_lowercase();
            let number = |index: usize| {
                captures
                    .get(index)
                    .and_then(|digits| digits.as_str().parse::<u64>().ok())
                    .unwrap_or(0)
            };
            let major = number(2);
            // A long run of digits is a snapshot date (claude-sonnet-4-20250514).
            let minor = match captures.get(3) {
                Some(digits) if digits.as_str().len() <= 2 => number(3),
                _ => 0,
            };
            if family == "fable" || family == "mythos" || (5..100).contains(&major) {
                return ClaudeModelTraits {
                    thinking: Some(ClaudeThinking::Adaptive),
                    rejects_sampling: true,
                };
            }
            if family != "haiku" && major == 4 && minor >= 6 {
                return ClaudeModelTraits {
                    thinking: Some(ClaudeThinking::Adaptive),
                    rejects_sampling: minor >= 7,
                };
            }
        }
        if EXTENDED_THINKING_MODEL_RE.is_match(name) {
            return ClaudeModelTraits {
                thinking: Some(ClaudeThinking::Budget),
                rejects_sampling: false,
            };
        }
        // A versioned id is the answer; the display name only fills a silent one.
        if captures.is_some_and(|captures| captures.get(2).is_some()) {
            break;
        }
    }
    ClaudeModelTraits::default()
}

/// Whether a forced tool call is accepted: never by a model that thinks.
pub fn can_force_tool_call(
    model_id: Option<&str>,
    display_name: Option<&str>,
    capability_override: Option<bool>,
) -> bool {
    capability_override != Some(true)
        && claude_model_traits(model_id, display_name).thinking.is_none()
}

/// Settings a current Claude model refuses on an OpenAI-shaped body too:
/// a temperature below 1 and a forced tool call.
pub fn drop_unsupported_claude_params(body: &mut Map<String, Value>) {
    let model = body.get("model").and_then(Value::as_str);
    if !claude_model_traits(model, None).rejects_sampling {
        return;
    }
    body.remove("temperature");
    if body.get("tool_choice").and_then(Value::as_str) == Some("required") {
        body.insert("tool_choice".to_string(), json!("auto"));
    }
}

/// Whether a Claude model can think, from its id, or else its name. `capability_override` is the
/// provider's `thinkingCapable` setting and wins when it is set.
pub fn is_extended_thinking_model(
    model_id: Option<&str>,
    display_name: Option<&str>,
    capability_override: Option<bool>,
) -> bool {
    if capability_override == Some(true) {
        return true;
    }
    if capability_override == Some(false) {
        return false;
    }
    claude_model_traits(model_id, display_name).thinking.is_some()
}

/// Anthropic's `budget_tokens` for this effort, from `MIN_EFFECTIVE_THINKING_TOKENS` to `max_tokens
/// - 1`.
pub fn claude_thinking_budget_tokens(max_tokens: i64, effort: Option<&str>) -> i64 {
    let fraction = match effort {
        Some("low") => 0.15,
        Some("medium") => 0.35,
        Some("high") => 0.55,
        Some("max") => 0.85,
        _ => THINKING_BUDGET_DEFAULT_FRACTION,
    };
    let scaled = (max_tokens as f64 * fraction).floor() as i64;
    scaled.max(MIN_EFFECTIVE_THINKING_TOKENS).min(max_tokens - 1)
}

/// Input shared by the Anthropic thinking helpers.
#[derive(Debug, Clone, Default)]
pub struct AnthropicThinkingInput<'a> {
    pub model_id: Option<&'a str>,
    pub display_name: Option<&'a str>,
    pub capability_override: Option<bool>,
    pub max_tokens: Option<i64>,
    pub temperature: Option<f64>,
    pub json_mode: bool,
    pub reasoning_effort: Option<&'a str>,
    /// The request answers a tool call (see [`anthropic_thinking_fields`]).
    pub tool_continuation: bool,
}

/// Whether to request extended thinking on an Anthropic messages call.
pub fn anthropic_should_send_thinking(input: &AnthropicThinkingInput<'_>) -> bool {
    if input.json_mode {
        return false;
    }
    if input.reasoning_effort == Some("off") {
        return false;
    }
    let max_tokens = input.max_tokens.unwrap_or(4096);
    if max_tokens <= MIN_EFFECTIVE_THINKING_TOKENS {
        return false;
    }
    is_extended_thinking_model(
        input.model_id,
        input.display_name,
        input.capability_override,
    )
}

/// The coupled messages-format body fields: temperature, thinking and effort.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct AnthropicThinkingFields {
    pub temperature: Option<f64>,
    pub thinking: Option<Value>,
    pub output_config: Option<Value>,
}

/// Anthropic's thinking fields. An adaptive model gets `{type:"adaptive"}` plus
/// `output_config.effort`, any other `{type:"enabled", budget_tokens}`. No temperature while it
/// thinks.
///
/// A budget model wants its signed thinking block back with a tool result. August does not keep it,
/// so the `tool_continuation` rounds of these models run without thinking.
pub fn anthropic_thinking_fields(input: &AnthropicThinkingInput<'_>) -> AnthropicThinkingFields {
    let max_tokens = input.max_tokens.unwrap_or(4096);
    let traits = claude_model_traits(input.model_id, input.display_name);
    let temperature = (!traits.rejects_sampling)
        .then(|| input.temperature.unwrap_or(ANTHROPIC_DEFAULT_TEMPERATURE));
    let think = anthropic_should_send_thinking(input);
    if traits.thinking == Some(ClaudeThinking::Adaptive) {
        // 'off' is the lowest tier: the current models cannot turn thinking off.
        let effort = match input.reasoning_effort {
            _ if input.capability_override == Some(false) => None,
            Some("off" | "low") => Some("low"),
            Some(tier @ ("medium" | "high" | "max")) => Some(tier),
            _ => None,
        };
        return AnthropicThinkingFields {
            temperature: if think { None } else { temperature },
            // The default display is an empty block; the Thinking row needs text.
            thinking: think.then(|| json!({ "type": "adaptive", "display": "summarized" })),
            output_config: effort.map(|effort| json!({ "effort": effort })),
        };
    }
    if !think || input.tool_continuation {
        return AnthropicThinkingFields {
            temperature,
            ..Default::default()
        };
    }
    AnthropicThinkingFields {
        thinking: Some(json!({
            "type": "enabled",
            "budget_tokens": claude_thinking_budget_tokens(max_tokens, input.reasoning_effort),
        })),
        ..Default::default()
    }
}

/// The one cache breakpoint the app places: the system prompt.
pub fn anthropic_cached_system(text: &str) -> Option<Value> {
    if text.is_empty() {
        return None;
    }
    Some(json!([{
        "type": "text",
        "text": text,
        "cache_control": { "type": "ephemeral" },
    }]))
}

/// Add up to 4 cache marks to an Anthropic body: the last tool, the first and last system block,
/// and the last message. Marks that are already there stay.
pub fn apply_anthropic_cache_policy(body: &mut Map<String, Value>) {
    fn has_cache(v: &Value) -> bool {
        v.as_object()
            .and_then(|o| o.get("cache_control"))
            .is_some_and(|c| !c.is_null())
    }
    fn count_caches(v: Option<&Value>) -> usize {
        v.and_then(Value::as_array)
            .map(|arr| arr.iter().filter(|b| has_cache(b)).count())
            .unwrap_or(0)
    }

    let mut existing = count_caches(body.get("tools")) + count_caches(body.get("system"));
    if let Some(msgs) = body.get("messages").and_then(Value::as_array) {
        for m in msgs {
            existing += count_caches(m.get("content"));
        }
    }
    let mut remaining = 4usize.saturating_sub(existing);
    if remaining == 0 {
        return;
    }

    let ephemeral = json!({ "type": "ephemeral" });

    // 1. Last tool definition
    if remaining > 0 {
        if let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) {
            if let Some(last) = tools.last_mut() {
                if !has_cache(last) {
                    if let Some(obj) = last.as_object_mut() {
                        obj.insert("cache_control".to_string(), ephemeral.clone());
                        remaining -= 1;
                    }
                }
            }
        }
    }

    // 2. First and last distinct system blocks
    if remaining > 0 {
        if let Some(sys_str) = body
            .get("system")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
        {
            body.insert(
                "system".to_string(),
                json!([{ "type": "text", "text": sys_str, "cache_control": ephemeral.clone() }]),
            );
            remaining -= 1;
        } else if let Some(sys_arr) = body.get_mut("system").and_then(Value::as_array_mut) {
            let len = sys_arr.len();
            let indices: &[usize] = match len {
                0 => &[],
                1 => &[0],
                _ => &[0, len - 1],
            };
            for &idx in indices {
                if remaining == 0 {
                    break;
                }
                if !has_cache(&sys_arr[idx]) {
                    if let Some(obj) = sys_arr[idx].as_object_mut() {
                        obj.insert("cache_control".to_string(), ephemeral.clone());
                        remaining -= 1;
                    }
                }
            }
        }
    }

    // 3. Trailing conversation message
    if remaining > 0 {
        if let Some(msgs) = body.get_mut("messages").and_then(Value::as_array_mut) {
            for msg in msgs.iter_mut().rev() {
                let Some(msg_obj) = msg.as_object_mut() else {
                    continue;
                };
                if let Some(text) = msg_obj
                    .get("content")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                {
                    msg_obj.insert(
                        "content".to_string(),
                        json!([{ "type": "text", "text": text, "cache_control": ephemeral.clone() }]),
                    );
                    break;
                }
                if let Some(parts) = msg_obj.get_mut("content").and_then(Value::as_array_mut) {
                    let mark_idx = parts.iter().rposition(|p| {
                        p.as_object()
                            .and_then(|o| o.get("type"))
                            .and_then(Value::as_str)
                            .is_none_or(|t| t != "thinking" && t != "redacted_thinking")
                    });
                    if let Some(idx) = mark_idx {
                        if !has_cache(&parts[idx]) {
                            if let Some(part_obj) = parts[idx].as_object_mut() {
                                part_obj.insert("cache_control".to_string(), ephemeral.clone());
                                break;
                            }
                        }
                    }
                }
            }
        }
    }
}
