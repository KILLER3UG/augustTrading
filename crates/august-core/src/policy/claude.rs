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

/// Anthropic accepts at most this many cache marks in a request.
const MAX_CACHE_MARKS: usize = 4;

/// Add cache marks to an Anthropic body, up to the limit: the last tool, the first and last system
/// block, and the last message. Marks that are already there stay and count.
pub fn apply_anthropic_cache_policy(body: &mut Map<String, Value>) {
    let messages = body.get("messages").and_then(Value::as_array);
    let present = count_cache_marks(body.get("tools"))
        + count_cache_marks(body.get("system"))
        + messages.into_iter().flatten().map(|m| count_cache_marks(m.get("content"))).sum::<usize>();
    let mut remaining = MAX_CACHE_MARKS.saturating_sub(present);
    if remaining == 0 {
        return;
    }

    let last_tool = body.get_mut("tools").and_then(Value::as_array_mut).and_then(|tools| tools.last_mut());
    if last_tool.is_some_and(add_cache_mark) {
        remaining -= 1;
    }

    if remaining > 0 {
        if let Some(blocks) = body.get_mut("system").and_then(as_text_blocks) {
            for index in [0, blocks.len().saturating_sub(1)] {
                if remaining > 0 && blocks.get_mut(index).is_some_and(add_cache_mark) {
                    remaining -= 1;
                }
            }
        }
    }

    if remaining > 0 {
        if let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) {
            // The newest message that can still take a mark.
            messages.iter_mut().rev().any(mark_message);
        }
    }
}

fn has_cache_mark(block: &Value) -> bool {
    block.get("cache_control").is_some_and(|mark| !mark.is_null())
}

fn count_cache_marks(blocks: Option<&Value>) -> usize {
    let blocks = blocks.and_then(Value::as_array);
    blocks.map_or(0, |blocks| blocks.iter().filter(|block| has_cache_mark(block)).count())
}

/// Whether the mark was added: not when there is one, or when this is no object.
fn add_cache_mark(block: &mut Value) -> bool {
    if has_cache_mark(block) {
        return false;
    }
    let Some(block) = block.as_object_mut() else {
        return false;
    };
    block.insert("cache_control".to_string(), json!({ "type": "ephemeral" }));
    true
}

/// The blocks of a `system` or `content` field. A plain text becomes one block, because only a block
/// can have a mark.
fn as_text_blocks(field: &mut Value) -> Option<&mut Vec<Value>> {
    if let Some(text) = field.as_str().filter(|text| !text.is_empty()) {
        *field = json!([{ "type": "text", "text": text }]);
    }
    field.as_array_mut()
}

/// Mark the last block of a message. A thinking block can't have a mark.
fn mark_message(message: &mut Value) -> bool {
    let is_thinking = |block: &Value| {
        matches!(block.get("type").and_then(Value::as_str), Some("thinking" | "redacted_thinking"))
    };
    let content = message.as_object_mut().and_then(|message| message.get_mut("content"));
    content
        .and_then(as_text_blocks)
        .and_then(|blocks| blocks.iter_mut().rfind(|block| !is_thinking(block)))
        .is_some_and(add_cache_mark)
}
