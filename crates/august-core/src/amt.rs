//! The AMT (Auction Market Theory) auction snapshot. No I/O and no clock: the `asof` time is an
//! input.
//!
//! The rules are those of the backtest in `quant/amt_backtest.py` (`amt_full_2step_signals`,
//! `_volume_tier`, `rolling_value_area`, `va_overlap_pct`). Change both together.
//!
//! Only closed bars count. With `asof_ms`, bars that close after it are dropped first, so later
//! bars can never change a snapshot.
//!
//! A feed without a source is never made up: its field is `null` and its name is in
//! `missing_feeds`.

mod bar;
mod context;
mod detect;
mod entry;
mod series;
#[cfg(test)]
mod tests;
mod value_area;

use serde::{Deserialize, Serialize};

use crate::market::Kline;

pub use self::context::btc_above_1h_ema;
pub use self::detect::detect;
pub use self::series::timeframe_ms;

pub const DEFAULT_TF_SETUP: &str = "30m";
pub const DEFAULT_TF_TRIGGER: &str = "15m";

/// August has no source for these. They are always `null` and always listed.
pub const MISSING_FEEDS_ALWAYS: [&str; 4] = [
    "btc_dominance_pct",
    "btc_dominance_trend",
    "total_mcap_trend",
    "liquidation_imbalance",
];

fn high_of(bars: &[Kline]) -> f64 {
    bars.iter().map(|k| k.high).fold(f64::NEG_INFINITY, f64::max)
}

fn low_of(bars: &[Kline]) -> f64 {
    bars.iter().map(|k| k.low).fold(f64::INFINITY, f64::min)
}

/// Wins or losses in a row, from closed trades.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct StreakState {
    pub consecutive_wins: u32,
    pub consecutive_losses: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AmtLevels {
    pub vah: f64,
    pub poc: f64,
    pub val: f64,
    pub swing_high: f64,
    pub weekly_pivot: f64,
}

/// The snapshot. Models and the trading skill read these field names, so they must not change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AmtSnapshot {
    pub asset: String,
    pub market_cap_tier: String,
    pub session: String,
    pub timeframe_pair: String,
    pub htf_structure: String,
    pub prior_trend: String,
    pub va_overlap_pct: f64,
    pub price: f64,
    pub levels: AmtLevels,
    pub zone: String,
    pub next_lvn_zone: Option<[f64; 2]>,
    pub next_hvn_level: Option<f64>,
    pub event: String,
    pub vsa_tier: String,
    pub delta_sign: String,
    pub effort_result: String,
    pub move_classification: String,
    pub entry_gate_step1_anomaly: bool,
    pub entry_gate_step2_confirm: bool,
    pub distance_from_val_atr: f64,
    pub btc_state: String,
    pub coin_vs_btc_rs: String,
    pub btc_dominance_pct: Option<f64>,
    pub btc_dominance_trend: Option<String>,
    pub total_mcap_trend: Option<String>,
    pub liquidation_imbalance: Option<f64>,
    pub streak_state: StreakState,
    pub action: String,
    pub bias: String,
    pub missing_feeds: Vec<String>,
    pub asof_ms: i64,
}

/// The detector's input. The candle series are raw: the detector sorts and cleans them.
#[derive(Debug, Clone, Default)]
pub struct AmtInput {
    pub symbol: String,
    pub setup: Vec<Kline>,
    pub trigger: Vec<Kline>,
    pub four_hour: Vec<Kline>,
    pub btc_setup: Vec<Kline>,
    pub btc_trigger: Vec<Kline>,
    pub btc_four_hour: Vec<Kline>,
    pub streak: StreakState,
    pub asof_ms: Option<i64>,
    pub tf_setup: String,
    pub tf_trigger: String,
}

impl AmtInput {
    /// Without BTC candles, so an alt long stays WATCH.
    pub fn new(
        symbol: impl Into<String>,
        setup: Vec<Kline>,
        trigger: Vec<Kline>,
        four_hour: Vec<Kline>,
    ) -> Self {
        Self {
            symbol: symbol.into(),
            setup,
            trigger,
            four_hour,
            btc_setup: Vec::new(),
            btc_trigger: Vec::new(),
            btc_four_hour: Vec::new(),
            streak: StreakState::default(),
            asof_ms: None,
            tf_setup: DEFAULT_TF_SETUP.to_string(),
            tf_trigger: DEFAULT_TF_TRIGGER.to_string(),
        }
    }

    pub fn with_btc(mut self, setup: Vec<Kline>, trigger: Vec<Kline>, four_hour: Vec<Kline>) -> Self {
        self.btc_setup = setup;
        self.btc_trigger = trigger;
        self.btc_four_hour = four_hour;
        self
    }

    pub fn with_streak(mut self, wins: u32, losses: u32) -> Self {
        self.streak = StreakState { consecutive_wins: wins, consecutive_losses: losses };
        self
    }

    pub fn with_asof(mut self, asof_ms: i64) -> Self {
        self.asof_ms = Some(asof_ms);
        self
    }
}
