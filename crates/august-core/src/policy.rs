//! Port of `shared/providerRequestPolicy.cjs` and
//! `shared/claudeRequestPolicy.cjs` — the single source of truth for
//! provider wire-request policy: URL host/SSRF classification, base-URL
//! normalisation, reasoning/thinking field derivation and reasoning-channel
//! merging.
//!
//! The semantics follow the JavaScript module exactly (defaults, error strings
//! and edge cases included). The only intentional difference is
//! [`assert_safe_resolved_url`], which takes an injectable lookup closure
//! instead of reaching for Node's `dns` module: the policy is pure, the
//! resolver belongs to the caller.

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Map, Value};
use url::Url;

// ─── Constants ─────────────────────────────────────────────────────────────

/// Endpoint path suffixes stripped from a configured base URL. Six suffixes:
/// a pasted `…/v1/chat/completions` must normalise identically on every
/// transport.
pub const PROVIDER_URL_PATH_SUFFIXES: [&str; 6] = [
    "/chat/completions",
    "/messages",
    "/responses",
    "/models",
    "/chat",
    "/completions",
];

/// Anthropic's own minimum thinking budget is 1024; below that the block is
/// rejected.
pub const MIN_EFFECTIVE_THINKING_TOKENS: i64 = 1024;

/// Messages-format default temperature, matching the other API formats.
pub const ANTHROPIC_DEFAULT_TEMPERATURE: f64 = 0.7;

const THINKING_BUDGET_DEFAULT_FRACTION: f64 = 0.35;

const LOCAL_HOSTS: [&str; 5] = ["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"];

static IPV4_LITERAL_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$").unwrap()
});

static IPV4_TAIL_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"([0-9]{1,3}(?:\.[0-9]{1,3}){3})$").unwrap());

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

static GEMINI_MODEL_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)(?:gemini|thinking)").unwrap());

static OPENROUTER_HOST_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(^|\.)openrouter\.ai$").unwrap());

static KILOCODE_HOST_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(^|\.)(?:kilocode\.ai|kilocode\.com|kilo\.ai)$").unwrap());

static REASONING_HOST_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:deepseek|groq\.com|together\.xyz|fireworks\.ai|siliconflow)").unwrap()
});

// ─── Extended thinking (Anthropic messages format) ─────────────────────────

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

/// Whether a model id (or, secondarily, a provider/display name) is
/// Claude-extended-thinking-capable. `capability_override` is the provider's
/// manual `thinkingCapable` flag: `Some(true)` forces thinking on,
/// `Some(false)` forces it off, `None` decides by regex.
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

/// Anthropic `budget_tokens` for a call: effort-scaled, clamped so that
/// `MIN_EFFECTIVE_THINKING_TOKENS <= budget <= max_tokens - 1`.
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

/// An adaptive model gets `{type:"adaptive"}` plus `output_config.effort`; a
/// budget model gets `{type:"enabled", budget_tokens}`. Neither gets a
/// temperature while it thinks. A budget model requires the signed thinking
/// block of a tool call back with the result, and this app does not keep
/// signatures, so its `tool_continuation` rounds run without thinking.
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

// ─── Prompt caching (Anthropic messages format) ────────────────────────────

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

/// Mirror of `shared/claudeRequestPolicy.cjs` › `applyAnthropicCachePolicy`:
/// place up to 4 ephemeral cache breakpoints on an Anthropic `/v1/messages`
/// body across (1) the last tool definition, (2) first and last system blocks,
/// and (3) the trailing conversation message. Preserves existing manual hints.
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

// ─── Effective temperature ─────────────────────────────────────────────────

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

// ─── Gemini thinking ───────────────────────────────────────────────────────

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

// ─── Address canonicalization ──────────────────────────────────────────────

/// The canonical numeric forms of a hostname.
///
/// `ipv4` is set for a dotted-quad host AND for an IPv6 literal that carries
/// one (so `::ffff:127.0.0.1` answers `127.0.0.1`). `ipv6` is set for an IPv6
/// literal. A name answers neither.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HostAddresses {
    pub ipv4: Option<String>,
    pub ipv6: Option<[u16; 8]>,
}

/// Expand an IPv6 literal to its eight hextets, or `None` when it is not one.
fn expand_ipv6(host: &str) -> Option<[u16; 8]> {
    let mut h = host.trim().to_lowercase();
    if let Some(rest) = h.strip_prefix('[') {
        h = rest.to_string();
    }
    if let Some(rest) = h.strip_suffix(']') {
        h = rest.to_string();
    }
    if !h.contains(':') {
        return None;
    }
    if let Some(zone) = h.find('%') {
        h.truncate(zone);
    }

    // An embedded IPv4 tail contributes the last two hextets. The tail is cut
    // BEFORE the gap is read, so the `::` that precedes it stays visible.
    let mut tail: Vec<u16> = Vec::new();
    if let Some(m) = IPV4_TAIL_RE.find(&h) {
        let text = m.as_str().to_string();
        let start = m.start();
        let octets: Vec<u32> = text
            .split('.')
            .filter_map(|part| part.parse::<u32>().ok())
            .collect();
        if octets.len() != 4 || octets.iter().any(|n| *n > 255) {
            return None;
        }
        tail.push(((octets[0] << 8) | octets[1]) as u16);
        tail.push(((octets[2] << 8) | octets[3]) as u16);
        h.truncate(start);
        // The separator before the tail is not part of the gap: `::ffff:` is
        // `::` + `ffff`, not `::` + `ffff:`.
        if let Some(stripped) = h.strip_suffix(':') {
            if stripped.contains("::") {
                h = stripped.to_string();
            }
        }
    }

    let gap = h.find("::");
    let (head_text, rear_text) = match gap {
        Some(index) => (h[..index].to_string(), h[index + 2..].to_string()),
        None => (h.clone(), String::new()),
    };

    fn parse_hextets(text: &str) -> Option<Vec<u16>> {
        let mut out = Vec::new();
        for part in text.split(':') {
            if part.is_empty() {
                continue;
            }
            if part.len() > 4 || !part.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            out.push(u16::from_str_radix(part, 16).ok()?);
        }
        Some(out)
    }

    let head = parse_hextets(&head_text)?;
    let rear = parse_hextets(&rear_text)?;

    match gap {
        None => {
            if head.len() + tail.len() != 8 {
                return None;
            }
            let mut words = head;
            words.extend(tail);
            words.try_into().ok()
        }
        Some(_) => {
            let fill = 8i32 - head.len() as i32 - rear.len() as i32 - tail.len() as i32;
            if fill < 0 {
                return None;
            }
            let mut words = head;
            words.extend(std::iter::repeat_n(0u16, fill as usize));
            words.extend(rear);
            words.extend(tail);
            words.try_into().ok()
        }
    }
}

