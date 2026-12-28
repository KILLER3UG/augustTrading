//! Rounding, and amounts as texts.

use crate::js::js_round;

pub(super) fn round2(n: f64) -> f64 {
    js_round(n * 100.0) / 100.0
}

pub(super) fn round6(n: f64) -> f64 {
    js_round(n * 1e6) / 1e6
}

pub(super) fn finite_positive(n: f64) -> bool {
    n.is_finite() && n > 0.0
}

pub(super) fn finite_positive_opt(n: Option<f64>) -> Option<f64> {
    n.filter(|v| finite_positive(*v))
}

/// `n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })`.
fn grouped_fixed_2(n: f64) -> String {
    let fixed = format!("{:.2}", n);
    let (int_part, frac) = fixed.split_once('.').unwrap_or((fixed.as_str(), "00"));
    let mut grouped = String::new();
    let digits: Vec<char> = int_part.chars().collect();
    for (i, ch) in digits.iter().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            grouped.push(',');
        }
        grouped.push(*ch);
    }
    format!("{}.{}", grouped, frac)
}

pub(super) fn signed_usd(n: f64) -> String {
    let sign = if n >= 0.0 { '+' } else { '-' };
    format!("{sign}${}", grouped_fixed_2(n.abs()))
}

/// `paperCore`'s `roundPrice` (two decimals) used in audited lines.
pub(super) fn round_price(n: f64) -> f64 {
    round2(n)
}
