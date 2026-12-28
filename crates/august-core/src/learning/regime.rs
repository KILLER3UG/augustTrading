//! Reads a regime and a coin from the many ways they are written.

use once_cell::sync::Lazy;
use regex::Regex;

use super::CaseRegime;

static UP_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\b(bull|up|uptrend|trending[-_ ]?up|markup)\b").expect("up regime regex")
});
static DOWN_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\b(bear|down|downtrend|trending[-_ ]?down|markdown)\b").expect("down regime regex")
});
static RANGE_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\b(neutral|range|ranging|chop|choppy|sideways|balance)\b").expect("range regime regex")
});

/// One of three regimes from any of the app's words for it (bull/bear/neutral, up/down/range, free
/// text). `None` for blank text.
pub fn normalise_regime(raw: &str) -> Option<CaseRegime> {
    if raw.trim().is_empty() {
        return None;
    }
    let s = raw.to_lowercase();
    if UP_RE.is_match(&s) {
        return Some(CaseRegime::Up);
    }
    if DOWN_RE.is_match(&s) {
        return Some(CaseRegime::Down);
    }
    if RANGE_RE.is_match(&s) {
        return Some(CaseRegime::Range);
    }
    None
}

fn strip_contract_suffix(s: &str) -> String {
    for suffix in ["USDT", "USDC", "USD", "PERP", "SWAP"] {
        if let Some(head) = s.strip_suffix(suffix) {
            let head = head.strip_suffix(&['-', '_', '/'][..]).unwrap_or(head);
            return head.to_string();
        }
    }
    s.to_string()
}

/// Base asset from any symbol shape: `ETH-USDT-SWAP` → `ETH`. An input that
/// folds to nothing keeps its upper-cased form.
pub fn coin_of(symbol: &str) -> String {
    let mut s = symbol.to_uppercase();
    s = s.trim().to_string();
    loop {
        let prev = s.clone();
        s = strip_contract_suffix(&s);
        if s == prev {
            break;
        }
    }
    let cleaned: String = s
        .chars()
        .filter(|c| !matches!(c, '-' | '_' | '/'))
        .collect();
    if cleaned.is_empty() {
        symbol.to_uppercase()
    } else {
        cleaned
    }
}