/// The IPv4 address an IPv6 literal carries, or `None` when it carries none.
fn ipv4_from_ipv6(words: &[u16; 8]) -> Option<String> {
    let mapped = words[..5].iter().all(|w| *w == 0) && words[5] == 0xffff;
    let compatible = words[..6].iter().all(|w| *w == 0);
    if !mapped && !compatible {
        return None;
    }
    Some(format!(
        "{}.{}.{}.{}",
        words[6] >> 8,
        words[6] & 255,
        words[7] >> 8,
        words[7] & 255
    ))
}

/// The canonical numeric forms of a URL hostname.
pub fn host_addresses(hostname: &str) -> HostAddresses {
    let mut bare = hostname.trim().to_lowercase();
    if let Some(rest) = bare.strip_prefix('[') {
        bare = rest.to_string();
    }
    if let Some(rest) = bare.strip_suffix(']') {
        bare = rest.to_string();
    }
    if bare.is_empty() {
        return HostAddresses::default();
    }
    if let Some(caps) = IPV4_LITERAL_RE.captures(&bare) {
        let octets: Vec<u32> = (1..=4)
            .map(|i| caps[i].parse::<u32>().unwrap_or(0))
            .collect();
        if octets.iter().any(|n| *n > 255) {
            return HostAddresses::default();
        }
        return HostAddresses {
            ipv4: Some(format!(
                "{}.{}.{}.{}",
                octets[0], octets[1], octets[2], octets[3]
            )),
            ipv6: None,
        };
    }
    match expand_ipv6(&bare) {
        Some(words) => HostAddresses {
            ipv4: ipv4_from_ipv6(&words),
            ipv6: Some(words),
        },
        None => HostAddresses::default(),
    }
}

// ─── Provider URL host policy ──────────────────────────────────────────────

fn octets(ipv4: &str) -> [u32; 4] {
    let mut out = [0u32; 4];
    for (index, part) in ipv4.split('.').take(4).enumerate() {
        out[index] = part.parse().unwrap_or(0);
    }
    out
}

fn is_loopback_ip(ipv4: &str) -> bool {
    octets(ipv4)[0] == 127
}

fn is_private_ip(ipv4: &str) -> bool {
    let o = octets(ipv4);
    o[0] == 10
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 172 && (16..=31).contains(&o[1]))
}

fn is_link_local_ip(ipv4: &str) -> bool {
    let o = octets(ipv4);
    o[0] == 169 && o[1] == 254
}

fn is_ipv6_link_local(words: &[u16; 8]) -> bool {
    (words[0] & 0xffc0) == 0xfe80
}

fn is_ipv6_loopback(words: &[u16; 8]) -> bool {
    words[..7].iter().all(|w| *w == 0) && words[7] == 1
}

/// The cloud-metadata range (169.254.0.0/16, fe80::/10), refused outright.
pub fn is_link_local_host(hostname: &str) -> bool {
    let addresses = host_addresses(hostname);
    if let Some(ipv4) = addresses.ipv4 {
        return is_link_local_ip(&ipv4);
    }
    if let Some(ipv6) = addresses.ipv6 {
        return is_ipv6_link_local(&ipv6);
    }
    false
}

/// Loopback / RFC1918 host test. Link-local is deliberately NOT included.
pub fn is_private_or_loopback_host(hostname: &str) -> bool {
    let host = hostname.to_lowercase();
    if host.is_empty() {
        return false;
    }
    if LOCAL_HOSTS.contains(&host.as_str()) {
        return true;
    }
    let addresses = host_addresses(&host);
    if let Some(ipv4) = addresses.ipv4.as_deref() {
        if is_loopback_ip(ipv4) || is_private_ip(ipv4) {
            return true;
        }
    }
    if let Some(ipv6) = addresses.ipv6 {
        if is_ipv6_loopback(&ipv6) {
            return true;
        }
    }
    false
}

/// Plain HTTP is allowed only for hosts passing [`is_private_or_loopback_host`].
pub fn http_allowed_for_host(hostname: &str) -> bool {
    is_private_or_loopback_host(hostname)
}

