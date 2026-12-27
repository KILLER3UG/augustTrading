//! How large a model's context window is, and how much of it a prompt may use. Twin of
//! `src/utils/contextWindow.ts`: change both. The tests replay
//! `tests/fixtures/context_window.json`, which `scripts/export-rust-parity-fixtures.ts` writes from
//! the TypeScript.
//!
//! The window comes from the first of: the trader's setting (`user`), a limit the provider stated
//! in an error (`measured`), 1,000,000. The size in a provider's model list is only shown, because
//! August can't check it.
//!
//! Where JavaScript behaves differently:
//!
//! - Numbers are `f64` and never cast to an integer.
//! - `positiveInt` checks `> 0` before it rounds down, so 0.5 becomes 0 and is kept.
//! - Regexes count UTF-16 units. `utf16_shadow` keeps that count.
//! - `\s`, `\d`, `\b` and `/i` match JavaScript's sets, which are not Rust's Unicode ones.
//! - `Number('')` is 0, so a capture of only commas is 0.
//! - `toLocaleString()` is fixed to commas: `1,000,000`.

use std::collections::HashMap;
use std::sync::Mutex;

use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};

// ── constants ──────────────────────────────────────────────────────────────

/// The owner's assumed window when nothing better is known (2026-10-20).
pub const DEFAULT_CONTEXT_WINDOW_TOKENS: f64 = 1_000_000.0;

/// Room kept back for the provider's chat template, tool schemas and framing.
pub const WIRE_FRAMING_SAFETY_TOKENS: f64 = 4_096.0;

/// The output budget the transport claims when a caller names none.
pub const DEFAULT_OUTPUT_RESERVE_TOKENS: f64 = 4_096.0;

/// How many recent turns compaction must never collapse.
pub const MIN_KEEP_MESSAGES: usize = 6;

/// How early auto-compaction fires, as a share of the effective window (90%).
pub const COMPACTION_TRIGGER_RATIO: f64 = 0.9;

// ── window resolution ──────────────────────────────────────────────────────

/// Where the resolved number came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContextWindowSource {
    User,
    Measured,
    Default,
}

/// The window to hold this call to, and the evidence that earned it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedContextWindow {
    pub tokens: f64,
    pub source: ContextWindowSource,
    /// One line for the trader: where this number came from.
    pub label: String,
}

/// The fields of `ModelOverride` this module reads (unknown keys are ignored).
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ContextWindowModelOverride {
    pub context_window: Option<f64>,
}

/// The keys `resolve_context_window` needs, so a caller may pass a subset.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ContextWindowInput {
    pub id: Option<String>,
    pub name: Option<String>,
    pub selected_model: Option<String>,
    pub context_window_tokens: Option<f64>,
    pub model_overrides: Option<HashMap<String, ContextWindowModelOverride>>,
    /// Not read here: the size from a model list must not shrink a request.
    pub model_context_windows: Option<HashMap<String, f64>>,
}

/// A positive finite number, rounded down, else `None`. The check comes first, so `0.5` gives
/// `Some(0)`.
fn positive_int(v: Option<f64>) -> Option<f64> {
    let v = v?;
    if !v.is_finite() || v <= 0.0 {
        return None;
    }
    Some(v.floor())
}

/// `n.toLocaleString()` for whole numbers: digits in groups of three, with commas.
fn js_locale_string(n: f64) -> String {
    let raw = format!("{n:.0}");
    let (sign, digits) = match raw.strip_prefix('-') {
        Some(rest) => ("-", rest),
        None => ("", raw.as_str()),
    };
    let mut grouped = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(ch);
    }
    format!("{sign}{grouped}")
}

// ── measured limits (learned from a rejection) ────────────────────────────

/// `providerId::modelId` to the limit that provider stated. Lost on restart; the first rejected
/// turn finds it again.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MeasuredContextWindows {
    entries: HashMap<String, f64>,
}

impl MeasuredContextWindows {
    pub fn new() -> Self {
        Self::default()
    }

    /// Test seam / restart: forget every measured limit.
    pub fn reset(&mut self) {
        self.entries.clear();
    }

