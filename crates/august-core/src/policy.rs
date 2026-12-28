//! The rules for requests to AI providers: which addresses are allowed, how a base URL is cleaned
//! up, and which thinking fields a model gets. Twin of `shared/providerAddress.cjs`,
//! `shared/providerRequestPolicy.cjs` and `shared/claudeRequestPolicy.cjs`: change both, error
//! texts included.
//!
//! [`assert_safe_resolved_url`] gets the DNS lookup from its caller, so this file does no network
//! calls.

mod claude;
mod gemini;
mod host;
mod provider_url;
mod reasoning;
mod temperature;
#[cfg(test)]
mod tests;

pub use self::claude::{
    anthropic_cached_system, anthropic_should_send_thinking, anthropic_thinking_fields,
    apply_anthropic_cache_policy, can_force_tool_call, claude_model_traits,
    claude_thinking_budget_tokens, drop_unsupported_claude_params, is_extended_thinking_model,
    AnthropicThinkingFields, AnthropicThinkingInput, ClaudeModelTraits, ClaudeThinking,
    MIN_EFFECTIVE_THINKING_TOKENS,
};
pub use self::gemini::{gemini_thinking_budget, gemini_thinking_params};
pub use self::host::{
    host_addresses, http_allowed_for_host, is_link_local_host, is_private_or_loopback_host,
    is_private_or_reserved_ip, HostAddresses,
};
pub use self::provider_url::{
    assert_safe_resolved_url, is_local_base_url, is_safe_provider_target_url,
    normalize_provider_url, PROVIDER_URL_PATH_SUFFIXES,
};
pub use self::reasoning::{
    classify_reasoning_gateway, extract_reasoning_fields, extract_reasoning_payload,
    is_thinking_part, merge_reasoning_parts, request_reasoning_side_channel,
    split_chat_content_payload, ChatContentPayload, ReasoningGateway,
};
pub use self::temperature::{
    effective_temperature, EffectiveTemperature, TemperatureInput, ANTHROPIC_DEFAULT_TEMPERATURE,
};
