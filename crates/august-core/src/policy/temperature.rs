//! The temperature a request is sent with.

use super::claude::{anthropic_thinking_fields, claude_model_traits, AnthropicThinkingInput};

/// Messages-format default temperature, matching the other API formats.
pub const ANTHROPIC_DEFAULT_TEMPERATURE: f64 = 0.7;

/// Input for [`effective_temperature`].
#[derive(Debug, Clone, Default)]
pub struct TemperatureInput<'a> {
    pub api_format: Option<&'a str>,
    pub thinking: AnthropicThinkingInput<'a>,
}

/// The effective temperature per (API format × thinking state), plus what the
/// caller requested and why a value was omitted.
#[derive(Debug, Clone, PartialEq)]
pub struct EffectiveTemperature {
    pub temperature: Option<f64>,
    pub requested: f64,
    pub omitted_because: Option<&'static str>,
}

pub fn effective_temperature(input: &TemperatureInput<'_>) -> EffectiveTemperature {
    let requested = input
        .thinking
        .temperature
        .unwrap_or(ANTHROPIC_DEFAULT_TEMPERATURE);
    if input.api_format != Some("messages") {
        let refused = input.api_format == Some("chat_completions")
            && claude_model_traits(input.thinking.model_id, None).rejects_sampling;
        return EffectiveTemperature {
            temperature: (!refused).then_some(requested),
            requested,
            omitted_because: refused.then_some("model"),
        };
    }
    let fields = anthropic_thinking_fields(&input.thinking);
    match fields.temperature {
        None => EffectiveTemperature {
            temperature: None,
            requested,
            omitted_because: Some(if fields.thinking.is_some() {
                "thinking"
            } else {
                "model"
            }),
        },
        Some(temperature) => EffectiveTemperature {
            temperature: Some(temperature),
            requested,
            omitted_because: None,
        },
    }
}