    /// Save a limit the provider stated. Values outside a sensible range are refused, because a
    /// misread 4-token window would compact every later turn to nothing.
    pub fn record(&mut self, provider_id: &str, model_id: Option<&str>, tokens: f64) {
        let Some(model_id) = model_id.filter(|m| !m.is_empty()) else {
            return;
        };
        if !tokens.is_finite() {
            return;
        }
        let n = tokens.floor();
        if !(512.0..=100_000_000.0).contains(&n) {
            return;
        }
        self.entries.insert(format!("{provider_id}::{model_id}"), n);
    }

    /// The limit recorded for this provider + model, if any.
    pub fn get(&self, provider_id: &str, model_id: Option<&str>) -> Option<f64> {
        let model_id = model_id.filter(|m| !m.is_empty())?;
        self.entries
            .get(&format!("{provider_id}::{model_id}"))
            .copied()
    }
}

/// The process-wide store the app actually reads and writes.
static MEASURED_WINDOWS: Lazy<Mutex<MeasuredContextWindows>> =
    Lazy::new(|| Mutex::new(MeasuredContextWindows::new()));

fn with_measured<T>(f: impl FnOnce(&mut MeasuredContextWindows) -> T) -> T {
    let mut guard = MEASURED_WINDOWS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    f(&mut guard)
}

/// `recordMeasuredContextWindow`.
pub fn record_measured_context_window(provider_id: &str, model_id: Option<&str>, tokens: f64) {
    with_measured(|store| store.record(provider_id, model_id, tokens));
}

/// `measuredContextWindow`.
pub fn measured_context_window(provider_id: &str, model_id: Option<&str>) -> Option<f64> {
    with_measured(|store| store.get(provider_id, model_id))
}

/// `resetMeasuredContextWindows`.
pub fn reset_measured_context_windows() {
    with_measured(MeasuredContextWindows::reset);
}

// ── resolution ─────────────────────────────────────────────────────────────

/// `resolveContextWindow` against the process-wide measured store.
pub fn resolve_context_window(config: &ContextWindowInput) -> ResolvedContextWindow {
    with_measured(|store| resolve_context_window_in(config, store))
}

/// The window from a given store. Order: setting for this model, general setting, measured, 1M.
pub fn resolve_context_window_in(
    config: &ContextWindowInput,
    measured_windows: &MeasuredContextWindows,
) -> ResolvedContextWindow {
    let per_model_override = match config.selected_model.as_deref() {
        Some(model) if !model.is_empty() => config
            .model_overrides
            .as_ref()
            .and_then(|overrides| overrides.get(model))
            .and_then(|entry| positive_int(entry.context_window)),
        _ => None,
    };
    // The TypeScript checks these with `if (override)`, so a 0 (from a fraction under 1) falls
    // through here. The budgets below use `??` and keep it.
    if let Some(tokens) = per_model_override.filter(|tokens| *tokens != 0.0) {
        return ResolvedContextWindow {
            tokens,
            source: ContextWindowSource::User,
            label: format!("model override · {} tokens", js_locale_string(tokens)),
        };
    }
    if let Some(tokens) = positive_int(config.context_window_tokens).filter(|tokens| *tokens != 0.0) {
        return ResolvedContextWindow {
            tokens,
            source: ContextWindowSource::User,
            label: format!("your override · {} tokens", js_locale_string(tokens)),
        };
    }
    let provider_id = config.id.as_deref().unwrap_or("");
    let model_id = config.selected_model.as_deref();
    if let Some(tokens) = measured_windows.get(provider_id, model_id) {
        return ResolvedContextWindow {
            tokens,
            source: ContextWindowSource::Measured,
            label: format!(
                "stated by {} in a rejected request · {} tokens",
                config.name.as_deref().unwrap_or("the provider"),
                js_locale_string(tokens)
            ),
        };
    }
    ResolvedContextWindow {
        tokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
        source: ContextWindowSource::Default,
        label: format!(
            "assumed · {} tokens (this model has not stated one)",
            js_locale_string(DEFAULT_CONTEXT_WINDOW_TOKENS)
        ),
    }
}

// ── budgets ───────────────────────────────────────────────────────────────

/// `promptTokenCeiling`: min(90% trigger, window − reserve − framing), floored
/// at 1,024.
pub fn prompt_token_ceiling(window_tokens: Option<f64>, output_reserve_tokens: Option<f64>) -> f64 {
    let w = positive_int(window_tokens).unwrap_or(DEFAULT_CONTEXT_WINDOW_TOKENS);
    let r = positive_int(output_reserve_tokens).unwrap_or(DEFAULT_OUTPUT_RESERVE_TOKENS);
    let wire_fit = w - r - WIRE_FRAMING_SAFETY_TOKENS;
    let trigger = (w * COMPACTION_TRIGGER_RATIO).floor();
    trigger.min(wire_fit).max(1_024.0)
}