/// Is a RESOLVED address private, loopback, link-local or otherwise reserved?
pub fn is_private_or_reserved_ip(ip: &str) -> bool {
    let addresses = host_addresses(ip);
    if let Some(ipv4) = addresses.ipv4 {
        let o = octets(&ipv4);
        let (a, b) = (o[0], o[1]);
        if a == 0 {
            return true; // 0.0.0.0/8 "this network"
        }
        if a == 10 {
            return true; // RFC1918
        }
        if a == 100 && (64..=127).contains(&b) {
            return true; // 100.64/10 CGNAT
        }
        if a == 127 {
            return true; // loopback
        }
        if a == 169 && b == 254 {
            return true; // link-local + cloud metadata
        }
        if a == 172 && (16..=31).contains(&b) {
            return true; // RFC1918
        }
        if a == 192 && b == 168 {
            return true; // RFC1918
        }
        if a == 198 && (b == 18 || b == 19) {
            return true; // benchmarking
        }
        if a >= 224 {
            return true; // multicast, reserved, broadcast
        }
        return false;
    }
    if let Some(ipv6) = addresses.ipv6 {
        if ipv6.iter().all(|w| *w == 0) {
            return true; // ::
        }
        if is_ipv6_loopback(&ipv6) {
            return true; // ::1
        }
        if let Some(mapped) = ipv4_from_ipv6(&ipv6) {
            return is_private_or_reserved_ip(&mapped); // ::ffff:a.b.c.d, ::a.b.c.d
        }
        if (ipv6[0] & 0xfe00) == 0xfc00 {
            return true; // fc00::/7 unique local
        }
        if (ipv6[0] & 0xffc0) == 0xfe80 {
            return true; // fe80::/10 link-local
        }
        if (ipv6[0] & 0xff00) == 0xff00 {
            return true; // ff00::/8 multicast
        }
        return false;
    }
    false
}

fn parse_absolute(raw_url: &str) -> Option<Url> {
    Url::parse(raw_url.trim()).ok()
}

fn has_userinfo(parsed: &Url) -> bool {
    !parsed.username().is_empty() || parsed.password().is_some_and(|p| !p.is_empty())
}

/// The security core of the provider-URL policy: absolute http(s) URL, HTTPS
/// by default, HTTP only for private/loopback hosts, no embedded credentials,
/// and never the cloud-metadata range. Query strings are allowed here.
pub fn is_safe_provider_target_url(raw_url: &str) -> bool {
    let Some(parsed) = parse_absolute(raw_url) else {
        return false;
    };
    let hostname = parsed.host_str().unwrap_or("");
    if is_link_local_host(hostname) {
        return false;
    }
    let scheme = parsed.scheme();
    if scheme != "https" && !(scheme == "http" && is_private_or_loopback_host(hostname)) {
        return false;
    }
    if has_userinfo(&parsed) {
        return false;
    }
    true
}

/// Whether a provider base URL points at a local/LAN model server that needs
/// no API key. Returns false for unparseable URLs.
pub fn is_local_base_url(base_url: &str) -> bool {
    match parse_absolute(base_url) {
        Some(parsed) => is_private_or_loopback_host(parsed.host_str().unwrap_or("")),
        None => false,
    }
}

// ─── Base-URL normalization ────────────────────────────────────────────────

/// Validate + normalize a configured provider base URL: the host policy
/// above, no embedded credentials / query / fragment, and the endpoint-path
/// suffix stripped. Errors carry the user-facing message shown in Settings.
pub fn normalize_provider_url(raw_url: &str) -> Result<String, String> {
    let parsed = Url::parse(raw_url.trim()).map_err(|_| "Invalid URL".to_string())?;

    let hostname = parsed.host_str().unwrap_or("");
    // The cloud-metadata range first, and on its own message.
    if is_link_local_host(hostname) {
        return Err("Provider URLs cannot point at a link-local address (169.254.x.x). That range includes the cloud metadata service.".to_string());
    }
    let scheme = parsed.scheme();
    if scheme != "https" && !(scheme == "http" && is_private_or_loopback_host(hostname)) {
        return Err("Provider URLs must use HTTPS. HTTP is allowed only for localhost and private LAN addresses.".to_string());
    }
    if has_userinfo(&parsed)
        || parsed.query().is_some_and(|q| !q.is_empty())
        || parsed.fragment().is_some_and(|f| !f.is_empty())
    {
        return Err(
            "Provider URLs cannot include credentials, query parameters, or fragments."
                .to_string(),
        );
    }

    // Manipulate the path textually on the serialized URL rather than through
    // `set_path`, which would re-encode existing percent escapes.
    let serialized = parsed.to_string();
    let authority_end = match serialized.find("://") {
        Some(index) => {
            let after = &serialized[index + 3..];
            index + 3 + after.find('/').unwrap_or(after.len())
        }
        None => serialized.len(),
    };
    let mut path = serialized[authority_end..].to_string();
    path = path.trim_end_matches('/').to_string();
    for suffix in PROVIDER_URL_PATH_SUFFIXES {
        if path.ends_with(suffix) {
            path.truncate(path.len() - suffix.len());
            path = path.trim_end_matches('/').to_string();
            break;
        }
    }
    let mut out = format!("{}{}", &serialized[..authority_end], path);
    if out.ends_with('/') {
        out.pop();
    }
    Ok(out)
}

// ─── Redirect-hop policy (resolved-address half) ───────────────────────────

