//! Whether a text is about the coin, session or regime at hand.

use std::collections::HashSet;

use super::js_text::{is_js_whitespace, js_trim};

fn is_ascii_alnum(c: char) -> bool {
    c.is_ascii_alphanumeric()
}

/// Whether `needle` occurs with both ends accepted by `is_word`. Both texts must be lowercase
/// already.
fn contains_at_boundary(haystack: &str, needle: &str, is_word: fn(char) -> bool) -> bool {
    if needle.is_empty() {
        return false;
    }
    for (start, _) in haystack.char_indices() {
        if !haystack[start..].starts_with(needle) {
            continue;
        }
        let before_ok = haystack[..start]
            .chars()
            .next_back()
            .map_or(true, |c| !is_word(c));
        let after_ok = haystack[start + needle.len()..]
            .chars()
            .next()
            .map_or(true, |c| !is_word(c));
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

/// Whether `needle` occurs with no ASCII letter or digit on either side. An underscore may touch
/// it.
pub(super) fn contains_word_or_token(haystack_lower: &str, needle_lower: &str) -> bool {
    contains_at_boundary(haystack_lower, needle_lower, is_ascii_alnum)
}

/// The regex `\b` word set: ASCII alphanumeric plus underscore.
fn is_js_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// The failure-episode cues that add one point of urgency.
const AUTOPSY_CUES: [&str; 9] = [
    "autopsy",
    "leak",
    "cooldown",
    "giveback",
    "stop-out",
    "revenge",
    "rule",
    "avoid",
    "never",
];

/// `AUTOPSY_CUE_RE`: any cue as a whole word.
pub(super) fn has_autopsy_cue(lower: &str) -> bool {
    AUTOPSY_CUES
        .iter()
        .any(|cue| contains_at_boundary(lower, cue, is_js_word_char))
}

/// The symbol in capitals plus its base coin when it ends in a known suffix, then lowercased,
/// without repeats or one-letter tokens.
pub(super) fn normalize_symbol_tokens(raw: Option<&str>) -> Vec<String> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let upper: String = js_trim(raw)
        .to_uppercase()
        .chars()
        .filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        .collect();
    if upper.is_empty() {
        return Vec::new();
    }
    let mut tokens = vec![upper.to_lowercase()];
    for suffix in ["USDT", "USDC", "BUSD", "PERP"] {
        if upper.len() > suffix.len() && upper.ends_with(suffix) {
            tokens.push(upper[..upper.len() - suffix.len()].to_lowercase());
        }
    }
    let mut seen = HashSet::new();
    tokens
        .into_iter()
        .filter(|t| seen.insert(t.clone()))
        .filter(|t| t.chars().count() >= 2)
        .collect()
}

/// The spellings of a known UTC session. Any other text is only trimmed and lowercased.
pub(super) fn normalize_session_tokens(raw: Option<&str>) -> Vec<String> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let lowered = js_trim(raw).to_lowercase();
    let folded: String = lowered
        .chars()
        .filter(|c| !(*c == '_' || *c == '-' || is_js_whitespace(*c)))
        .collect();
    if folded.is_empty() {
        return Vec::new();
    }
    let tokens: &[&str] = match folded.as_str() {
        "newyork" | "ny" => &["newyork", "new york", "ny"],
        "london" => &["london"],
        "asia" => &["asia"],
        "late" => &["late"],
        _ => return vec![js_trim(raw).to_lowercase()],
    };
    tokens.iter().map(|t| t.to_string()).collect()
}

/// `normalizeRegimeTokens`: the head before `:`, lowercased, expanded to
/// its synonyms.
pub(super) fn normalize_regime_tokens(raw: Option<&str>) -> Vec<String> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let lowered = js_trim(raw).to_lowercase();
    let head = js_trim(lowered.split(':').next().unwrap_or("")).to_string();
    if head.is_empty() {
        return Vec::new();
    }
    let tokens: &[&str] = match head.as_str() {
        "range" | "ranging" => &["range", "ranging", "chop"],
        "chop" | "choppy" => &["chop", "choppy", "range"],
        "trend" | "trending" => &["trend", "trending"],
        "bull" | "bullish" => &["bull", "bullish", "uptrend"],
        "bear" | "bearish" => &["bear", "bearish", "downtrend"],
        _ => return vec![head],
    };
    tokens.iter().map(|t| t.to_string()).collect()
}