/// Output tokens left after this prompt and the framing reserve. Never negative.
pub fn output_token_budget(
    window_tokens: Option<f64>,
    prompt_tokens: Option<f64>,
    framing_tokens: Option<f64>,
) -> f64 {
    let w = positive_int(window_tokens).unwrap_or(DEFAULT_CONTEXT_WINDOW_TOKENS);
    let p = prompt_tokens
        .filter(|v| v.is_finite())
        .map(|v| v.floor().max(0.0))
        .unwrap_or(0.0);
    let f = positive_int(framing_tokens).unwrap_or(WIRE_FRAMING_SAFETY_TOKENS);
    (w - p - f).max(0.0)
}

// ── reading a provider's own limit out of a rejection ─────────────────────

/// JavaScript's whitespace, as a character class. Unlike Rust's `\s` it has U+FEFF and lacks
/// U+0085.
const JS_WS_INNER: &str =
    r"\t\n\u{0B}\u{0C}\r \u{00A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}";

/// JS `\b` is the ASCII word boundary; Rust's is Unicode-aware.
const ASCII_WORD_BOUNDARY: &str = r"(?-u:\b)";

fn limit_patterns() -> Vec<Regex> {
    let ws = JS_WS_INNER;
    let dot = r"[^\n\r\u{2028}\u{2029}]";
    [
        // OpenAI / most OpenAI-compatible gateways.
        format!(r"maximum context length is[{ws}]*\(?([0-9,]+)\)?[{ws}]*tokens?"),
        format!(r"max(?:imum)? context length of[{ws}]*\(?([0-9,]+)\)?[{ws}]*tokens?"),
        format!(r"context length is[{ws}]*\(?([0-9,]+)\)?[{ws}]*tokens?"),
        // "prompt is too long: 210000 tokens > 200000 maximum" (Anthropic).
        format!(r">[{ws}]*([0-9,]+)[{ws}]*maximum"),
        format!(r"prompt is too long[^0-9]*([0-9,]+)[{ws}]*(?:tokens?|characters?){dot}*?max"),
        // llama.cpp / vLLM / Ollama / Gemini shapes.
        format!(r"(?:n_ctx|context[{ws}_]+(?:size|window|length)|max[{ws}_]+context[{ws}_]+length|model[{ws}_]+context[{ws}_]+window|max[{ws}_]+model[{ws}_]+len|input[{ws}_]+token[{ws}_]+limit)[^0-9]{{0,12}}([0-9,]+)"),
        format!(r"(?:context window|context of)[^0-9]{{0,20}}([0-9,]+)[{ws}]*tokens?"),
        format!(r"{ASCII_WORD_BOUNDARY}(?:exceeds?|over|beyond){ASCII_WORD_BOUNDARY}[^0-9]{{0,30}}?(?:context|input|token)[^0-9]{{0,20}}([0-9,]+)"),
    ]
    .into_iter()
    .map(|pattern| Regex::new(&pattern).expect("context limit pattern compiles"))
    .collect()
}

static LIMIT_PATTERNS: Lazy<Vec<Regex>> = Lazy::new(limit_patterns);

static NUMBER_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[0-9][0-9,]*").unwrap());

static LIMIT_KEYWORD_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(concat!(
        r"(?-u:\b)",
        r"(?:maximum|max|limit|window|context)",
        r"(?-u:\b)"
    ))
    .unwrap()
});

static CONTEXT_ERROR_RE: Lazy<Regex> = Lazy::new(|| {
    let ws = JS_WS_INNER;
    Regex::new(&format!(
        r"context[{ws}_]+(?:length|size|window|token)|maximum context|prompt is too long|too many tokens|token count|context overflow|input is too long|request payload too large"
    ))
    .unwrap()
});

static INVALID_REQUEST_RE: Lazy<Regex> = Lazy::new(|| Regex::new("invalid_request").unwrap());
static TOKEN_RE: Lazy<Regex> = Lazy::new(|| Regex::new("token").unwrap());