/// The DNS half of the SSRF guard: after the literal URL policy, resolve the
/// hostname and refuse if ANY answer is private/reserved.
///
/// `lookup` is injected (the caller owns the resolver); it returns every
/// address for the host. `allow_loopback` preserves the trader's own local
/// model server on a LITERAL loopback/private host only.
pub fn assert_safe_resolved_url<F>(
    raw_url: &str,
    allow_loopback: bool,
    mut lookup: F,
) -> Result<Vec<String>, String>
where
    F: FnMut(&str) -> Vec<String>,
{
    if !is_safe_provider_target_url(raw_url) {
        return Err("Blocked: the target URL failed the provider URL policy.".to_string());
    }
    let parsed = Url::parse(raw_url.trim())
        .map_err(|_| "Blocked: the target URL failed the provider URL policy.".to_string())?;
    let raw_host = parsed.host_str().unwrap_or("");
    let raw_host = raw_host.strip_prefix('[').unwrap_or(raw_host);
    let host = raw_host.strip_suffix(']').unwrap_or(raw_host).to_lowercase();

    if is_link_local_host(&host) {
        return Err("Blocked: the target is a link-local address. That range includes the cloud metadata service.".to_string());
    }
    if is_private_or_loopback_host(&host) {
        if !allow_loopback {
            return Err("Blocked: the target is a private or loopback address.".to_string());
        }
        return Ok(vec![host]);
    }

    let addresses: Vec<String> = lookup(&host)
        .into_iter()
        .filter(|address| !address.is_empty())
        .collect();
    if addresses.is_empty() {
        return Err(format!("Blocked: \"{host}\" did not resolve to any address."));
    }
    let refused: Vec<&str> = addresses
        .iter()
        .filter(|address| is_private_or_reserved_ip(address))
        .map(String::as_str)
        .collect();
    if !refused.is_empty() {
        return Err(format!(
            "Blocked: \"{host}\" resolves to a private or reserved address ({}).",
            refused.join(", ")
        ));
    }
    Ok(addresses)
}

// ─── Reasoning helpers ─────────────────────────────────────────────────────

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

