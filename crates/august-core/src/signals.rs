//! Settles signals over candles, sums up their accuracy, and runs the fixed-rule lanes they are
//! compared with. Twin of `signalResolver.ts`, `signalAccuracy.ts` and `baselineLane.ts` in
//! `src/services/signals/`: change both.
//!
//! The first bar that touches `entry` opens the position. The first later bar that touches stop or
//! target ends it. When a bar touches both, its 1m bars decide, and if they can't, the stop counts
//! first. Fees count only on a filled signal.

mod baseline;
mod compare;
mod resolve;
#[cfg(test)]
mod tests;
mod types;

pub use self::baseline::{
    base_rate_for, momentum_baseline_for, momentum_entry_indices, resolve_long_lane,
};
pub use self::compare::{compare_to_rule, wilson_interval_95};
pub use self::resolve::{
    bracket_error, resolve_signal, risk_per_unit, signal_round_trip_cost_r, stop_distance_percent,
};
pub use self::types::{
    BaselineLane, ConfidenceInterval, LongLane, ResolutionDraft, ResolvePath, ResolvedStatus,
    RuleVerdict, SignalBaseRate, SignalBracket, SignalCandle, SignalDirection, SignalLevels,
    SignalRow, SignalRowResolution, SignalStatus, VsRuleVerdict,
};

/// The coarse resolution bar.
pub const SIGNAL_BAR_MS: i64 = 5 * 60_000;
/// The drill bar used only to order a coarse bar that contains both levels.
pub const SIGNAL_DRILL_BAR_MS: i64 = 60_000;

/// Taker fee per side, in basis points (the owner-approved tier).
pub use crate::math::FEE_TAKER_BPS;
/// Slippage is not modelled; zero is a label, not a claim.
pub const SLIPPAGE_BPS: f64 = 0.0;

/// The fixed baseline rule: 5m close crosses above SMA20, long at that close.
pub const BASELINE_RULE: &str =
    "5m close crosses above SMA20 → long at that close · stop −1% · target +2% · 4h";
pub const BASELINE_STOP_PCT: f64 = 0.01;
pub const BASELINE_REWARD_PCT: f64 = 0.02;
/// 4 hours of 5m bars.
pub const BASELINE_HORIZON_BARS: i64 = 48;
const SMA_PERIOD: usize = 20;
/// Shortest tape the lane will read: warmup plus a handful of live samples.
const MIN_TAPE_BARS: usize = SMA_PERIOD + 40;

/// Below this many paired calls `compare_to_rule` draws no interval.
pub const MIN_RULE_PAIRS: usize = 20;
