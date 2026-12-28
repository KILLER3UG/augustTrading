//! What one candle says: its volume, its delta, and what the volume achieved.

use crate::market::Kline;

pub const ATR_PERIOD: usize = 14;

/// Volume tiers, as multiples of the mean volume of the 48 setup bars before.
pub const VOLUME_TIER_LOW: f64 = 0.75;
pub const VOLUME_TIER_HIGH: f64 = 1.5;
pub const VOLUME_TIER_EXTREME: f64 = 3.0;

pub const EXHAUSTION_RANGE_ATR: f64 = 0.8;
pub const STRONG_DELTA_FRACTION: f64 = 0.20;
pub const ABSORPTION_BODY_MAX_FRACTION: f64 = 0.50;
pub const STEP2_BODY_MIN_FRACTION: f64 = 0.60;

pub(super) fn true_ranges(bars: &[Kline]) -> Vec<f64> {
    bars.iter()
        .enumerate()
        .map(|(i, k)| {
            let prev_close = if i == 0 { k.close } else { bars[i - 1].close };
            (k.high - k.low)
                .max((k.high - prev_close).abs())
                .max((k.low - prev_close).abs())
        })
        .collect()
}

/// ATR14 at `index`: the simple mean of the true range of the last 14 bars. Same as `causal_atr` in
/// `quant/amt_backtest.py`.
pub(super) fn atr_at(tr: &[f64], index: usize) -> Option<f64> {
    if index + 1 < ATR_PERIOD {
        return None;
    }
    let start = index + 1 - ATR_PERIOD;
    let sum: f64 = tr[start..=index].iter().sum();
    Some(sum / ATR_PERIOD as f64)
}

/// Mean volume of the `window` bars before `index`. `None` with fewer than 20 of them, or fewer than
/// `window` when that is less.
pub(super) fn prior_mean_volume(bars: &[Kline], index: usize, window: usize) -> Option<f64> {
    if index == 0 {
        return None;
    }
    let end = index.min(bars.len());
    let start = end.saturating_sub(window);
    if end - start < 20.min(window) {
        return None;
    }
    let sum: f64 = bars[start..end].iter().map(|k| k.volume).sum();
    Some(sum / (end - start) as f64)
}

/// Buying minus selling. Selling is the rest of the volume, so this is twice the buying minus the
/// volume. `None` without a real `taker_buy_volume`.
pub fn bar_delta(bar: &Kline) -> Option<f64> {
    let buy = bar.taker_buy_volume?;
    if !buy.is_finite() {
        return None;
    }
    Some(2.0 * buy - bar.volume)
}

/// Volume of the bar against the mean of the 48 setup bars before it. Same as `_volume_tier` in
/// `quant/amt_backtest.py`.
pub fn volume_tier(bar_volume: f64, prior_mean: Option<f64>) -> &'static str {
    let Some(mean) = prior_mean.filter(|m| *m > 0.0) else {
        return "average";
    };
    let ratio = bar_volume / mean;
    if ratio >= VOLUME_TIER_EXTREME {
        "extreme_high"
    } else if ratio >= VOLUME_TIER_HIGH {
        "high"
    } else if ratio < VOLUME_TIER_LOW {
        "low"
    } else {
        "average"
    }
}

/// The body as a part of the range. 0 for a flat bar.
pub fn body_fraction(bar: &Kline) -> f64 {
    let range = bar.high - bar.low;
    if range > 0.0 {
        (bar.close - bar.open).abs() / range
    } else {
        0.0
    }
}

/// Exhaustion: low volume tier and a narrowing spread (`range < 0.8 * ATR14`).
pub fn is_exhaustion(bar: &Kline, tier: &str, atr: f64) -> bool {
    tier == "low" && (bar.high - bar.low) < EXHAUSTION_RANGE_ATR * atr
}

/// Absorption: high volume, a delta of at least 20 % of the volume against the trade, and a body of
/// at most 50 % of the range. `direction` is `1` for long, `-1` for short, and `0` when either
/// delta sign counts.
pub fn is_absorption(bar: &Kline, tier: &str, delta: Option<f64>, direction: i8) -> bool {
    if !matches!(tier, "high" | "extreme_high") {
        return false;
    }
    let Some(d) = delta else { return false };
    if d.abs() < STRONG_DELTA_FRACTION * bar.volume {
        return false;
    }
    let opposes = match direction {
        1 => d < 0.0,
        -1 => d > 0.0,
        _ => true,
    };
    opposes && body_fraction(bar) <= ABSORPTION_BODY_MAX_FRACTION
}

/// Continuation: high volume, a body of at least 50 % of the range, and a delta in the bar's own
/// direction.
pub fn is_continuation(bar: &Kline, tier: &str, delta: Option<f64>) -> bool {
    if !matches!(tier, "high" | "extreme_high") {
        return false;
    }
    let Some(d) = delta else { return false };
    let solid = body_fraction(bar) >= ABSORPTION_BODY_MAX_FRACTION;
    solid && ((bar.close > bar.open && d > 0.0) || (bar.close < bar.open && d < 0.0))
}

/// What the volume achieved on one bar: `exhaustion`, `absorption`, `continuation` or `neutral`,
/// checked in that order.
pub fn effort_result(bar: &Kline, tier: &str, delta: Option<f64>, direction: i8, atr: f64) -> &'static str {
    if is_exhaustion(bar, tier, atr) {
        "exhaustion"
    } else if is_absorption(bar, tier, delta, direction) {
        "absorption"
    } else if is_continuation(bar, tier, delta) {
        "continuation"
    } else {
        "neutral"
    }
}

/// The confirmation of step 2: volume above the mean of the 20 bars before, a body of at least 60 %
/// of the range, and delta and close in the trade's direction (`1` long, `-1` short).
pub fn confirms_direction(bar: &Kline, prior_volume_mean: Option<f64>, delta: Option<f64>, direction: i8) -> bool {
    let Some(mean) = prior_volume_mean.filter(|m| *m > 0.0) else { return false };
    let Some(d) = delta else { return false };
    if bar.volume <= mean || body_fraction(bar) < STEP2_BODY_MIN_FRACTION {
        return false;
    }
    match direction {
        1 => d > 0.0 && bar.close > bar.open,
        -1 => d < 0.0 && bar.close < bar.open,
        _ => (d > 0.0 && bar.close > bar.open) || (d < 0.0 && bar.close < bar.open),
    }
}

pub fn delta_sign_of(delta: Option<f64>) -> &'static str {
    match delta {
        Some(d) if d > 0.0 => "positive",
        Some(d) if d < 0.0 => "negative",
        _ => "neutral",
    }
}