/// Classify a reasoning gateway from its base URL (falling back to the raw
/// string when it is not a parseable URL, exactly like the JS module).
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // ── SSRF / loopback cases from tests/waveBStateAndSecurity.test.ts ──────

    #[test]
    fn private_or_reserved_ip_classifies_ipv4_ipv6_and_mapped() {
        for ip in [
            "127.0.0.1",
            "10.0.0.5",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "0.0.0.0",
            "100.64.0.1",
            "::1",
            "::",
            "fc00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
            "::ffff:7f00:1",
        ] {
            assert!(is_private_or_reserved_ip(ip), "{ip} must classify private/reserved");
        }
        for ip in ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"] {
            assert!(!is_private_or_reserved_ip(ip), "{ip} must classify public");
        }
    }

    #[test]
    fn private_or_reserved_ip_covers_cgnat_and_benchmarking() {
        // tests/waveC1DataAndSafety.test.ts refuses 100.64.0.1 and 198.18.0.1.
        for ip in [
            "100.64.0.1",
            "100.127.255.255",
            "198.18.0.1",
            "198.19.255.255",
            "224.0.0.1",
            "255.255.255.255",
        ] {
            assert!(is_private_or_reserved_ip(ip), "{ip} must classify reserved");
        }
        for ip in [
            "100.63.0.1",
            "100.128.0.1",
            "198.17.0.1",
            "198.20.0.1",
        ] {
            assert!(!is_private_or_reserved_ip(ip), "{ip} must classify public");
        }
    }

    fn lookup(host: &str) -> Vec<String> {
        match host {
            "evil.example" => vec!["127.0.0.1".to_string()],
            "meta.example" => vec!["169.254.169.254".to_string()],
            "mixed.example" => vec!["1.1.1.1".to_string(), "10.0.0.1".to_string()],
            "empty.example" => vec![],
            _ => vec!["93.184.216.34".to_string()],
        }
    }

    #[test]
    fn resolved_url_rejects_inward_answers_and_preserves_local_servers() {
        // A NAME resolving inward is refused even when loopback is allowed.
        assert!(assert_safe_resolved_url("https://evil.example/v1", true, lookup).is_err());
        assert!(assert_safe_resolved_url("https://meta.example/v1", false, lookup).is_err());
        assert!(assert_safe_resolved_url("https://mixed.example/v1", false, lookup).is_err());
        assert!(assert_safe_resolved_url("https://empty.example/v1", false, lookup).is_err());
        assert!(assert_safe_resolved_url("https://good.example/v1", false, lookup).is_ok());

        // LM Studio / Ollama on literal loopback keeps working.
        assert!(assert_safe_resolved_url("http://127.0.0.1:1234/v1", true, lookup).is_ok());
        assert!(assert_safe_resolved_url("http://localhost:11434/v1", true, lookup).is_ok());
        // …and is still refused when the caller does not permit it.
        assert!(assert_safe_resolved_url("http://127.0.0.1:1234/v1", false, lookup).is_err());
        assert!(assert_safe_resolved_url("http://localhost:11434/v1", false, lookup).is_err());
    }

    #[test]
    fn resolved_url_reports_the_js_error_strings() {
        let error = assert_safe_resolved_url("https://mixed.example/v1", false, lookup).unwrap_err();
        assert_eq!(
            error,
            "Blocked: \"mixed.example\" resolves to a private or reserved address (10.0.0.1)."
        );
        let error = assert_safe_resolved_url("https://empty.example/v1", false, lookup).unwrap_err();
        assert_eq!(error, "Blocked: \"empty.example\" did not resolve to any address.");
        let error = assert_safe_resolved_url("http://127.0.0.1:1/v1", false, lookup).unwrap_err();
        assert_eq!(error, "Blocked: the target is a private or loopback address.");
    }

    // ── Host classification ────────────────────────────────────────────────

    #[test]
    fn host_addresses_canonicalizes_brackets_and_mapped_forms() {
        assert_eq!(host_addresses("127.0.0.1").ipv4.as_deref(), Some("127.0.0.1"));
        assert_eq!(host_addresses("127.0.0.1").ipv6, None);
        assert_eq!(
            host_addresses("::ffff:127.0.0.1").ipv4.as_deref(),
            Some("127.0.0.1")
        );
        assert_eq!(
            host_addresses("::ffff:7f00:1").ipv4.as_deref(),
            Some("127.0.0.1")
        );
        assert_eq!(
            host_addresses("[::1]").ipv6,
            Some([0, 0, 0, 0, 0, 0, 0, 1])
        );
        assert_eq!(host_addresses("999.1.1.1").ipv4, None);
        assert_eq!(host_addresses("999.1.1.1").ipv6, None);
        let name = host_addresses("example.com");
        assert_eq!(name.ipv4, None);
        assert_eq!(name.ipv6, None);
    }

    #[test]
    fn link_local_is_metadata_but_not_private_lan() {
        assert!(is_link_local_host("169.254.169.254"));
        assert!(is_link_local_host("::ffff:169.254.169.254"));
        assert!(is_link_local_host("fe80::1"));
        assert!(!is_link_local_host("127.0.0.1"));
        assert!(!is_link_local_host("192.168.1.1"));

        assert!(!is_private_or_loopback_host("169.254.169.254"));
        assert!(!is_private_or_loopback_host("fe80::1"));
        assert!(!http_allowed_for_host("169.254.169.254"));
    }

    #[test]
    fn private_or_loopback_covers_named_loopback_and_rfc1918() {
        for host in [
            "localhost",
            "127.0.0.1",
            "127.0.0.5",
            "[::1]",
            "::1",
            "0.0.0.0",
            "10.1.2.3",
            "192.168.0.10",
            "172.20.0.1",
            "::ffff:127.0.0.1",
        ] {
            assert!(is_private_or_loopback_host(host), "{host} must be private/loopback");
            assert!(http_allowed_for_host(host), "{host} must allow http");
        }
        for host in ["8.8.8.8", "172.32.0.1", "example.com", "100.64.0.1"] {
            assert!(!is_private_or_loopback_host(host), "{host} must be public");
        }
        // The WHATWG parser normalizes a decimal IPv4 host before the filter.
        assert!(is_local_base_url("http://2130706433:1234/v1"));
    }

    #[test]
    fn safe_target_url_enforces_scheme_host_and_credentials() {
        assert!(is_safe_provider_target_url("https://example.com/v1"));
        assert!(is_safe_provider_target_url("https://example.com/v1?q=1"));
        assert!(is_safe_provider_target_url("http://127.0.0.1:1234/v1"));
        assert!(is_safe_provider_target_url("http://localhost:11434/v1"));
        assert!(!is_safe_provider_target_url("http://example.com/v1"));
        assert!(!is_safe_provider_target_url("https://169.254.169.254/latest"));
        assert!(!is_safe_provider_target_url("ftp://example.com/v1"));
        assert!(!is_safe_provider_target_url("https://user:pass@example.com/v1"));
        assert!(!is_safe_provider_target_url("not a url"));

        assert!(is_local_base_url("http://localhost:11434"));
        assert!(is_local_base_url("http://192.168.1.9:8080"));
        assert!(!is_local_base_url("https://example.com"));
        assert!(!is_local_base_url("not a url"));
    }

    // ── Base-URL normalization ─────────────────────────────────────────────

    #[test]
    fn normalize_provider_url_strips_all_six_suffixes() {
        let cases = [
            ("https://api.openai.com/v1/chat/completions", "https://api.openai.com/v1"),
            ("https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1"),
            ("https://example.com/v1/responses", "https://example.com/v1"),
            ("https://example.com/v1/models", "https://example.com/v1"),
            ("https://example.com/v1/chat", "https://example.com/v1"),
            ("https://example.com/v1/completions", "https://example.com/v1"),
        ];
        for (input, expected) in cases {
            assert_eq!(normalize_provider_url(input).unwrap(), expected, "{input}");
        }
        assert_eq!(
            normalize_provider_url("https://example.com/v1/").unwrap(),
            "https://example.com/v1"
        );
        assert_eq!(
            normalize_provider_url("https://example.com/").unwrap(),
            "https://example.com"
        );
        assert_eq!(
            normalize_provider_url("https://example.com/v1").unwrap(),
            "https://example.com/v1"
        );
        assert_eq!(
            normalize_provider_url("http://127.0.0.1:11434/v1").unwrap(),
            "http://127.0.0.1:11434/v1"
        );
    }

    #[test]
    fn normalize_provider_url_rejects_with_the_js_messages() {
        assert_eq!(
            normalize_provider_url("https://169.254.169.254/v1").unwrap_err(),
            "Provider URLs cannot point at a link-local address (169.254.x.x). That range includes the cloud metadata service."
        );
        assert_eq!(
            normalize_provider_url("http://example.com/v1").unwrap_err(),
            "Provider URLs must use HTTPS. HTTP is allowed only for localhost and private LAN addresses."
        );
        for input in [
            "https://user:pass@example.com/v1",
            "https://example.com/v1?x=1",
            "https://example.com/v1#frag",
        ] {
            assert_eq!(
                normalize_provider_url(input).unwrap_err(),
                "Provider URLs cannot include credentials, query parameters, or fragments."
            );
        }
        assert_eq!(normalize_provider_url("not a url").unwrap_err(), "Invalid URL");
    }

    // ── Reasoning helpers ─────────────────────────────────────────────────

    #[test]
    fn merge_reasoning_parts_dedupes_by_containment() {
        assert_eq!(merge_reasoning_parts(&["a", "b"], ""), "ab");
        assert_eq!(merge_reasoning_parts(&["abc", "bc"], ""), "abc");
        assert_eq!(merge_reasoning_parts(&["bc", "abc"], ""), "abc");
        assert_eq!(merge_reasoning_parts(&["", "x", ""], "-"), "x");
        assert_eq!(merge_reasoning_parts(&["one", "two"], "|"), "one|two");
    }

    #[test]
    fn extract_reasoning_fields_reads_all_aliases() {
        let record = json!({
            "reasoning_content": "r1",
            "reasoning_details": [{ "text": "r2" }],
        });
        assert_eq!(extract_reasoning_fields(&record), "r1r2");
        assert_eq!(
            extract_reasoning_fields(&json!({ "reasoning": "abc", "reasoning_content": "bc" })),
            "abc"
        );
        assert_eq!(extract_reasoning_fields(&json!("nope")), "");
        assert_eq!(extract_reasoning_fields(&Value::Null), "");
    }

    #[test]
    fn extract_reasoning_payload_handles_strings_arrays_and_objects() {
        assert_eq!(extract_reasoning_payload(&json!("hi")), "hi");
        assert_eq!(extract_reasoning_payload(&json!(["a", "b"])), "ab");
        assert_eq!(
            extract_reasoning_payload(&json!({ "thinking": "t", "summary": "s" })),
            "st"
        );
        assert_eq!(extract_reasoning_payload(&json!(42)), "");
    }

    #[test]
    fn split_chat_content_separates_thinking_from_answer() {
        let plain = split_chat_content_payload(&json!("hello"));
        assert_eq!(plain, ChatContentPayload { text: "hello".into(), reasoning: String::new() });

        let split = split_chat_content_payload(&json!([
            { "type": "text", "text": "hi" },
            { "type": "thinking", "thinking": "why" },
            { "type": "reasoning", "text": "because" },
            { "type": "text", "text": "there" },
            { "thought": true, "text": "hmm" },
        ]));
        assert_eq!(split.text, "hi\nthere");
        assert_eq!(split.reasoning, "whybecausehmm");

        let not_array = split_chat_content_payload(&json!(7));
        assert_eq!(not_array, ChatContentPayload::default());
    }

    #[test]
    fn classify_reasoning_gateway_matches_suffix_hosts() {
        assert_eq!(
            classify_reasoning_gateway("https://openrouter.ai/api/v1"),
            Some(ReasoningGateway::OpenRouter)
        );
        assert_eq!(
            classify_reasoning_gateway("openrouter.ai"),
            Some(ReasoningGateway::OpenRouter)
        );
        assert_eq!(
            classify_reasoning_gateway("https://api.kilocode.ai/v1"),
            Some(ReasoningGateway::Kilocode)
        );
        assert_eq!(
            classify_reasoning_gateway("https://kilo.ai"),
            Some(ReasoningGateway::Kilocode)
        );
        assert_eq!(classify_reasoning_gateway("https://example.com"), None);
        assert_eq!(classify_reasoning_gateway("https://notopenrouter.ai"), None);
    }

    #[test]
    fn request_reasoning_side_channel_sets_the_flag_only_when_asked() {
        let mut params = Map::new();
        request_reasoning_side_channel("https://openrouter.ai/api", "", "high", &mut params);
        assert_eq!(params.get("include_reasoning"), Some(&Value::Bool(true)));

        let mut params = Map::new();
        request_reasoning_side_channel("https://api.example.com", "deepseek-chat", "medium", &mut params);
        assert_eq!(params.get("include_reasoning"), Some(&Value::Bool(true)));

        let mut params = Map::new();
        request_reasoning_side_channel("https://api.example.com", "gpt-4o", "high", &mut params);
        assert!(params.is_empty());

        let mut params = Map::new();
        request_reasoning_side_channel("https://openrouter.ai/api", "", "off", &mut params);
        assert!(params.is_empty());
    }

    // ── Anthropic thinking ────────────────────────────────────────────────

    #[test]
    fn anthropic_thinking_gate_honours_every_condition() {
        let capable = AnthropicThinkingInput {
            model_id: Some("claude-sonnet-4-20250514"),
            max_tokens: Some(4096),
            ..Default::default()
        };
        assert!(anthropic_should_send_thinking(&capable));

        assert!(!anthropic_should_send_thinking(&AnthropicThinkingInput {
            json_mode: true,
            ..capable.clone()
        }));
        assert!(!anthropic_should_send_thinking(&AnthropicThinkingInput {
            reasoning_effort: Some("off"),
            ..capable.clone()
        }));
        assert!(!anthropic_should_send_thinking(&AnthropicThinkingInput {
            max_tokens: Some(1024),
            ..capable.clone()
        }));
        assert!(anthropic_should_send_thinking(&AnthropicThinkingInput {
            max_tokens: Some(1025),
            ..capable.clone()
        }));
        assert!(!anthropic_should_send_thinking(&AnthropicThinkingInput {
            capability_override: Some(false),
            ..capable.clone()
        }));

        let forced = AnthropicThinkingInput {
            model_id: Some("gpt-4o"),
            capability_override: Some(true),
            ..Default::default()
        };
        assert!(anthropic_should_send_thinking(&forced));

        let by_name = AnthropicThinkingInput {
            display_name: Some("claude-opus-4"),
            ..Default::default()
        };
        assert!(anthropic_should_send_thinking(&by_name));
    }

    #[test]
    fn thinking_budget_scales_by_effort_and_clamps() {
        assert_eq!(claude_thinking_budget_tokens(4096, None), 1433);
        assert_eq!(claude_thinking_budget_tokens(4096, Some("low")), 1024);
        assert_eq!(claude_thinking_budget_tokens(4096, Some("medium")), 1433);
        assert_eq!(claude_thinking_budget_tokens(4096, Some("high")), 2252);
        assert_eq!(claude_thinking_budget_tokens(4096, Some("max")), 3481);
        assert_eq!(claude_thinking_budget_tokens(2000, Some("max")), 1700);
        assert_eq!(claude_thinking_budget_tokens(1100, Some("low")), 1024);
        assert_eq!(claude_thinking_budget_tokens(1024, Some("high")), 1023);
    }

    #[test]
    fn anthropic_thinking_fields_omits_temperature_when_thinking() {
        let active = anthropic_thinking_fields(&AnthropicThinkingInput {
            model_id: Some("claude-sonnet-4"),
            max_tokens: Some(4096),
            temperature: Some(0.2),
            ..Default::default()
        });
        assert_eq!(active.temperature, None);
        assert_eq!(
            active.thinking,
            Some(json!({ "type": "enabled", "budget_tokens": 1433 }))
        );

        let inactive = anthropic_thinking_fields(&AnthropicThinkingInput {
            model_id: Some("gpt-4o"),
            temperature: Some(0.2),
            ..Default::default()
        });
        assert_eq!(inactive.temperature, Some(0.2));
        assert_eq!(inactive.thinking, None);

        let defaulted = anthropic_thinking_fields(&AnthropicThinkingInput::default());
        assert_eq!(defaulted.temperature, Some(0.7));
    }

    #[test]
    fn claude_traits_follow_family_and_version() {
        let adaptive = [
            ("claude-opus-5-6", true),
            ("claude-sonnet-5-6", true),
            ("anthropic/claude-sonnet-5", true),
            ("us.anthropic.claude-opus-4-7-v1:0", true),
            ("claude-haiku-5-5", true),
            ("claude-fable-5-2", true),
            ("Claude Opus 6", true),
            ("anthropic/claude-opus-4.6", false),
            ("claude-sonnet-4-6", false),
        ];
        for (id, rejects_sampling) in adaptive {
            assert_eq!(
                claude_model_traits(Some(id), None),
                ClaudeModelTraits {
                    thinking: Some(ClaudeThinking::Adaptive),
                    rejects_sampling,
                },
                "{id}"
            );
        }
        for id in [
            "claude-sonnet-4-20250514",
            "claude-opus-4-5",
            "claude-haiku-4-5-20251001",
            "claude-3-7-sonnet-latest",
        ] {
            assert_eq!(
                claude_model_traits(Some(id), None).thinking,
                Some(ClaudeThinking::Budget),
                "{id}"
            );
        }
        for id in ["claude-3-5-haiku-latest", "gpt-5", "gemini-3-pro", ""] {
            assert_eq!(claude_model_traits(Some(id), None).thinking, None, "{id}");
        }
        // The provider's name must not override a versioned id.
        assert_eq!(
            claude_model_traits(Some("claude-haiku-3"), Some("Claude Opus 5.6")).thinking,
            None
        );
    }

    #[test]
    fn adaptive_models_get_effort_and_never_a_budget_or_temperature() {
        let fields = |effort: Option<&str>, json_mode: bool, capability: Option<bool>| {
            anthropic_thinking_fields(&AnthropicThinkingInput {
                model_id: Some("claude-opus-5-6"),
                capability_override: capability,
                max_tokens: Some(8192),
                temperature: Some(0.2),
                json_mode,
                reasoning_effort: effort,
                tool_continuation: true,
                ..Default::default()
            })
        };
        let adaptive = Some(json!({ "type": "adaptive", "display": "summarized" }));
        let effort = |tier: &str| Some(json!({ "effort": tier }));
        assert_eq!(fields(Some("max"), false, None).thinking, adaptive);
        assert_eq!(fields(Some("max"), false, None).output_config, effort("max"));
        assert_eq!(fields(Some("auto"), false, None).thinking, adaptive);
        assert_eq!(fields(Some("auto"), false, None).output_config, None);
        assert_eq!(fields(Some("off"), false, None).thinking, None);
        assert_eq!(fields(Some("off"), false, None).output_config, effort("low"));
        assert_eq!(fields(Some("high"), true, None).thinking, None);
        assert_eq!(fields(Some("high"), true, None).output_config, effort("high"));
        assert_eq!(
            fields(Some("high"), false, Some(false)),
            AnthropicThinkingFields::default()
        );
        for tier in ["auto", "off", "low", "medium", "high", "max"] {
            assert_eq!(fields(Some(tier), false, None).temperature, None);
        }
    }

    #[test]
    fn budget_models_do_not_think_while_answering_a_tool_call() {
        let fields = anthropic_thinking_fields(&AnthropicThinkingInput {
            model_id: Some("claude-opus-4-5"),
            max_tokens: Some(8192),
            temperature: Some(0.3),
            tool_continuation: true,
            ..Default::default()
        });
        assert_eq!(fields.thinking, None);
        assert_eq!(fields.temperature, Some(0.3));
    }

    #[test]
    fn openai_shaped_bodies_lose_what_current_claude_refuses() {
        let body = |model: &str| {
            let mut body = json!({ "model": model, "temperature": 0.7, "tool_choice": "required" })
                .as_object()
                .unwrap()
                .clone();
            drop_unsupported_claude_params(&mut body);
            Value::Object(body)
        };
        assert_eq!(
            body("anthropic/claude-opus-5.6"),
            json!({ "model": "anthropic/claude-opus-5.6", "tool_choice": "auto" })
        );
        assert_eq!(body("gpt-5")["temperature"], json!(0.7));
        assert_eq!(body("claude-sonnet-4-6")["tool_choice"], json!("required"));
    }

    #[test]
    fn cached_system_is_none_for_empty_text() {
        assert_eq!(anthropic_cached_system(""), None);
        assert_eq!(
            anthropic_cached_system("sys"),
            Some(json!([{
                "type": "text",
                "text": "sys",
                "cache_control": { "type": "ephemeral" },
            }]))
        );
    }

    #[test]
    fn anthropic_cache_policy_marks_tool_system_and_trailing_message() {
        let mut body = json!({
            "tools": [{ "name": "t1" }, { "name": "t2" }],
            "system": [{ "type": "text", "text": "base" }],
            "messages": [
                { "role": "user", "content": "first" },
                { "role": "assistant", "content": [{ "type": "text", "text": "reply" }] }
            ]
        })
        .as_object()
        .unwrap()
        .clone();
        apply_anthropic_cache_policy(&mut body);
        assert!(body["tools"][0].get("cache_control").is_none());
        assert_eq!(body["tools"][1]["cache_control"], json!({ "type": "ephemeral" }));
        assert_eq!(body["system"][0]["cache_control"], json!({ "type": "ephemeral" }));
        assert_eq!(
            body["messages"][1]["content"][0]["cache_control"],
            json!({ "type": "ephemeral" })
        );
    }

    #[test]
    fn effective_temperature_omits_only_for_messages_with_thinking() {
        let chat = effective_temperature(&TemperatureInput {
            api_format: Some("chat_completions"),
            thinking: AnthropicThinkingInput {
                temperature: Some(0.4),
                ..Default::default()
            },
        });
        assert_eq!(chat.temperature, Some(0.4));
        assert_eq!(chat.requested, 0.4);
        assert_eq!(chat.omitted_because, None);

        let thinking = effective_temperature(&TemperatureInput {
            api_format: Some("messages"),
            thinking: AnthropicThinkingInput {
                model_id: Some("claude-sonnet-4"),
                max_tokens: Some(4096),
                temperature: Some(0.4),
                ..Default::default()
            },
        });
        assert_eq!(thinking.temperature, None);
        assert_eq!(thinking.requested, 0.4);
        assert_eq!(thinking.omitted_because, Some("thinking"));

        let plain = effective_temperature(&TemperatureInput {
            api_format: Some("messages"),
            thinking: AnthropicThinkingInput {
                model_id: Some("gpt-4o"),
                ..Default::default()
            },
        });
        assert_eq!(plain.temperature, Some(0.7));
        assert_eq!(plain.omitted_because, None);
    }

    // ── Gemini thinking ───────────────────────────────────────────────────

    #[test]
    fn gemini_thinking_params_respects_json_off_and_model() {
        assert_eq!(gemini_thinking_params(true, Some("gemini-2.0"), None, None), None);
        assert_eq!(gemini_thinking_params(false, Some("gemini-2.0"), Some("off"), None), None);
        assert_eq!(gemini_thinking_params(false, Some("gpt-4"), None, None), None);
        assert_eq!(
            gemini_thinking_params(false, Some("gemini-2.0-flash"), None, None),
            Some(json!({ "includeThoughts": true, "thinkingBudget": 8192 }))
        );
        assert_eq!(
            gemini_thinking_params(false, Some("thinking-model"), Some("high"), Some(4096)),
            Some(json!({ "includeThoughts": true, "thinkingBudget": 4095 }))
        );
        // An empty model id probes as "gemini" (the JS `id || 'gemini'`).
        assert_eq!(
            gemini_thinking_params(false, None, Some("low"), None),
            Some(json!({ "includeThoughts": true, "thinkingBudget": 2048 }))
        );
        assert_eq!(gemini_thinking_params(false, Some("gemini-2.0"), None, Some(1000)), None);
    }

    #[test]
    fn gemini_thinking_budget_scales_and_clamps() {
        assert_eq!(gemini_thinking_budget(Some("low"), None), Some(2048));
        assert_eq!(gemini_thinking_budget(None, None), Some(8192));
        assert_eq!(gemini_thinking_budget(Some("max"), None), Some(16384));
        assert_eq!(gemini_thinking_budget(Some("high"), Some(5000)), Some(4999));
        assert_eq!(gemini_thinking_budget(Some("high"), Some(1024)), None);
        assert_eq!(gemini_thinking_budget(Some("high"), Some(0)), Some(8192));
        assert_eq!(gemini_thinking_budget(Some("high"), Some(-5)), Some(8192));
    }
}
