//! What the round trip costs, in R. Twin of `src/utils/netRiskReward.ts`: change both.

use crate::math::{js_round, FEE_TAKER_BPS};

/// Fees for entering and leaving. `cost_r` is `None` when the stop distance is not usable.
#[derive(Debug, Clone, PartialEq)]
pub struct RoundTripCost {
    pub cost_r: Option<f64>,
    pub known: bool,
}

/// The taker fee on both sides, in R. Slippage is not in it.
pub fn round_trip_cost_r(stop_distance_pct: f64) -> RoundTripCost {
    if !stop_distance_pct.is_finite() || stop_distance_pct <= 0.0 {
        return RoundTripCost { cost_r: None, known: false };
    }
    let stop_distance_fraction = stop_distance_pct / 100.0;
    let cost_fraction = (FEE_TAKER_BPS * 2.0) / 10_000.0;
    RoundTripCost {
        cost_r: Some(js_round((cost_fraction / stop_distance_fraction) * 10_000.0) / 10_000.0),
        known: true,
    }
}

/// The win rate, in percent, at which a plan breaks even after fees. Without a known cost, fees count as 0.
pub fn break_even_win_rate(reward_ratio: f64, cost_r: Option<f64>) -> Option<f64> {
    if !reward_ratio.is_finite() || reward_ratio <= -1.0 {
        return None;
    }
    let cost = match cost_r {
        Some(c) if c.is_finite() => c,
        _ => 0.0,
    };
    let win = (1.0 + cost) / (1.0 + reward_ratio);
    if !win.is_finite() {
        return None;
    }
    Some(js_round(win * 100.0 * 10_000.0) / 10_000.0)
}