/// The text with JavaScript's length. A character outside the BMP counts as two there, so it
/// becomes two U+E000 placeholders, which match nothing. ASCII letters become lowercase, as `/i`
/// would treat them.
fn utf16_shadow(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if (ch as u32) > 0xFFFF {
            out.push('\u{E000}');
            out.push('\u{E000}');
        } else if ch.is_ascii_uppercase() {
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push(ch);
        }
    }
    out
}

fn is_js_line_terminator(ch: char) -> bool {
    matches!(ch, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `isContextLengthError`.
pub fn is_context_length_error(message: Option<&str>) -> bool {
    is_context_length_error_shadow(&utf16_shadow(message.unwrap_or("")))
}

fn is_context_length_error_shadow(shadow: &str) -> bool {
    if CONTEXT_ERROR_RE.is_match(shadow) {
        return true;
    }
    // The last pattern is `invalid_request.{0,80}token`, where `.` stops at a line end. Only the
    // first `token` after a start can match, because any later one is farther away.
    let starts: Vec<usize> = INVALID_REQUEST_RE
        .find_iter(shadow)
        .map(|m| shadow[..m.end()].chars().count())
        .collect();
    if starts.is_empty() {
        return false;
    }
    let ends: Vec<usize> = TOKEN_RE
        .find_iter(shadow)
        .map(|m| shadow[..m.start()].chars().count())
        .collect();
    for start in starts {
        let Some(&end) = ends.iter().find(|end| **end >= start) else {
            continue;
        };
        if end - start <= 80
            && !shadow
                .chars()
                .skip(start)
                .take(end - start)
                .any(is_js_line_terminator)
        {
            return true;
        }
    }
    false
}

/// `Number(raw)` without commas. An empty text is 0, and too many digits give infinity, which the
/// callers refuse.
fn to_number(raw: &str) -> f64 {
    let stripped: String = raw.chars().filter(|ch| *ch != ',').collect();
    if stripped.is_empty() {
        return 0.0;
    }
    stripped.parse::<f64>().unwrap_or(f64::NAN)
}

/// The window that a provider's error states, or `None`. Only 512 to 100,000,000 counts.
pub fn context_length_limit_from_error(message: Option<&str>) -> Option<f64> {
    let text = message.unwrap_or("");
    if text.is_empty() {
        return None;
    }
    let shadow = utf16_shadow(text);
    if !is_context_length_error_shadow(&shadow) {
        return None;
    }
    for pattern in LIMIT_PATTERNS.iter() {
        let Some(captures) = pattern.captures(&shadow) else {
            continue;
        };
        let n = to_number(&captures[1]);
        if n.is_finite() && (512.0..=100_000_000.0).contains(&n) {
            return Some(n.floor());
        }
    }
    fallback_limit_from_error(&shadow)
}

/// For errors that no pattern captured: the smallest sensible number, preferring one within 32
/// units of a word such as maximum, limit or window.
fn fallback_limit_from_error(shadow: &str) -> Option<f64> {
    let mut numbers: Vec<(f64, usize, usize)> = Vec::new();
    let mut cursor = 0usize;
    let mut units = 0usize;
    for m in NUMBER_RE.find_iter(shadow) {
        units += shadow[cursor..m.start()].chars().count();
        cursor = m.start();
        let index = units;
        let width = m.as_str().chars().count();
        let value = to_number(m.as_str());
        if value.is_finite() && (512.0..=100_000_000.0).contains(&value) {
            numbers.push((value, index, width));
        }
    }
    if numbers.is_empty() {
        return None;
    }
    let mut keywords: Vec<(usize, usize)> = Vec::new();
    let mut cursor = 0usize;
    let mut units = 0usize;
    for m in LIMIT_KEYWORD_RE.find_iter(shadow) {
        units += shadow[cursor..m.start()].chars().count();
        cursor = m.start();
        let start = units;
        let end = start + m.as_str().chars().count();
        keywords.push((start, end));
    }
    let adjacent: Vec<f64> = numbers
        .iter()
        .filter(|(_, index, width)| {
            keywords
                .iter()
                .any(|(start, end)| *end >= index.saturating_sub(32) && *start <= index + width + 32)
        })
        .map(|(value, _, _)| *value)
        .collect();
    let pool: Vec<f64> = if adjacent.is_empty() {
        numbers.iter().map(|(value, _, _)| *value).collect()
    } else {
        adjacent
    };
    Some(
        pool.iter()
            .map(|value| value.floor())
            .fold(f64::INFINITY, f64::min),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const FIXTURE: &str = include_str!("../tests/fixtures/context_window.json");

    fn fixture() -> Value {
        serde_json::from_str(FIXTURE).expect("context_window.json parses")
    }

    fn cases<'a>(fx: &'a Value, prefix: &'a str) -> impl Iterator<Item = &'a Value> + 'a {
        fx["cases"]
            .as_array()
            .expect("cases array")
            .iter()
            .filter(move |c| {
                c["name"]
                    .as_str()
                    .is_some_and(|name| name.starts_with(prefix))
            })
    }

    /// A number from the fixture. `null` is `None`, and NaN and infinity are written as strings,
    /// because JSON has neither.
    fn js_num(v: &Value) -> Option<f64> {
        match v {
            Value::Null => None,
            Value::Number(n) => n.as_f64(),
            Value::String(s) => match s.as_str() {
                "NaN" => Some(f64::NAN),
                "Infinity" => Some(f64::INFINITY),
                "-Infinity" => Some(f64::NEG_INFINITY),
                other => panic!("unknown number sentinel {other}"),
            },
            other => panic!("not a JS number: {other}"),
        }
    }

    #[test]
    fn constants_match() {
        let fx = fixture();
        let case = fx["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == "constants")
            .expect("constants case");
        let expected = &case["expected"];
        assert_eq!(
            DEFAULT_CONTEXT_WINDOW_TOKENS,
            expected["defaultContextWindowTokens"].as_f64().unwrap()
        );
        assert_eq!(
            WIRE_FRAMING_SAFETY_TOKENS,
            expected["wireFramingSafetyTokens"].as_f64().unwrap()
        );
        assert_eq!(
            DEFAULT_OUTPUT_RESERVE_TOKENS,
            expected["defaultOutputReserveTokens"].as_f64().unwrap()
        );
        assert_eq!(
            MIN_KEEP_MESSAGES as f64,
            expected["minKeepMessages"].as_f64().unwrap()
        );
        assert_eq!(
            COMPACTION_TRIGGER_RATIO,
            expected["compactionTriggerRatio"].as_f64().unwrap()
        );
    }

    #[test]
    fn resolve_context_window_matches_every_fixture_case() {
        let fx = fixture();
        let mut seen = 0;
        for c in cases(&fx, "resolve-") {
            seen += 1;
            let config: ContextWindowInput =
                serde_json::from_value(c["input"]["config"].clone()).expect("config");
            let mut store = MeasuredContextWindows::new();
            for row in c["input"]["measured"].as_array().expect("measured array") {
                let row = row.as_array().expect("triple");
                store.record(
                    row[0].as_str().unwrap(),
                    Some(row[1].as_str().unwrap()),
                    row[2].as_f64().unwrap(),
                );
            }
            let expected: ResolvedContextWindow =
                serde_json::from_value(c["expected"].clone()).expect("expected");
            assert_eq!(
                resolve_context_window_in(&config, &store),
                expected,
                "{}",
                c["name"]
            );
        }
        assert_eq!(seen, 28, "every resolve fixture case ran");
    }

    #[test]
    fn prompt_token_ceiling_matches_every_fixture_case() {
        let fx = fixture();
        let mut seen = 0;
        for c in cases(&fx, "ceiling-") {
            seen += 1;
            let input = c["input"].as_array().expect("input pair");
            let actual = prompt_token_ceiling(js_num(&input[0]), js_num(&input[1]));
            assert_eq!(
                actual,
                c["expected"].as_f64().expect("expected number"),
                "{}",
                c["name"]
            );
        }
        assert_eq!(seen, 24, "every ceiling fixture case ran");
    }

    #[test]
    fn output_token_budget_matches_every_fixture_case() {
        let fx = fixture();
        let mut seen = 0;
        for c in cases(&fx, "output-budget-") {
            seen += 1;
            let input = c["input"].as_array().expect("input triple");
            let actual =
                output_token_budget(js_num(&input[0]), js_num(&input[1]), js_num(&input[2]));
            assert_eq!(
                actual,
                c["expected"].as_f64().expect("expected number"),
                "{}",
                c["name"]
            );
        }
        assert_eq!(seen, 21, "every output-budget fixture case ran");
    }

    #[test]
    fn context_error_classifier_matches_every_fixture_case() {
        let fx = fixture();
        let mut seen = 0;
        for c in cases(&fx, "is-context-error-") {
            seen += 1;
            let actual = is_context_length_error(c["input"].as_str());
            assert_eq!(
                actual,
                c["expected"].as_bool().expect("expected bool"),
                "{}",
                c["name"]
            );
        }
        assert_eq!(seen, 34, "every classifier fixture case ran");
    }

    #[test]
    fn context_limit_reader_matches_every_fixture_case() {
        let fx = fixture();
        let mut seen = 0;
        for c in cases(&fx, "limit-from-error-") {
            seen += 1;
            let actual = context_length_limit_from_error(c["input"].as_str());
            assert_eq!(actual, c["expected"].as_f64(), "{}", c["name"]);
        }
        assert_eq!(seen, 57, "every limit-reader fixture case ran");
    }

    #[test]
    fn measured_window_store_matches_every_fixture_case() {
        let fx = fixture();
        let mut seen = 0;
        for c in cases(&fx, "measured-") {
            seen += 1;
            let mut store = MeasuredContextWindows::new();
            let mut actual: Vec<Option<f64>> = Vec::new();
            for op in c["input"]["ops"].as_array().expect("ops array") {
                match op["op"].as_str().expect("op name") {
                    "record" => {
                        let tokens =
                            js_num(op.get("tokens").unwrap_or(&Value::Null)).unwrap_or(f64::NAN);
                        store.record(
                            op["providerId"].as_str().unwrap_or(""),
                            Some(op["modelId"].as_str().unwrap_or("")),
                            tokens,
                        );
                        actual.push(None);
                    }
                    "read" => actual.push(store.get(
                        op["providerId"].as_str().unwrap_or(""),
                        Some(op["modelId"].as_str().unwrap_or("")),
                    )),
                    "reset" => {
                        store.reset();
                        actual.push(None);
                    }
                    other => panic!("unknown measured op {other}"),
                }
            }
            let expected: Vec<Option<f64>> = c["expected"]
                .as_array()
                .expect("expected array")
                .iter()
                .map(|v| v.as_f64())
                .collect();
            assert_eq!(actual, expected, "{}", c["name"]);
        }
        assert_eq!(seen, 15, "every measured-store fixture case ran");
    }

    #[test]
    fn global_measured_store_round_trips() {
        reset_measured_context_windows();
        record_measured_context_window("p", Some("m"), 131_072.0);
        assert_eq!(measured_context_window("p", Some("m")), Some(131_072.0));
        let resolved = resolve_context_window(&ContextWindowInput {
            id: Some("p".to_string()),
            selected_model: Some("m".to_string()),
            ..ContextWindowInput::default()
        });
        assert_eq!(resolved.tokens, 131_072.0);
        assert_eq!(resolved.source, ContextWindowSource::Measured);
        reset_measured_context_windows();
        assert_eq!(measured_context_window("p", Some("m")), None);
    }

    #[test]
    fn utf16_shadow_counts_code_units_and_folds_ascii_case() {
        assert_eq!(utf16_shadow("A😀b"), "a\u{E000}\u{E000}b");
        assert_eq!(utf16_shadow("😀").chars().count(), 2);
        assert_eq!(utf16_shadow("Context"), "context");
        // Non-ASCII letters keep their identity: JS /i never maps them onto ASCII.
        assert_eq!(utf16_shadow("ſ\u{212A}"), "ſ\u{212A}");
    }

    #[test]
    fn js_regex_dialects_differ_from_rust_defaults() {
        // \s: JS includes U+FEFF and excludes U+0085 NEL.
        assert!(is_context_length_error(Some("context\u{FEFF}length")));
        assert!(!is_context_length_error(Some("context\u{0085}length")));
        // \d is ASCII: Arabic-Indic digits are not digits to JS.
        assert_eq!(
            context_length_limit_from_error(Some("context length is ١٢٨٠٠٠ tokens")),
            None
        );
        // The dot does not cross a line terminator: pattern 5 cannot reach max.
        assert_eq!(
            context_length_limit_from_error(Some("prompt is too long: 5000 tokens\nmax 4000")),
            Some(4_000.0)
        );
    }
}
