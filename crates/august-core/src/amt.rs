//! Deterministic, strictly causal AMT (Auction Market Theory) auction snapshot.
//!
//! Pure: no I/O, no clock reads (the `asof` time is an input). The rule set is
//! the one the Clock A backtest measures in `quant/amt_backtest.py`
//! (`amt_full_2step_signals`, `_volume_tier`, `rolling_value_area`,
//! `va_overlap_pct`), so the live snapshot and the backtest read the same tape.
//!
//! Every bar used is a CLOSED bar: when `asof_ms` is given, bars whose close
//! time (`open_ms + tf_ms`) is after `asof_ms` are dropped before any read, so
//! appending future bars can never change the snapshot.
//!
//! A feed that has no source is never invented: `btc_dominance_pct`,
//! `btc_dominance_trend`, `total_mcap_trend` and `liquidation_imbalance` are
//! always `null` and always named in `missing_feeds`, and a bar without
//! `taker_buy_volume` yields `delta_sign: "neutral"` plus a `missing_feeds`
//! entry instead of a guessed delta.

use serde::{Deserialize, Serialize};

use crate::market::{build_volume_profile, Kline, VolumeProfileRead, VolumeProfileOptions};

// ─── constants (declared parameters, matching quant/amt_backtest.py) ─────────

/// Setup / trigger timeframe labels when the caller does not override them.
pub const DEFAULT_TF_SETUP: &str = "30m";
pub const DEFAULT_TF_TRIGGER: &str = "15m";
pub const DEFAULT_TF_HIGHER: &str = "4h";

/// Value area: the prior N setup bars (excluding the read bar), 48 bins, 70 %.
pub const VA_LOOKBACK: usize = 48;
pub const VA_VOLUME_PCT: f64 = 0.70;
pub const VA_BINS: usize = 48;
/// Value-area overlap below this is a fresh auction, at/above it is acceptance.
pub const VA_OVERLAP_MIN_PCT: f64 = 60.0;

/// ATR14 = simple mean of true range over the last 14 closed bars.
pub const ATR_PERIOD: usize = 14;
/// POC-retest (anti-chase) trigger: price further than this many ATR from VAL.
pub const POC_RETEST_ATR: f64 = 1.5;

/// Volume tier thresholds against the mean volume of the prior 48 setup bars.
pub const VOLUME_TIER_LOW: f64 = 0.75;
pub const VOLUME_TIER_HIGH: f64 = 1.5;
pub const VOLUME_TIER_EXTREME: f64 = 3.0;
/// Mean-volume window for the step-2 confirmation bar.
pub const STEP2_VOLUME_MEAN_BARS: usize = 20;

/// Effort-vs-result / gate thresholds.
pub const EXHAUSTION_RANGE_ATR: f64 = 0.8;
pub const STRONG_DELTA_FRACTION: f64 = 0.20;
pub const ABSORPTION_BODY_MAX_FRACTION: f64 = 0.50;
pub const STEP2_BODY_MIN_FRACTION: f64 = 0.60;

/// BTC regime reads (BTC first; the backtest's 1h EMA50 filter, on the setup TF).
pub const BTC_EMA_PERIOD: usize = 50;
pub const BTC_SELLOFF_RETURN_PCT: f64 = -3.0;
pub const BTC_IMPULSE_RETURN_PCT: f64 = 5.0;
/// Setup-TF return window for the BTC state and the coin/BTC relative strength.
pub const BTC_RETURN_WINDOW: usize = 48;
/// Coin vs BTC 48-bar return gap, in percentage points, that reads as a side.
pub const RS_THRESHOLD_PCT: f64 = 1.0;

/// 4h trend / structure reads.
pub const HTF_STRUCTURE_LOOKBACK: usize = 30;
pub const HTF_TREND_LOOKBACK: usize = 6;
pub const HTF_TREND_THRESHOLD_PCT: f64 = 1.0;

/// 3-streak circuit breaker.
pub const STREAK_PAUSE_THRESHOLD: u32 = 3;

/// The feeds with no source in this build: always null, always listed.
pub const MISSING_FEEDS_ALWAYS: [&str; 4] = [
    "btc_dominance_pct",
    "btc_dominance_trend",
    "total_mcap_trend",
    "liquidation_imbalance",
];

/// The small static large-cap table. Anything not listed is `"unknown"` —
/// never guessed from a price or a name.
pub const LARGE_CAP_BASES: [&str; 28] = [
    "BTC", "ETH", "SOL", "XRP", "BNB", "DOGE", "ADA", "TRX", "TON", "AVAX", "LINK", "DOT",
    "LTC", "BCH", "UNI", "XLM", "HBAR", "ATOM", "NEAR", "ETC", "FIL", "MATIC", "POL", "ICP",
    "ARB", "OP", "SUI", "APT",
];

/// Quote suffixes stripped before the market-cap lookup.
const QUOTE_SUFFIXES: [&str; 5] = ["USDT", "USDC", "BUSD", "USD", "PERP"];

/// The 4h bucket width in milliseconds.
const HOUR_MS: i64 = 3_600_000;
const FOUR_HOUR_MS: i64 = 4 * HOUR_MS;
const WEEK_MS: i64 = 7 * 24 * HOUR_MS;
/// The first Monday 00:00 UTC after the epoch (1970-01-05; the epoch is a Thursday).
const FIRST_MONDAY_MS: i64 = 4 * 24 * HOUR_MS;

// ─── types ──────────────────────────────────────────────────────────────────

/// Journal streak state (closed trades only).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct StreakState {
    pub consecutive_wins: u32,
    pub consecutive_losses: u32,
}

/// The price levels block of the snapshot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AmtLevels {
    pub vah: f64,
    pub poc: f64,
    pub val: f64,
    pub swing_high: f64,
    pub weekly_pivot: f64,
}

/// The auction snapshot, serialized with the exact HANDOFF D1 field names.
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

/// Everything the detector reads. All candle series are raw (the detector
/// sorts, dedups and truncates them causally itself).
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
    /// The minimum call: symbol + the three candle series of the symbol.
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

// ─── timeframe parsing & strictly causal preparation ────────────────────────

/// Milliseconds of a Binance-style timeframe label (`15m`, `30m`, `1h`, `4h`, `1d`, `1w`).
pub fn timeframe_ms(label: &str) -> Option<i64> {
    let trimmed = label.trim();
    let split = trimmed.find(|c: char| !c.is_ascii_digit())?;
    let (num, unit) = trimmed.split_at(split);
    let count: i64 = num.parse().ok()?;
    if count <= 0 {
        return None;
    }
    let unit_ms = match unit {
        "m" => 60_000,
        "h" => HOUR_MS,
        "d" => 24 * HOUR_MS,
        "w" => WEEK_MS,
        _ => return None,
    };
    Some(count * unit_ms)
}

/// Open time of one kline in milliseconds: seconds are scaled, milliseconds kept.
pub fn kline_open_ms(time: f64) -> Option<i64> {
    if !time.is_finite() || time <= 0.0 {
        return None;
    }
    Some(if time < 1e12 { (time * 1000.0).round() as i64 } else { time.round() as i64 })
}

/// Sort by open time, drop duplicate open times (keep last), normalise the time
/// to milliseconds, and drop every bar whose close time is after `asof_ms`.
/// This is the ONLY window into the raw candles: every later read is a pure
/// function of the returned closed bars.
pub fn prepare_series(raw: &[Kline], tf_ms: i64, asof_ms: Option<i64>) -> Vec<Kline> {
    let mut kept: Vec<Kline> = Vec::with_capacity(raw.len());
    for k in raw {
        let Some(ms) = kline_open_ms(k.time) else { continue };
        if !(k.open.is_finite() && k.high.is_finite() && k.low.is_finite() && k.close.is_finite()) {
            continue;
        }
        if !k.volume.is_finite() || k.volume < 0.0 {
            continue;
        }
        let mut copy = *k;
        copy.time = ms as f64;
        kept.push(copy);
    }
    kept.sort_by(|a, b| a.time.total_cmp(&b.time));
    let mut out: Vec<Kline> = Vec::with_capacity(kept.len());
    for k in kept {
        match out.last_mut() {
            Some(last) if last.time == k.time => *last = k,
            _ => out.push(k),
        }
    }
    if let Some(asof) = asof_ms {
        out.retain(|k| (k.time as i64) + tf_ms <= asof);
    }
    out
}

/// Aggregate finer closed bars into a coarser timeframe (`open_ms` buckets).
/// A bucket is kept only when it holds every `child_tf_ms` slot (so a partial
/// bucket is never emitted). `taker_buy_volume` is summed only when every child
/// carried it, otherwise it stays `None`.
pub fn aggregate_klines(bars: &[Kline], child_tf_ms: i64, target_tf_ms: i64) -> Vec<Kline> {
    if bars.is_empty() || target_tf_ms <= 0 || child_tf_ms <= 0 {
        return Vec::new();
    }
    let expected = ((target_tf_ms as f64) / (child_tf_ms as f64)).round() as usize;
    let expected = expected.max(1);
    let mut out: Vec<Kline> = Vec::new();
    let mut start = 0usize;
    let bucket_of = |t: i64| t.div_euclid(target_tf_ms) * target_tf_ms;
    while start < bars.len() {
        let bucket = bucket_of(bars[start].time as i64);
        let mut end = start;
        while end < bars.len() && bucket_of(bars[end].time as i64) == bucket {
            end += 1;
        }
        let group = &bars[start..end];
        if group.len() >= expected {
            let high = group.iter().map(|k| k.high).fold(f64::NEG_INFINITY, f64::max);
            let low = group.iter().map(|k| k.low).fold(f64::INFINITY, f64::min);
            let volume: f64 = group.iter().map(|k| k.volume).sum();
            let taker_buy = group
                .iter()
                .map(|k| k.taker_buy_volume)
                .try_fold(0.0, |acc, v| v.map(|x| acc + x));
            out.push(Kline {
                time: bucket as f64,
                open: group[0].open,
                high,
                low,
                close: group[group.len() - 1].close,
                volume,
                taker_buy_volume: taker_buy,
            });
        }
        start = end;
    }
    out
}

// ─── indicators (strictly causal, closed bars only) ─────────────────────────

fn true_ranges(bars: &[Kline]) -> Vec<f64> {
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

/// ATR14 at `index` (inclusive): the simple mean of true range over the last
/// 14 closed bars, exactly `causal_atr` in `quant/amt_backtest.py`.
fn atr_at(tr: &[f64], index: usize) -> Option<f64> {
    if index + 1 < ATR_PERIOD {
        return None;
    }
    let start = index + 1 - ATR_PERIOD;
    let sum: f64 = tr[start..=index].iter().sum();
    Some(sum / ATR_PERIOD as f64)
}

/// Mean of the `window` bars ending just before `index` (excludes bar `index`).
fn prior_mean_volume(bars: &[Kline], index: usize, window: usize) -> Option<f64> {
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

/// Volume delta of one bar: `2 * taker_buy - volume`. `None` when the bar has
/// no real `taker_buy_volume` — the detector never invents one.
pub fn bar_delta(bar: &Kline) -> Option<f64> {
    let buy = bar.taker_buy_volume?;
    if !buy.is_finite() {
        return None;
    }
    Some(2.0 * buy - bar.volume)
}

/// The 70 % value area `(val, poc, vah)` over `bars`, 48 bins, through the
/// shared `market::build_volume_profile`.
pub fn value_area(bars: &[Kline]) -> Option<(f64, f64, f64)> {
    if bars.len() < 5 {
        return None;
    }
    debug_assert!(
        (VA_VOLUME_PCT - 0.70).abs() < 1e-12,
        "market::build_volume_profile expands the value area to 70% of total volume"
    );
    let profile = build_volume_profile(bars, VolumeProfileOptions { bins: Some(VA_BINS) })?;
    // The shared profile rounds its prices for display. A sweep is decided by a
    // strict comparison, so put the levels back on the exact half-bin grid.
    let min = bars.iter().map(|k| k.low).fold(f64::INFINITY, f64::min);
    let max = bars.iter().map(|k| k.high).fold(f64::NEG_INFINITY, f64::max);
    let half_bin = (max - min) / VA_BINS as f64 / 2.0;
    let exact = |price: f64| min + ((price - min) / half_bin).round() * half_bin;
    Some((exact(profile.value_area_low), exact(profile.poc), exact(profile.value_area_high)))
}

/// Value-area overlap percentage: `intersection / union * 100`
/// (`va_overlap_pct` in `quant/amt_backtest.py`).
pub fn va_overlap_pct(prev_val: f64, prev_vah: f64, cur_val: f64, cur_vah: f64) -> f64 {
    if ![prev_val, prev_vah, cur_val, cur_vah].iter().all(|v| v.is_finite()) {
        return 0.0;
    }
    let inter = (prev_vah.min(cur_vah) - prev_val.max(cur_val)).max(0.0);
    let union = prev_vah.max(cur_vah) - prev_val.min(cur_val);
    if union <= 0.0 {
        0.0
    } else {
        100.0 * inter / union
    }
}

/// Volume tier of the read bar against the mean volume of the prior 48 setup
/// bars (`_volume_tier` in `quant/amt_backtest.py`).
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

/// Where a price sits against the value area: `discount` below POC,
/// `premium` above POC, `equilibrium` exactly at it.
pub fn zone_of(price: f64, poc: f64) -> &'static str {
    if price < poc {
        "discount"
    } else if price > poc {
        "premium"
    } else {
        "equilibrium"
    }
}

/// The session tag for a UTC epoch-ms timestamp. Windows, in precedence order:
/// `asian` 00:00-07:00, `london` 07:00-13:00, `new_york` 13:00-22:00, then
/// `asian` again for 22:00-24:00. The windows are read in that order and the
/// first match wins, so the 07:00 and 13:00 boundaries belong to the later
/// session (london, then new_york).
pub fn session_of_ms(ms: i64) -> &'static str {
    let day_ms = ms.div_euclid(86_400_000) * 86_400_000;
    let hour = ((ms - day_ms) / HOUR_MS) as u32;
    if hour < 7 {
        "asian"
    } else if hour < 13 {
        "london"
    } else if hour < 22 {
        "new_york"
    } else {
        "asian"
    }
}

/// Market-cap tier from the static large-cap table; anything else is
/// `"unknown"` (never guessed from price or name).
pub fn market_cap_tier(symbol: &str) -> &'static str {
    let upper = symbol.trim().to_uppercase();
    let mut base = upper.as_str();
    for suffix in QUOTE_SUFFIXES {
        if let Some(stripped) = base.strip_suffix(suffix) {
            if !stripped.is_empty() {
                base = stripped;
                break;
            }
        }
    }
    if base.eq_ignore_ascii_case("BTC") || base.eq_ignore_ascii_case("ETH") {
        return "large_cap";
    }
    if LARGE_CAP_BASES.iter().any(|b| b.eq_ignore_ascii_case(base)) {
        "large_cap"
    } else {
        "unknown"
    }
}

/// The largest bin volume of a profile (the HVN / LVN thresholds are ratios of
/// it, exactly as `build_volume_profile` computes them).
fn max_bin_volume(profile: &VolumeProfileRead) -> f64 {
    profile.bins.iter().map(|b| b.volume).fold(0.0, f64::max)
}

/// The profile's bin grid laid out densely (empty bins restored with volume 0),
/// as `(price_low, price_high, volume)` sorted by price. `bins` is the bin
/// count the profile was built with and `[min, max]` the price span it was
/// built over (both always `VA_BINS` and the window's low/high in `detect`).
fn dense_bins(profile: &VolumeProfileRead, bins: usize, min: f64, max: f64) -> Vec<(f64, f64, f64)> {
    let count = bins.max(1);
    if !min.is_finite() || !max.is_finite() || !(max > min) {
        return Vec::new();
    }
    let height = (max - min) / count as f64;
    let mut vols = vec![0.0; count];
    for bin in &profile.bins {
        // `price_low` is `sig6(min + i * height)`, so the rounded index is i;
        // the clamp keeps any rounding slip inside the grid.
        let raw = ((bin.price_low - min) / height).round();
        let idx = raw.max(0.0).min((count - 1) as f64) as usize;
        vols[idx] += bin.volume;
    }
    (0..count)
        .map(|i| (min + i as f64 * height, min + (i + 1) as f64 * height, vols[i]))
        .collect()
}

/// Contiguous runs of grid bins whose volume matches `predicate`, as
/// `(price_low, price_high)` spans sorted by price.
fn bin_runs(grid: &[(f64, f64, f64)], predicate: impl Fn(f64) -> bool) -> Vec<(f64, f64)> {
    let mut runs: Vec<(f64, f64)> = Vec::new();
    let mut current: Option<(f64, f64)> = None;
    for (lo, hi, vol) in grid {
        if predicate(*vol) {
            current = match current {
                Some((run_lo, run_hi)) => Some((run_lo.min(*lo), run_hi.max(*hi))),
                None => Some((*lo, *hi)),
            };
        } else if let Some(run) = current.take() {
            runs.push(run);
        }
    }
    if let Some(run) = current {
        runs.push(run);
    }
    runs
}

/// The next HVN above `price`: the midpoint of the first contiguous run of bins
/// holding at least 66 % of the peak bin volume whose upper edge reaches or
/// exceeds `price` (the `hvn` rule of `build_volume_profile`). `None` when no
/// such node exists.
fn next_hvn_above(profile: &VolumeProfileRead, price: f64, bins: usize, min: f64, max: f64) -> Option<f64> {
    let grid = dense_bins(profile, bins, min, max);
    let threshold = max_bin_volume(profile) * 0.66;
    let mut runs: Vec<(f64, f64)> = bin_runs(&grid, |v| v >= threshold)
        .into_iter()
        .filter(|(lo, hi)| (lo + hi) / 2.0 > price)
        .collect();
    runs.sort_by(|a, b| a.0.total_cmp(&b.0));
    runs.first().map(|(lo, hi)| (lo + hi) / 2.0)
}

/// The next LVN zone `[lo, hi]` above `price`: the first interior contiguous
/// run of bins holding at most 15 % of the peak bin volume whose lower edge is
/// at or above `price` (the `lvn` rule of `build_volume_profile`: the run
/// never touches the profile's lowest or highest bin).
fn next_lvn_above(profile: &VolumeProfileRead, price: f64, bins: usize, min: f64, max: f64) -> Option<[f64; 2]> {
    let grid = dense_bins(profile, bins, min, max);
    let threshold = max_bin_volume(profile) * 0.15;
    let min_edge = grid.first().map(|b| b.0).unwrap_or(f64::INFINITY);
    let max_edge = grid.last().map(|b| b.1).unwrap_or(f64::NEG_INFINITY);
    let mut runs: Vec<(f64, f64)> = bin_runs(&grid, |v| v <= threshold)
        .into_iter()
        .filter(|(lo, hi)| *lo > min_edge && *hi < max_edge && *lo >= price && hi > lo)
        .collect();
    runs.sort_by(|a, b| a.0.total_cmp(&b.0));
    runs.first().map(|(lo, hi)| [*lo, *hi])
}

// ─── effort vs result, zone, event ─────────────────────────────────────────

/// Body as a fraction of the bar's range (0 when the bar is flat).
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

/// Absorption: high / extreme_high volume, a strong delta (`|delta| >= 20 %` of
/// volume) that OPPOSES the trade direction, and a small body
/// (`<= 50 %` of range). `direction` is `1` for a long candidate, `-1` for a
/// short candidate, `0` when there is no location (either delta sign counts).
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

/// Continuation: high / extreme_high volume, a solid body and a delta agreeing
/// with the bar's own close direction.
pub fn is_continuation(bar: &Kline, tier: &str, delta: Option<f64>) -> bool {
    if !matches!(tier, "high" | "extreme_high") {
        return false;
    }
    let Some(d) = delta else { return false };
    let solid = body_fraction(bar) >= ABSORPTION_BODY_MAX_FRACTION;
    solid && ((bar.close > bar.open && d > 0.0) || (bar.close < bar.open && d < 0.0))
}

/// The effort-vs-result read on one bar: `exhaustion` | `absorption` |
/// `continuation` | `neutral`, in that precedence order.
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

/// The step-2 confirmation on one bar: volume above the mean of the prior 20
/// bars, a solid body (`>= 60 %` of range) and a delta sign plus close
/// direction matching the direction (`1` long, `-1` short).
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

/// Delta sign word for a bar's delta.
pub fn delta_sign_of(delta: Option<f64>) -> &'static str {
    match delta {
        Some(d) if d > 0.0 => "positive",
        Some(d) if d < 0.0 => "negative",
        _ => "neutral",
    }
}

/// A value area `(val, poc, vah)`.
pub type ValueArea = (f64, f64, f64);

/// Stop guard beyond the sweep, in ATR (`0.2 * ATR14` in the backtest).
pub const STOP_GUARD_ATR: f64 = 0.2;

/// The measured entry model in one direction (`1` long, `-1` short), exactly as
/// `amt_full_2step_signals` reads it, or `None`.
///
/// Model 1 (sweep & reclaim) reads the anomaly bar against the value area it
/// traded into (`before`). Model 2 (POC retest, anti-chase) needs the anomaly bar
/// extended more than 1.5 ATR beyond the far edge and the CONFIRMING bar to sweep
/// the POC of the value area that includes the anomaly bar (`after`).
fn entry_model(
    anomaly: &Kline,
    confirm: Option<&Kline>,
    before: ValueArea,
    after: ValueArea,
    atr: f64,
    direction: i8,
) -> Option<&'static str> {
    let (b_val, b_poc, b_vah) = before;
    let (val, poc, vah) = after;
    let close = anomaly.close;
    if direction > 0 {
        if close < b_poc && anomaly.low < b_val && b_val < close {
            return Some("val_sweep_reclaimed");
        }
        let extended = close - val > POC_RETEST_ATR * atr && close >= b_poc;
        return confirm.filter(|c| extended && c.low <= poc && poc < c.close).map(|_| "poc_retest");
    }
    if close > b_poc && anomaly.high > b_vah && b_vah > close {
        return Some("vah_sweep_rejected");
    }
    let extended = vah - close > POC_RETEST_ATR * atr && close <= b_poc;
    confirm.filter(|c| extended && c.high >= poc && poc > c.close).map(|_| "poc_retest")
}

/// The backtest's bracket check: the target (far edge of the value area) and the
/// structural stop must both be on the right side of the entry price.
fn bracket_ok(anomaly: &Kline, confirm: &Kline, model: &str, after: ValueArea, atr: f64, direction: i8) -> bool {
    let (val, poc, vah) = after;
    let guard = STOP_GUARD_ATR * atr;
    let retest = model == "poc_retest";
    if direction > 0 {
        let stop = if retest { poc.min(confirm.low) } else { val.min(anomaly.low) } - guard;
        vah > confirm.close && stop < confirm.close
    } else {
        let stop = if retest { poc.max(confirm.high) } else { vah.max(anomaly.high) } + guard;
        val < confirm.close && stop > confirm.close
    }
}

// ─── higher-timeframe context & BTC regime ─────────────────────────────────

/// `prior_trend` from the closed 4h bars: `uptrend_4h` / `downtrend_4h` when
/// the last close moved at least 1 % over 6 bars, else `range_4h`.
fn prior_trend_read(bars_4h: &[Kline]) -> &'static str {
    if bars_4h.len() <= HTF_TREND_LOOKBACK {
        return "range_4h";
    }
    let last = bars_4h[bars_4h.len() - 1].close;
    let base = bars_4h[bars_4h.len() - 1 - HTF_TREND_LOOKBACK].close;
    if base <= 0.0 {
        return "range_4h";
    }
    let change_pct = (last - base) / base * 100.0;
    if change_pct >= HTF_TREND_THRESHOLD_PCT {
        "uptrend_4h"
    } else if change_pct <= -HTF_TREND_THRESHOLD_PCT {
        "downtrend_4h"
    } else {
        "range_4h"
    }
}

/// `htf_structure` from the closed 4h bars: the swing high/low are the extremes
/// of the last `HTF_STRUCTURE_LOOKBACK` bars before the last one. A close
/// beyond a swing is a break; otherwise the trend and the side of the midpoint
/// decide, and anything else is `range`.
fn htf_structure_read(bars_4h: &[Kline]) -> &'static str {
    if bars_4h.len() < 3 {
        return "range";
    }
    let last = bars_4h[bars_4h.len() - 1];
    let window = &bars_4h[bars_4h.len().saturating_sub(1 + HTF_STRUCTURE_LOOKBACK)..bars_4h.len() - 1];
    let swing_high = window.iter().map(|k| k.high).fold(f64::NEG_INFINITY, f64::max);
    let swing_low = window.iter().map(|k| k.low).fold(f64::INFINITY, f64::min);
    let mid = (swing_high + swing_low) / 2.0;
    if last.close > swing_high {
        return "bullish_above_swing_low";
    }
    if last.close < swing_low {
        return "bearish_below_swing_high";
    }
    match prior_trend_read(bars_4h) {
        "uptrend_4h" if last.close > mid => "bullish_above_swing_low",
        "downtrend_4h" if last.close < mid => "bearish_below_swing_high",
        _ => "range",
    }
}

/// True when BTC's last closed 1h bar is above its 1h EMA50 (the backtest's BTC
/// filter). `None` when the history is too short or the bars are longer than 1h.
pub fn btc_above_1h_ema(btc_bars: &[Kline], tf_ms: i64) -> Option<bool> {
    if tf_ms > HOUR_MS {
        return None;
    }
    let hourly = if tf_ms < HOUR_MS { aggregate_klines(btc_bars, tf_ms, HOUR_MS) } else { btc_bars.to_vec() };
    let ema = last_ema(&hourly.iter().map(|k| k.close).collect::<Vec<f64>>(), BTC_EMA_PERIOD)?;
    hourly.last().map(|k| k.close > ema)
}

/// `btc_state` from the closed BTC bars on the setup TF. It is
/// `aggressive_selloff` when its 48-bar return is -3 % or worse, and
/// `below_1h_ema50` when it is only not above its 1h EMA50 (the backtest's BTC
/// filter). Both block alt longs, never shorts; `impulse_up_no_first_pullback` on a +5 % run with no ATR pullback
/// from the window high; `healthy_pullback_complete` on a +5 % run that has
/// already pulled back at least one ATR; everything else is `range`.
pub fn btc_state_read(btc_bars: &[Kline], above_1h_ema: Option<bool>) -> &'static str {
    if window_return_pct(btc_bars, BTC_RETURN_WINDOW).is_some_and(|ret| ret <= BTC_SELLOFF_RETURN_PCT) {
        return "aggressive_selloff";
    }
    if above_1h_ema == Some(false) {
        return "below_1h_ema50";
    }
    if btc_bars.len() <= BTC_RETURN_WINDOW {
        return "range";
    }
    let last_idx = btc_bars.len() - 1;
    let last = btc_bars[last_idx].close;
    let base = btc_bars[last_idx - BTC_RETURN_WINDOW].close;
    if base <= 0.0 {
        return "range";
    }
    let ret_pct = (last - base) / base * 100.0;
    if ret_pct >= BTC_IMPULSE_RETURN_PCT {
        let start = last_idx + 1 - BTC_RETURN_WINDOW.min(last_idx + 1);
        let window_high = btc_bars[start..=last_idx].iter().map(|k| k.high).fold(f64::NEG_INFINITY, f64::max);
        let tr = true_ranges(btc_bars);
        let atr = atr_at(&tr, last_idx).unwrap_or(0.0);
        return if window_high - last >= atr {
            "healthy_pullback_complete"
        } else {
            "impulse_up_no_first_pullback"
        };
    }
    "range"
}

/// Percentage return of a series over the last `window` bars (`None` when the
/// series is too short or the base price is not positive).
fn window_return_pct(bars: &[Kline], window: usize) -> Option<f64> {
    if bars.len() <= window {
        return None;
    }
    let last = bars[bars.len() - 1].close;
    let base = bars[bars.len() - 1 - window].close;
    if base <= 0.0 {
        return None;
    }
    Some((last - base) / base * 100.0)
}

/// `coin_vs_btc_rs`: the symbol's 48-bar return minus BTC's, in percentage
/// points; `>= +1` outperforming, `<= -1` lagging, else neutral (or neutral
/// with no BTC series).
pub fn coin_vs_btc_read(coin: &[Kline], btc: &[Kline]) -> &'static str {
    let (Some(coin_ret), Some(btc_ret)) = (window_return_pct(coin, BTC_RETURN_WINDOW), window_return_pct(btc, BTC_RETURN_WINDOW)) else {
        return "neutral";
    };
    let diff = coin_ret - btc_ret;
    if diff >= RS_THRESHOLD_PCT {
        "outperforming"
    } else if diff <= -RS_THRESHOLD_PCT {
        "lagging"
    } else {
        "neutral"
    }
}

/// The prior completed Monday-Sunday (UTC) week's classic pivot `(H + L + C) / 3`. Falls back to
/// the last `<= 168` setup bars when no bar sits in the previous week.
fn weekly_pivot(bars_4h: &[Kline], bars_setup: &[Kline]) -> f64 {
    let last_ms = bars_setup
        .last()
        .map(|k| k.time as i64)
        .or_else(|| bars_4h.last().map(|k| k.time as i64));
    let Some(last_ms) = last_ms else { return 0.0 };
    let week_start = (last_ms - FIRST_MONDAY_MS).div_euclid(WEEK_MS) * WEEK_MS + FIRST_MONDAY_MS;
    let prev_start = week_start - WEEK_MS;
    let in_prev_week = |bars: &[Kline]| -> Option<(f64, f64, f64)> {
        let rows: Vec<&Kline> = bars
            .iter()
            .filter(|k| {
                let ms = k.time as i64;
                ms >= prev_start && ms < week_start
            })
            .collect();
        if rows.is_empty() {
            return None;
        }
        let high = rows.iter().map(|k| k.high).fold(f64::NEG_INFINITY, f64::max);
        let low = rows.iter().map(|k| k.low).fold(f64::INFINITY, f64::min);
        let close = rows[rows.len() - 1].close;
        Some((high, low, close))
    };
    let (high, low, close) = match in_prev_week(bars_4h).or_else(|| in_prev_week(bars_setup)) {
        Some(read) => read,
        None => {
            let start = bars_setup.len().saturating_sub(168);
            let rows = &bars_setup[start..];
            if rows.is_empty() {
                return 0.0;
            }
            (
                rows.iter().map(|k| k.high).fold(f64::NEG_INFINITY, f64::max),
                rows.iter().map(|k| k.low).fold(f64::INFINITY, f64::min),
                rows[rows.len() - 1].close,
            )
        }
    };
    (high + low + close) / 3.0
}

fn last_ema(closes: &[f64], period: usize) -> Option<f64> {
    crate::indicators::ema_series(closes, period).into_iter().flatten().last()
}

/// True when BTC's state blocks an alt long: a selloff on its 48-bar return, or
/// not above its 1h EMA50 (the backtest's BTC filter).
pub fn btc_blocks_longs(state: &str) -> bool {
    matches!(state, "aggressive_selloff" | "below_1h_ema50")
}

// ─── the snapshot ───────────────────────────────────────────────────────────

/// A series whose newest closed bar ended more than this many bars ago is old
/// data (a delisted coin, a saved file), not a live read.
const STALE_AFTER_BARS: i64 = 2;

fn is_stale(bars: &[Kline], tf_ms: i64, now_ms: i64) -> bool {
    bars.last().is_some_and(|k| now_ms - (k.time as i64 + tf_ms) > STALE_AFTER_BARS * tf_ms)
}

/// The newest closed setup bar. The anomaly bar may be the one before it and
/// needs 48 prior bars, so 50 closed setup bars are the minimum.
fn setup_index(bars: &[Kline]) -> Option<usize> {
    let last = bars.len().checked_sub(1)?;
    if last < VA_LOOKBACK + 1 {
        None
    } else {
        Some(last)
    }
}

/// Build the deterministic AMT auction snapshot from closed candle series.
///
/// Returns `Err` only when there is no closed setup bar or too little history
/// for the 48-bar value area; every feed that is absent is reported in
/// `missing_feeds` and set to `null` (or a neutral word) instead of invented.
pub fn detect(input: &AmtInput) -> Result<AmtSnapshot, String> {
    let setup_tf_ms = timeframe_ms(&input.tf_setup).ok_or_else(|| format!("unsupported setup timeframe \"{}\"", input.tf_setup))?;
    let trigger_tf_ms = timeframe_ms(&input.tf_trigger).ok_or_else(|| format!("unsupported trigger timeframe \"{}\"", input.tf_trigger))?;
    if trigger_tf_ms > setup_tf_ms {
        return Err(format!("the trigger timeframe ({}) must not be longer than the setup timeframe ({})", input.tf_trigger, input.tf_setup));
    }
    let four_h_tf_ms = timeframe_ms(DEFAULT_TF_HIGHER).unwrap_or(FOUR_HOUR_MS);

    let setup = prepare_series(&input.setup, setup_tf_ms, input.asof_ms);
    let setup_close = setup.last().map_or(0, |k| k.time as i64 + setup_tf_ms);
    let now_ms = input.asof_ms.unwrap_or(setup_close);
    if is_stale(&setup, setup_tf_ms, now_ms) {
        return Err(format!("stale candles: the newest closed {} bar ended {} minutes before the as-of time", input.tf_setup, (now_ms - setup_close) / 60_000));
    }
    // An old series is left out, so it is named as missing instead of read as live.
    let fresh = |raw: &[Kline], tf_ms: i64| {
        let bars = prepare_series(raw, tf_ms, input.asof_ms);
        if is_stale(&bars, tf_ms, now_ms) { Vec::new() } else { bars }
    };
    let trigger = fresh(&input.trigger, trigger_tf_ms);
    let mut four_h_missing = false;
    let four_h = {
        let given = fresh(&input.four_hour, four_h_tf_ms);
        four_h_missing |= given.is_empty() && !input.four_hour.is_empty();
        if given.len() >= 2 {
            given
        } else {
            aggregate_klines(&setup, setup_tf_ms, four_h_tf_ms)
        }
    };
    let btc_setup = fresh(&input.btc_setup, setup_tf_ms);
    let btc_trigger = fresh(&input.btc_trigger, trigger_tf_ms);
    let btc_four_h = fresh(&input.btc_four_hour, four_h_tf_ms);
    // The BTC filter needs bars of 1h or shorter: the setup series, else the trigger series.
    let btc_filter = btc_above_1h_ema(&btc_setup, setup_tf_ms).or_else(|| btc_above_1h_ema(&btc_trigger, trigger_tf_ms));

    // BTC reads prefer the setup-TF series, then the trigger series, then 4h.
    let btc_ref: Vec<Kline> = if !btc_setup.is_empty() {
        btc_setup
    } else if !btc_trigger.is_empty() {
        btc_trigger
    } else {
        btc_four_h
    };

    let last = setup_index(&setup).ok_or_else(|| format!("insufficient setup bars: need more than {VA_LOOKBACK} closed bars, got {}", setup.len()))?;
    let close_ms = |k: &Kline, tf_ms: i64| k.time as i64 + tf_ms;

    // The confirming bar is the newest closed trigger bar; the anomaly bar is the
    // newest setup bar that had already CLOSED when the confirming bar OPENED, so
    // step 2 is always a strictly later bar. A trigger series that lags the setup
    // series confirms nothing.
    let trigger_bar = trigger
        .last()
        .copied()
        .filter(|tb| close_ms(tb, trigger_tf_ms) >= close_ms(&setup[last], setup_tf_ms));
    let a = match trigger_bar {
        Some(tb) if close_ms(&setup[last], setup_tf_ms) > tb.time as i64 => last - 1,
        _ => last,
    };
    let bar = setup[a];
    let price = trigger_bar.map_or(setup[last].close, |tb| tb.close);

    // `before` is the value area the anomaly bar traded into (its prior 48 bars);
    // `after` includes it, and is the one the levels and the bracket use.
    let before = value_area(&setup[a - VA_LOOKBACK..a]).ok_or("value area: no profile over the prior 48 setup bars")?;
    let current_window = &setup[a + 1 - VA_LOOKBACK..=a];
    let after = value_area(current_window).ok_or("value area: no profile over the last 48 setup bars")?;
    let (val, poc, vah) = after;
    let overlap = va_overlap_pct(before.0, before.2, val, vah);
    let profile = build_volume_profile(current_window, VolumeProfileOptions { bins: Some(VA_BINS) })
        .ok_or("volume profile: not built over the last 48 setup bars")?;

    // ATR14 at the newest closed setup bar and the anomaly bar's own reads.
    let tr = true_ranges(&setup);
    let atr = atr_at(&tr, last).ok_or("atr14: insufficient setup bars")?;
    let delta = bar_delta(&bar);
    let tier = volume_tier(bar.volume, prior_mean_volume(&setup, a, VA_LOOKBACK));
    let zone = zone_of(price, poc);
    let trigger_delta = trigger_bar.and_then(|tb| bar_delta(&tb));

    // Missing real taker volume is named, never fabricated: the setup bar's
    // delta drives `delta_sign` / effort, the trigger bar's drives step 2.
    let mut missing_feeds: Vec<String> = MISSING_FEEDS_ALWAYS.iter().map(|s| s.to_string()).collect();
    if delta.is_none() || (trigger_bar.is_some() && trigger_delta.is_none()) {
        missing_feeds.push("taker_buy_volume".to_string());
    }

    if four_h_missing {
        missing_feeds.push("four_hour_klines".to_string());
    }

    // Read both directions and keep the one that completes the measured rule, else
    // the one whose entry model is present, else the side the anomaly bar sits on.
    let trigger_prior = trigger.len().checked_sub(1).and_then(|i| prior_mean_volume(&trigger, i, STEP2_VOLUME_MEAN_BARS));
    let read = |direction: i8| {
        let model = entry_model(&bar, trigger_bar.as_ref(), before, after, atr, direction);
        let step1 = is_exhaustion(&bar, tier, atr) || is_absorption(&bar, tier, delta, direction);
        let step2 = trigger_bar.is_some_and(|tb| confirms_direction(&tb, trigger_prior, trigger_delta, direction));
        let bracket = matches!((model, trigger_bar), (Some(m), Some(tb)) if bracket_ok(&bar, &tb, m, after, atr, direction));
        (direction, model, step1, step2, step1 && step2 && bracket && overlap >= VA_OVERLAP_MIN_PCT)
    };
    let side: i8 = match zone_of(bar.close, before.1) {
        "discount" => 1,
        "premium" => -1,
        _ => 0,
    };
    let reads = [read(1), read(-1)];
    let (direction, model, step1, step2, complete) = reads
        .iter()
        .find(|r| r.4)
        .or_else(|| reads.iter().find(|r| r.1.is_some()))
        .copied()
        .unwrap_or_else(|| if side == 0 { (0, None, false, false, false) } else { read(side) });
    let effort = effort_result(&bar, tier, delta, direction, atr);

    // Higher-timeframe context.
    let prior_trend = prior_trend_read(&four_h);
    let htf_structure = htf_structure_read(&four_h);
    let structure_window = &four_h[four_h.len().saturating_sub(1 + HTF_STRUCTURE_LOOKBACK)..];
    let swing_high = structure_window.iter().map(|k| k.high).fold(f64::NEG_INFINITY, f64::max);
    let swing_high = if swing_high.is_finite() { swing_high } else { bar.high };
    let pivot = weekly_pivot(&four_h, &setup);

    // BTC regime.
    let btc_state = if btc_ref.is_empty() {
        missing_feeds.push("btc_klines".to_string());
        "range".to_string()
    } else {
        btc_state_read(&btc_ref, btc_filter).to_string()
    };
    let coin_vs_btc_rs = if btc_ref.is_empty() {
        "neutral".to_string()
    } else {
        coin_vs_btc_read(&setup, &btc_ref).to_string()
    };

    if trigger_bar.is_none() {
        missing_feeds.push("trigger_klines".to_string());
    }

    // Longs on alts need a BTC read: with none, a long stays WATCH, never assumed.
    if btc_filter.is_none() {
        missing_feeds.push("btc_1h_ema50".to_string());
    }

    // Distance from VAL in ATR (the anti-chase read).
    let distance_from_val_atr = if atr > 0.0 { (price - val) / atr } else { 0.0 };

    // Nodes above price, read off the 48-bin profile (span = the window's low..high).
    let profile_low = current_window.iter().map(|k| k.low).fold(f64::INFINITY, f64::min);
    let profile_high = current_window.iter().map(|k| k.high).fold(f64::NEG_INFINITY, f64::max);
    let next_hvn_level = next_hvn_above(&profile, price, VA_BINS, profile_low, profile_high);
    let next_lvn_zone = next_lvn_above(&profile, price, VA_BINS, profile_low, profile_high);

    let event = model.unwrap_or(if price > vah { "breakout_lvn" } else { "none" });
    let bias = match direction {
        1 => "long",
        -1 => "short",
        _ => "neutral",
    };
    let move_classification = match (prior_trend, zone) {
        ("downtrend_4h", "premium") | ("uptrend_4h", "discount") if complete => "reversal_confirmed",
        _ if overlap >= VA_OVERLAP_MIN_PCT && event == "none" => "chop",
        _ => "pullback",
    };

    let is_btc = {
        let upper = input.symbol.trim().to_ascii_uppercase();
        upper == "BTCUSDT" || upper == "BTCUSD" || upper == "BTC"
    };
    let btc_blocks_long = !is_btc && (btc_blocks_longs(&btc_state) || btc_filter.is_none());

    // Action.
    let action = if input.streak.consecutive_wins >= STREAK_PAUSE_THRESHOLD
        || input.streak.consecutive_losses >= STREAK_PAUSE_THRESHOLD
    {
        "PAUSE_TRADING"
    } else if complete {
        match direction {
            1 if btc_blocks_long => "WATCH",
            1 => "LONG_SETUP",
            _ => "SHORT_SETUP",
        }
    } else if step1 {
        "WATCH"
    } else {
        "WAIT"
    };

    let newest_close = trigger_bar.map_or(0, |tb| close_ms(&tb, trigger_tf_ms)).max(close_ms(&setup[last], setup_tf_ms));
    let asof_ms = input.asof_ms.unwrap_or(newest_close);

    Ok(AmtSnapshot {
        asset: input.symbol.trim().to_ascii_uppercase(),
        market_cap_tier: market_cap_tier(&input.symbol).to_string(),
        session: session_of_ms(setup[last].time as i64).to_string(),
        timeframe_pair: format!("{}_setup_{}_trigger", input.tf_setup, input.tf_trigger),
        htf_structure: htf_structure.to_string(),
        prior_trend: prior_trend.to_string(),
        va_overlap_pct: overlap,
        price,
        levels: AmtLevels { vah, poc, val, swing_high, weekly_pivot: pivot },
        zone: zone.to_string(),
        next_lvn_zone,
        next_hvn_level,
        event: event.to_string(),
        vsa_tier: tier.to_string(),
        delta_sign: delta_sign_of(delta).to_string(),
        effort_result: effort.to_string(),
        move_classification: move_classification.to_string(),
        entry_gate_step1_anomaly: step1,
        entry_gate_step2_confirm: step2,
        distance_from_val_atr,
        btc_state: btc_state.clone(),
        coin_vs_btc_rs,
        btc_dominance_pct: None,
        btc_dominance_trend: None,
        total_mcap_trend: None,
        liquidation_imbalance: None,
        streak_state: input.streak,
        action: action.to_string(),
        bias: bias.to_string(),
        missing_feeds,
        asof_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const TF_30M: i64 = 1_800_000;
    const TF_15M: i64 = 900_000;
    const BASE_MS: i64 = 1_700_000_000_000;

    fn bar(open_ms: i64, open: f64, high: f64, low: f64, close: f64, volume: f64, taker_buy: Option<f64>) -> Kline {
        Kline { time: open_ms as f64, open, high, low, close, volume, taker_buy_volume: taker_buy }
    }

    /// 49 bars balanced around 100 (value area ~99.83..100.19, POC ~99.99).
    fn balanced_base() -> Vec<Kline> {
        let shape = [(100.5, 99.5, 100.0), (100.2, 99.8, 100.0), (100.02, 99.98, 60.0)];
        (0..49)
            .map(|i| {
                let (high, low, volume) = shape[i % 3];
                bar(BASE_MS + i as i64 * TF_30M, 100.0, high, low, 100.0, volume, Some(volume / 2.0))
            })
            .collect()
    }

    /// The base, then a quiet narrow bar that sweeps VAL and closes back above it.
    fn exhaustion_setup() -> Vec<Kline> {
        let mut out = balanced_base();
        out.push(bar(BASE_MS + 49 * TF_30M, 99.8, 99.97, 99.70, 99.95, 10.0, Some(9.0)));
        out
    }

    /// 25 trigger bars of volume 100, then a strong bar opening at `last_open_ms`.
    fn trigger_with(last_open_ms: i64, last: Kline) -> Vec<Kline> {
        let start = last_open_ms - 25 * TF_15M;
        let mut out: Vec<Kline> = (0..25)
            .map(|i| bar(start + i as i64 * TF_15M, 100.0, 100.1, 99.9, 100.0, 100.0, Some(50.0)))
            .collect();
        out.push(last);
        out
    }

    fn bullish_trigger(last_open_ms: i64) -> Vec<Kline> {
        trigger_with(last_open_ms, bar(last_open_ms, 99.93, 99.985, 99.925, 99.98, 500.0, Some(400.0)))
    }

    fn bearish_trigger(last_open_ms: i64) -> Vec<Kline> {
        trigger_with(last_open_ms, bar(last_open_ms, 100.07, 100.075, 100.015, 100.02, 500.0, Some(100.0)))
    }

    /// The first trigger bar that opens after the anomaly bar has closed.
    fn trigger_open() -> i64 {
        BASE_MS + 50 * TF_30M
    }

    /// The base, then a quiet narrow bar that sweeps VAH and closes back below it.
    fn premium_setup() -> Vec<Kline> {
        let mut out = balanced_base();
        out.push(bar(BASE_MS + 49 * TF_30M, 100.2, 100.30, 100.03, 100.05, 10.0, Some(2.0)));
        out
    }

    fn four_hour_uptrend() -> Vec<Kline> {
        (0..20)
            .map(|i| {
                // Ends 1h before the setup series does, as live 4h bars would.
                let t = BASE_MS + (i as i64 - 14) * FOUR_HOUR_MS;
                let base = 80.0 + i as f64;
                bar(t, base, base + 1.0, base - 1.0, base + 0.8, 100.0, Some(50.0))
            })
            .collect()
    }

    fn btc_series(rising: bool) -> Vec<Kline> {
        (0..140)
            .map(|i| {
                let t = BASE_MS + (i as i64 - 90) * TF_30M;
                let price = if rising { 100.0 + i as f64 * 0.5 } else { 200.0 - i as f64 * 0.5 };
                bar(t, price, price + 0.4, price - 0.4, price, 100.0, Some(50.0))
            })
            .collect()
    }

    // ── invariant 1: value area overlap ─────────────────────────────────────

    #[test]
    fn va_overlap_pct_is_intersection_over_union() {
        assert!((va_overlap_pct(100.0, 110.0, 100.0, 110.0) - 100.0).abs() < 1e-12);
        assert!((va_overlap_pct(100.0, 110.0, 110.0, 120.0) - 0.0).abs() < 1e-12);
        // intersection [104,110] = 6, union [100,120] = 20 -> 30 %
        assert!((va_overlap_pct(100.0, 110.0, 104.0, 120.0) - 30.0).abs() < 1e-12);
        assert!(va_overlap_pct(100.0, 110.0, 120.0, 130.0) == 0.0);
        assert!(va_overlap_pct(f64::NAN, 110.0, 100.0, 110.0) == 0.0);
        assert!(va_overlap_pct(110.0, 110.0, 110.0, 110.0) == 0.0);
    }

    #[test]
    fn value_area_over_the_prior_window_is_ordered_val_le_poc_le_vah() {
        let bars = exhaustion_setup();
        let (val, poc, vah) = value_area(&bars[1..49]).expect("a profile over 48 bars");
        assert!(val <= poc && poc <= vah, "{val} {poc} {vah}");
        assert!((poc - 99.5).abs() < 1.0, "poc {poc} sits in the base range");
    }

    // ── invariant 2: HVN / LVN nodes ───────────────────────────────────────

    #[test]
    fn hvn_and_lvn_nodes_are_read_above_price_from_the_profile_bins() {
        let bars = vec![
            bar(BASE_MS, 100.0, 104.0, 100.0, 104.0, 2000.0, Some(1000.0)),
            bar(BASE_MS + 1, 104.0, 110.0, 104.0, 110.0, 60.0, Some(30.0)),
            bar(BASE_MS + 2, 110.0, 116.0, 110.0, 116.0, 2600.0, Some(1300.0)),
            bar(BASE_MS + 3, 116.0, 120.0, 116.0, 120.0, 5000.0, Some(2500.0)),
            bar(BASE_MS + 4, 100.0, 120.0, 100.0, 120.0, 0.0, Some(0.0)),
        ];
        let profile = build_volume_profile(&bars, VolumeProfileOptions { bins: Some(10) }).expect("profile");
        // 10 bins of height 2 over 100..120: bins [116,120) hold 2500 each (bar 3), so
        // HVN bins are >= 1650 and LVN bins <= 375 (bins [104,110) hold 20 each).
        let hvn = next_hvn_above(&profile, 101.0, 10, 100.0, 120.0);
        assert!(matches!(hvn, Some(p) if (p - 118.0).abs() < 1e-9), "hvn {hvn:?}");
        assert_eq!(next_lvn_above(&profile, 101.0, 10, 100.0, 120.0), Some([104.0, 110.0]));
        assert_eq!(next_lvn_above(&profile, 111.0, 10, 100.0, 120.0), None, "no LVN above 111");
        assert_eq!(next_hvn_above(&profile, 121.0, 10, 100.0, 120.0), None, "no HVN above 121");
    }

    // ── invariant 3: VSA tier, effort vs result, 2-step gate ───────────────

    #[test]
    fn volume_tier_thresholds_match_the_backtest() {
        assert_eq!(volume_tier(74.0, Some(100.0)), "low");
        assert_eq!(volume_tier(75.0, Some(100.0)), "average");
        assert_eq!(volume_tier(149.0, Some(100.0)), "average");
        assert_eq!(volume_tier(150.0, Some(100.0)), "high");
        assert_eq!(volume_tier(299.0, Some(100.0)), "high");
        assert_eq!(volume_tier(300.0, Some(100.0)), "extreme_high");
        assert_eq!(volume_tier(999.0, None), "average");
        assert_eq!(volume_tier(999.0, Some(0.0)), "average");
    }

    #[test]
    fn exhaustion_is_low_volume_and_narrow_range_absorption_is_high_volume_opposing_delta_small_body() {
        let atr = 1.0;
        let narrow = bar(BASE_MS, 99.0, 99.1, 98.8, 99.0, 10.0, Some(5.0));
        assert!(is_exhaustion(&narrow, "low", atr));
        assert!(!is_exhaustion(&narrow, "average", atr));
        let wide = bar(BASE_MS, 98.0, 99.0, 98.0, 99.0, 10.0, Some(5.0));
        assert!(!is_exhaustion(&wide, "low", atr), "range 1.0 is not < 0.8 ATR");
        assert_eq!(effort_result(&narrow, "low", Some(0.0), 1, atr), "exhaustion");
        // Absorption against a long: high volume, negative delta >= 20% of volume, body <= 50% of range.
        let absorb = bar(BASE_MS, 100.0, 100.4, 99.6, 99.8, 500.0, Some(100.0));
        assert!(is_absorption(&absorb, "high", Some(-300.0), 1));
        assert!(is_absorption(&absorb, "extreme_high", Some(-300.0), 1));
        assert!(!is_absorption(&absorb, "high", Some(300.0), 1), "delta must oppose the long");
        assert!(is_absorption(&absorb, "high", Some(300.0), -1), "same delta supports a short");
        assert!(!is_absorption(&absorb, "high", Some(-90.0), 1), "|delta| < 20 % of volume");
        assert!(!is_absorption(&absorb, "average", Some(-300.0), 1), "average volume is not absorption");
        let big_body = bar(BASE_MS, 100.0, 101.0, 99.6, 100.9, 500.0, Some(100.0));
        assert!(!is_absorption(&big_body, "high", Some(-300.0), 1), "body > 50 % of range");
        assert_eq!(effort_result(&absorb, "high", Some(-300.0), 1, atr), "absorption");
    }

    #[test]
    fn continuation_needs_a_solid_body_and_agreeing_delta() {
        let up = bar(BASE_MS, 100.0, 101.0, 99.9, 100.9, 500.0, Some(400.0));
        assert!(is_continuation(&up, "high", Some(300.0)));
        assert!(!is_continuation(&up, "high", Some(-300.0)));
        assert!(!is_continuation(&up, "average", Some(300.0)));
        let down = bar(BASE_MS, 101.0, 101.1, 100.0, 100.1, 500.0, Some(100.0));
        assert!(is_continuation(&down, "extreme_high", Some(-300.0)));
        assert_eq!(effort_result(&up, "high", Some(300.0), 1, 1.0), "continuation");
        assert_eq!(effort_result(&up, "average", Some(300.0), 1, 1.0), "neutral");
    }

    #[test]
    fn step2_needs_volume_above_the_prior_mean_solid_body_and_confirming_delta() {
        let up = bar(BASE_MS, 100.0, 100.9, 99.9, 100.7, 500.0, Some(400.0));
        assert!(confirms_direction(&up, Some(100.0), Some(300.0), 1));
        assert!(!confirms_direction(&up, Some(600.0), Some(300.0), 1), "volume not above the mean");
        assert!(!confirms_direction(&up, Some(100.0), Some(-300.0), 1), "delta sign wrong");
        assert!(!confirms_direction(&up, Some(100.0), Some(300.0), -1));
        assert!(!confirms_direction(&up, None, Some(300.0), 1));
        let weak_body = bar(BASE_MS, 100.0, 101.0, 99.0, 100.2, 500.0, Some(400.0));
        assert!(!confirms_direction(&weak_body, Some(100.0), Some(300.0), 1), "body < 60 % of range");
        let down = bar(BASE_MS, 100.9, 101.0, 100.1, 100.3, 500.0, Some(100.0));
        assert!(confirms_direction(&down, Some(100.0), Some(-300.0), -1));
    }

    #[test]
    fn delta_is_two_taker_buy_minus_volume_and_missing_is_none() {
        let b = bar(BASE_MS, 1.0, 2.0, 0.5, 1.5, 100.0, Some(70.0));
        assert_eq!(bar_delta(&b), Some(40.0));
        let missing = bar(BASE_MS, 1.0, 2.0, 0.5, 1.5, 100.0, None);
        assert_eq!(bar_delta(&missing), None);
        assert_eq!(delta_sign_of(Some(1.0)), "positive");
        assert_eq!(delta_sign_of(Some(-1.0)), "negative");
        assert_eq!(delta_sign_of(Some(0.0)), "neutral");
        assert_eq!(delta_sign_of(None), "neutral");
    }

    #[test]
    fn zone_is_discount_below_poc_premium_above_and_equilibrium_at_it() {
        assert_eq!(zone_of(99.0, 100.0), "discount");
        assert_eq!(zone_of(100.0, 100.0), "equilibrium");
        assert_eq!(zone_of(101.0, 100.0), "premium");
    }

    // ── invariant 5: session ───────────────────────────────────────────────

    #[test]
    fn session_windows_follow_the_utc_hour_with_declared_precedence() {
        let day = (BASE_MS / 86_400_000) * 86_400_000; // a UTC midnight
        let at = |h: i64| day + h * HOUR_MS;
        assert_eq!(session_of_ms(at(0)), "asian");
        assert_eq!(session_of_ms(at(6)), "asian");
        assert_eq!(session_of_ms(at(7)), "london", "07:00 belongs to london");
        assert_eq!(session_of_ms(at(12)), "london");
        assert_eq!(session_of_ms(at(13)), "new_york", "13:00 belongs to new_york");
        assert_eq!(session_of_ms(at(21)), "new_york");
        assert_eq!(session_of_ms(at(22)), "asian", "22:00-24:00 is asian");
        assert_eq!(session_of_ms(at(23)), "asian");
        assert_eq!(session_of_ms(at(24)), "asian", "next day 00:00");
    }

    // ── market-cap tier ───────────────────────────────────────────────────

    #[test]
    fn market_cap_tier_uses_the_static_table_and_never_guesses() {
        assert_eq!(market_cap_tier("BTCUSDT"), "large_cap");
        assert_eq!(market_cap_tier("ETHUSDT"), "large_cap");
        assert_eq!(market_cap_tier("SOLUSDT"), "large_cap");
        assert_eq!(market_cap_tier("xrpusdt"), "large_cap");
        assert_eq!(market_cap_tier("BNBUSDT"), "large_cap");
        assert_eq!(market_cap_tier("DOGEUSDT"), "large_cap");
        assert_eq!(market_cap_tier("ADAUSD"), "large_cap");
        assert_eq!(market_cap_tier("PEPEUSDT"), "unknown");
        assert_eq!(market_cap_tier(""), "unknown");
    }

    // ── timeframe parsing & aggregation ───────────────────────────────────

    #[test]
    fn timeframe_ms_parses_binance_labels_and_rejects_junk() {
        assert_eq!(timeframe_ms("15m"), Some(900_000));
        assert_eq!(timeframe_ms("30m"), Some(1_800_000));
        assert_eq!(timeframe_ms("4h"), Some(4 * HOUR_MS));
        assert_eq!(timeframe_ms("1d"), Some(24 * HOUR_MS));
        assert_eq!(timeframe_ms("7h"), Some(7 * HOUR_MS));
        assert_eq!(timeframe_ms("0m"), None);
        assert_eq!(timeframe_ms("abc"), None);
    }

    #[test]
    fn aggregation_drops_partial_buckets_and_keeps_full_ones() {
        let start = (BASE_MS / FOUR_HOUR_MS) * FOUR_HOUR_MS;
        let bars: Vec<Kline> = (0..10)
            .map(|i| {
                bar(
                    start + i as i64 * TF_30M,
                    100.0 + i as f64,
                    101.0 + i as f64,
                    99.0 + i as f64,
                    100.5 + i as f64,
                    10.0,
                    Some(4.0),
                )
            })
            .collect();
        let agg = aggregate_klines(&bars, TF_30M, FOUR_HOUR_MS);
        assert_eq!(agg.len(), 1, "8 of 10 bars form one complete 4h bucket, the partial tail is dropped");
        assert_eq!(agg[0].time, start as f64);
        assert_eq!(agg[0].open, 100.0);
        assert_eq!(agg[0].close, 100.5 + 7.0);
        assert_eq!(agg[0].volume, 80.0);
        assert_eq!(agg[0].taker_buy_volume, Some(32.0));
        // A bucket with one child missing its taker volume sums to None, never a guess.
        let mut holed = bars.clone();
        holed[3].taker_buy_volume = None;
        let agg = aggregate_klines(&holed, TF_30M, FOUR_HOUR_MS);
        assert_eq!(agg[0].taker_buy_volume, None);
    }

    // ── causality ──────────────────────────────────────────────────────────

    #[test]
    fn appending_future_bars_after_asof_never_changes_the_snapshot() {
        let mut setup = exhaustion_setup();
        let mut trigger = bullish_trigger(trigger_open());
        let mut h4 = four_hour_uptrend();
        let mut btc = btc_series(true);
        let asof = trigger_open() + TF_15M;
        let input = AmtInput::new("SOLUSDT", setup.clone(), trigger.clone(), h4.clone())
            .with_btc(btc.clone(), Vec::new(), Vec::new())
            .with_asof(asof);
        let before = detect(&input).expect("snapshot");

        for i in 0..30 {
            setup.push(bar(BASE_MS + (50 + i) as i64 * TF_30M, 500.0, 700.0, 1.0, 650.0, 999_999.0, Some(1.0)));
            trigger.push(bar(asof + i as i64 * TF_15M, 500.0, 700.0, 1.0, 650.0, 999_999.0, Some(1.0)));
            h4.push(bar(BASE_MS + 50 * TF_30M + i as i64 * FOUR_HOUR_MS, 500.0, 700.0, 1.0, 650.0, 999_999.0, Some(1.0)));
            btc.push(bar(BASE_MS + (50 + i) as i64 * TF_30M, 1.0, 2.0, 0.5, 1.0, 999_999.0, Some(1.0)));
        }
        let after_input = AmtInput::new("SOLUSDT", setup, trigger, h4)
            .with_btc(btc, Vec::new(), Vec::new())
            .with_asof(asof);
        let after = detect(&after_input).expect("snapshot");
        assert_eq!(before, after, "appending future bars must not change a single field");
        assert_eq!(
            serde_json::to_string(&before).expect("json"),
            serde_json::to_string(&after).expect("json"),
            "the serialized snapshot must be bitwise equal"
        );
    }

    #[test]
    fn bars_whose_close_is_after_asof_are_dropped_before_any_read() {
        let setup = exhaustion_setup();
        // asof is exactly the close of bar 48: bar 49 (the read bar) is not closed yet.
        let asof = BASE_MS + 49 * TF_30M;
        let kept = prepare_series(&setup, TF_30M, Some(asof));
        assert_eq!(kept.len(), 49);
        assert_eq!(kept.last().map(|k| k.time as i64), Some(BASE_MS + 48 * TF_30M));
        // With no asof, every bar is kept.
        assert_eq!(prepare_series(&setup, TF_30M, None).len(), 50);
    }

    // ── missing feeds ──────────────────────────────────────────────────────

    #[test]
    fn missing_taker_volume_yields_neutral_delta_and_a_missing_feeds_entry() {
        let setup: Vec<Kline> = exhaustion_setup()
            .into_iter()
            .map(|k| Kline { taker_buy_volume: None, ..k })
            .collect();
        let trigger: Vec<Kline> = bullish_trigger(trigger_open())
            .into_iter()
            .map(|k| Kline { taker_buy_volume: None, ..k })
            .collect();
        let input = AmtInput::new("SOLUSDT", setup, trigger, four_hour_uptrend());
        let snap = detect(&input).expect("snapshot");
        assert_eq!(snap.delta_sign, "neutral");
        assert!(snap.missing_feeds.iter().any(|f| f == "taker_buy_volume"));
        assert!(!snap.entry_gate_step2_confirm, "no delta, no confirmation");
        for feed in MISSING_FEEDS_ALWAYS {
            assert!(snap.missing_feeds.iter().any(|f| f == feed), "{feed} listed");
        }
        assert!(snap.btc_dominance_pct.is_none());
        assert!(snap.btc_dominance_trend.is_none());
        assert!(snap.total_mcap_trend.is_none());
        assert!(snap.liquidation_imbalance.is_none());
    }

    // ── streak circuit breaker ────────────────────────────────────────────

    #[test]
    fn three_wins_or_three_losses_force_pause_trading() {
        let setup = exhaustion_setup();
        let trigger = bullish_trigger(trigger_open());
        let h4 = four_hour_uptrend();
        for (wins, losses) in [(3u32, 0u32), (0, 3), (4, 0), (0, 5)] {
            let input = AmtInput::new("SOLUSDT", setup.clone(), trigger.clone(), h4.clone())
                .with_streak(wins, losses);
            let snap = detect(&input).expect("snapshot");
            assert_eq!(snap.action, "PAUSE_TRADING", "{wins}/{losses}");
            assert_eq!(snap.streak_state.consecutive_wins, wins);
            assert_eq!(snap.streak_state.consecutive_losses, losses);
        }
        let calm = AmtInput::new("SOLUSDT", setup, trigger, h4).with_streak(2, 2);
        assert_ne!(detect(&calm).expect("snapshot").action, "PAUSE_TRADING");
    }

    // ── full snapshot: gate, action, JSON schema ──────────────────────────

    #[test]
    fn discount_exhaustion_plus_confirming_trigger_is_a_long_setup() {
        let input = AmtInput::new(
            "SOLUSDT",
            exhaustion_setup(),
            bullish_trigger(trigger_open()),
            four_hour_uptrend(),
        );
        // With no BTC series the long is not assumed safe: it stays WATCH.
        let blind = detect(&input).expect("snapshot");
        assert_eq!((blind.action.as_str(), blind.btc_state.as_str()), ("WATCH", "range"));
        assert!(blind.missing_feeds.iter().any(|f| f == "btc_klines"));
        assert!(blind.missing_feeds.iter().any(|f| f == "btc_1h_ema50"));
        let snap = detect(&input.with_btc(btc_series(true), Vec::new(), Vec::new())).expect("snapshot");
        assert_eq!(snap.zone, "discount");
        assert_eq!(snap.vsa_tier, "low");
        assert_eq!(snap.delta_sign, "positive");
        assert_eq!(snap.effort_result, "exhaustion");
        assert!(snap.entry_gate_step1_anomaly);
        assert!(snap.entry_gate_step2_confirm);
        assert_eq!(snap.action, "LONG_SETUP");
        assert_eq!(snap.bias, "long");
        assert_eq!(snap.market_cap_tier, "large_cap");
        assert_eq!(snap.timeframe_pair, "30m_setup_15m_trigger");
        assert_eq!(snap.prior_trend, "uptrend_4h");
        assert_eq!(snap.asof_ms, trigger_open() + TF_15M);
        assert!(snap.distance_from_val_atr > 0.0, "price reclaimed VAL");
        assert_eq!(snap.event, "val_sweep_reclaimed");
        assert_eq!(snap.move_classification, "reversal_confirmed", "uptrend_4h into discount");
    }

    #[test]
    fn step1_without_step2_is_watch_and_no_step1_is_wait() {
        // Trigger with no volume expansion and no body: step 2 fails.
        let start = trigger_open() - 24 * TF_15M;
        let weak_trigger: Vec<Kline> = (0..25)
            .map(|i| bar(start + i as i64 * TF_15M, 98.5, 98.6, 98.4, 98.5, 100.0, Some(50.0)))
            .collect();
        let input = AmtInput::new("SOLUSDT", exhaustion_setup(), weak_trigger, four_hour_uptrend());
        let snap = detect(&input).expect("snapshot");
        assert!(snap.entry_gate_step1_anomaly);
        assert!(!snap.entry_gate_step2_confirm);
        assert_eq!(snap.action, "WATCH");

        // A read bar above the POC with a wide range: no exhaustion, no absorption -> WAIT.
        let mut flat = exhaustion_setup();
        let last = flat.len() - 1;
        flat[last] = bar(BASE_MS + 49 * TF_30M, 100.1, 101.0, 100.0, 100.6, 10.0, Some(5.0));
        let input = AmtInput::new("SOLUSDT", flat, bullish_trigger(trigger_open()), four_hour_uptrend());
        let snap = detect(&input).expect("snapshot");
        assert!(!snap.entry_gate_step1_anomaly, "range 1.0 is not < 0.8 ATR: not exhaustion");
        assert_eq!(snap.action, "WAIT");
    }

    #[test]
    fn premium_exhaustion_plus_bearish_trigger_is_a_short_setup() {
        let input = AmtInput::new(
            "SOLUSDT",
            premium_setup(),
            bearish_trigger(trigger_open()),
            four_hour_uptrend(),
        );
        let snap = detect(&input).expect("snapshot");
        assert_eq!(snap.zone, "premium");
        assert_eq!(snap.delta_sign, "negative");
        assert_eq!(snap.vsa_tier, "low");
        assert_eq!(snap.effort_result, "exhaustion");
        assert!(snap.entry_gate_step1_anomaly, "exhaustion at premium");
        assert!(snap.entry_gate_step2_confirm);
        assert_eq!(snap.action, "SHORT_SETUP");
        assert_eq!(snap.bias, "short");
    }

    #[test]
    fn btc_aggressive_selloff_blocks_alt_longs_but_never_shorts_or_btc_itself() {
        let falling_btc = btc_series(false);
        let long_input = AmtInput::new(
            "SOLUSDT",
            exhaustion_setup(),
            bullish_trigger(trigger_open()),
            four_hour_uptrend(),
        )
        .with_btc(falling_btc.clone(), Vec::new(), Vec::new());
        let long_snap = detect(&long_input).expect("snapshot");
        assert_eq!(long_snap.btc_state, "aggressive_selloff");
        assert!(long_snap.entry_gate_step1_anomaly && long_snap.entry_gate_step2_confirm);
        assert_eq!(long_snap.action, "WATCH", "a selloff blocks the alt long");

        let btc_input = AmtInput::new(
            "BTCUSDT",
            exhaustion_setup(),
            bullish_trigger(trigger_open()),
            four_hour_uptrend(),
        )
        .with_btc(falling_btc.clone(), Vec::new(), Vec::new());
        assert_eq!(detect(&btc_input).expect("snapshot").action, "LONG_SETUP", "BTC is not blocked by its own state");

        let short_input = AmtInput::new(
            "SOLUSDT",
            premium_setup(),
            bearish_trigger(trigger_open()),
            four_hour_uptrend(),
        )
        .with_btc(falling_btc, Vec::new(), Vec::new());
        let short_snap = detect(&short_input).expect("snapshot");
        assert_eq!(short_snap.btc_state, "aggressive_selloff");
        assert_eq!(short_snap.action, "SHORT_SETUP", "a selloff never blocks shorts");
    }

    #[test]
    fn btc_state_rising_series_is_not_a_selloff_and_btc_blocks_only_alts() {
        let rising = btc_series(true);
        let state = btc_state_read(&rising, btc_above_1h_ema(&rising, TF_30M));
        assert_eq!(state, "impulse_up_no_first_pullback", "a +19 % run with no ATR pullback");
        assert!(!btc_blocks_longs(state));
        assert!(btc_blocks_longs("aggressive_selloff"));
        assert_eq!(btc_state_read(&[], btc_above_1h_ema(&[], TF_30M)), "range");
        assert_eq!(btc_state_read(&rising[..30], btc_above_1h_ema(&rising[..30], TF_30M)), "range", "too short for the 48-bar return");
        // The falling tape's 48-bar return is far below -3 %: a selloff.
        let falling = btc_series(false);
        assert_eq!(btc_state_read(&falling, btc_above_1h_ema(&falling, TF_30M)), "aggressive_selloff");
        // The coin rallying while BTC drifts reads as outperforming.
        let coin: Vec<Kline> = (0..70)
            .map(|i| bar(BASE_MS + i as i64 * TF_30M, 100.0 + i as f64 * 2.0, 101.0 + i as f64 * 2.0, 99.0 + i as f64 * 2.0, 100.5 + i as f64 * 2.0, 100.0, Some(50.0)))
            .collect();
        assert_eq!(coin_vs_btc_read(&coin, &rising), "outperforming");
        assert_eq!(coin_vs_btc_read(&rising, &coin), "lagging");
        assert_eq!(coin_vs_btc_read(&coin, &coin), "neutral");
    }

    #[test]
    fn btc_just_under_its_ema_blocks_longs_without_being_called_a_selloff() {
        // Flat, then a hair under the average: no selloff, but still no long.
        let drift: Vec<Kline> = (0..140)
            .map(|i| {
                let price = if i == 139 { 99.99 } else { 100.0 };
                bar(BASE_MS + i as i64 * TF_30M, price, 100.1, 99.9, price, 100.0, Some(50.0))
            })
            .collect();
        let state = btc_state_read(&drift, Some(false));
        assert_eq!(state, "below_1h_ema50");
        assert!(btc_blocks_longs(state));
    }

    #[test]
    fn candles_that_ended_long_before_asof_are_refused_not_read_as_live() {
        let live = AmtInput::new("SOLUSDT", exhaustion_setup(), bullish_trigger(trigger_open()), four_hour_uptrend())
            .with_btc(btc_series(true), Vec::new(), Vec::new());
        let asof = trigger_open() + TF_15M;
        assert_eq!(detect(&live.clone().with_asof(asof)).expect("live").action, "LONG_SETUP");
        let old = detect(&live.with_asof(asof + 365 * 86_400_000)).expect_err("a year old");
        assert!(old.contains("stale"), "{old}");
    }

    #[test]
    fn an_old_trigger_series_confirms_nothing() {
        // The setup series is still fresh 45 minutes on; the 15m trigger is not.
        let input = AmtInput::new("SOLUSDT", exhaustion_setup(), bullish_trigger(trigger_open()), four_hour_uptrend())
            .with_btc(btc_series(true), Vec::new(), Vec::new())
            .with_asof(trigger_open() + TF_15M + 45 * 60_000);
        let snap = detect(&input).expect("snapshot");
        assert_eq!(snap.action, "WATCH");
        assert!(!snap.entry_gate_step2_confirm);
        assert!(snap.missing_feeds.iter().any(|f| f == "trigger_klines"), "{:?}", snap.missing_feeds);
    }

    #[test]
    fn an_old_four_hour_series_is_named_as_missing() {
        let mut old = four_hour_uptrend();
        for k in &mut old {
            k.time -= 60.0 * 86_400_000.0;
        }
        let input = AmtInput::new("SOLUSDT", exhaustion_setup(), bullish_trigger(trigger_open()), old).with_asof(trigger_open() + TF_15M);
        let snap = detect(&input).expect("snapshot");
        assert!(snap.missing_feeds.iter().any(|f| f == "four_hour_klines"), "{:?}", snap.missing_feeds);
    }

    #[test]
    fn an_old_btc_series_does_not_unlock_an_alt_long() {
        let mut btc = btc_series(true);
        for k in &mut btc {
            k.time -= 90.0 * 86_400_000.0;
        }
        let input = AmtInput::new("SOLUSDT", exhaustion_setup(), bullish_trigger(trigger_open()), four_hour_uptrend())
            .with_btc(btc, Vec::new(), Vec::new())
            .with_asof(trigger_open() + TF_15M);
        let snap = detect(&input).expect("snapshot");
        assert_eq!(snap.action, "WATCH");
        assert!(snap.missing_feeds.iter().any(|f| f == "btc_klines"), "{:?}", snap.missing_feeds);
    }

    #[test]
    fn a_reversal_is_confirmed_only_by_a_completed_setup() {
        let input = AmtInput::new("SOLUSDT", exhaustion_setup(), Vec::new(), four_hour_uptrend());
        let snap = detect(&input).expect("snapshot");
        assert_eq!(snap.zone, "discount");
        assert!(!snap.entry_gate_step2_confirm);
        assert_ne!(snap.move_classification, "reversal_confirmed", "nothing confirmed it");
    }

    #[test]
    fn a_healthy_pullback_off_a_strong_run_is_healthy_pullback_complete() {
        let mut run: Vec<Kline> = (0..60)
            .map(|i| {
                let t = BASE_MS + i as i64 * TF_30M;
                let price = 100.0 + i as f64 * 0.5;
                bar(t, price, price + 0.4, price - 0.4, price, 100.0, Some(50.0))
            })
            .collect();
        let top = run.last().map(|k| k.high).unwrap_or(0.0);
        // A pullback of ~1.2 ATR (ATR ~ 0.8) from the window high.
        let t = BASE_MS + 60 * TF_30M;
        run.push(bar(t, top - 0.2, top, top - 1.2, top - 1.0, 100.0, Some(50.0)));
        assert_eq!(btc_state_read(&run, btc_above_1h_ema(&run, TF_30M)), "healthy_pullback_complete");
    }

    #[test]
    fn four_hour_series_is_derived_from_the_setup_series_when_not_given() {
        let start = (BASE_MS / FOUR_HOUR_MS) * FOUR_HOUR_MS;
        let setup: Vec<Kline> = (0..120)
            .map(|i| {
                let t = start + i as i64 * TF_30M;
                let price = 100.0 + i as f64 * 0.1;
                bar(t, price, price + 0.2, price - 0.2, price + 0.1, 100.0, Some(50.0))
            })
            .collect();
        let agg = aggregate_klines(&setup, TF_30M, FOUR_HOUR_MS);
        assert_eq!(agg.len(), 15, "120 x 30m = 15 complete 4h bars");
        let input = AmtInput::new("SOLUSDT", setup.clone(), setup, Vec::new());
        let snap = detect(&input).expect("snapshot");
        assert_eq!(snap.prior_trend, "uptrend_4h");
    }

    #[test]
    fn snapshot_json_has_exactly_the_handoff_field_names() {
        let input = AmtInput::new(
            "SOLUSDT",
            exhaustion_setup(),
            bullish_trigger(trigger_open()),
            four_hour_uptrend(),
        );
        let snap = detect(&input).expect("snapshot");
        let value = serde_json::to_value(&snap).expect("json");
        let obj = value.as_object().expect("object");
        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort_unstable();
        let mut expected = vec![
            "asset", "market_cap_tier", "session", "timeframe_pair", "htf_structure",
            "prior_trend", "va_overlap_pct", "price", "levels", "zone", "next_lvn_zone",
            "next_hvn_level", "event", "vsa_tier", "delta_sign", "effort_result",
            "move_classification", "entry_gate_step1_anomaly", "entry_gate_step2_confirm",
            "distance_from_val_atr", "btc_state", "coin_vs_btc_rs", "btc_dominance_pct",
            "btc_dominance_trend", "total_mcap_trend", "liquidation_imbalance", "streak_state",
            "action", "bias", "missing_feeds", "asof_ms",
        ];
        expected.sort_unstable();
        assert_eq!(keys, expected);
        let level_keys: Vec<&str> = obj["levels"].as_object().expect("levels").keys().map(String::as_str).collect();
        for key in ["vah", "poc", "val", "swing_high", "weekly_pivot"] {
            assert!(level_keys.contains(&key), "levels.{key}");
        }
        assert_eq!(obj["btc_dominance_pct"], serde_json::Value::Null);
        assert_eq!(obj["btc_dominance_trend"], serde_json::Value::Null);
        assert_eq!(obj["total_mcap_trend"], serde_json::Value::Null);
        assert_eq!(obj["liquidation_imbalance"], serde_json::Value::Null);
        assert!(obj["streak_state"].get("consecutive_wins").is_some());
        assert!(obj["streak_state"].get("consecutive_losses").is_some());
        assert!(obj["levels"]["val"].as_f64().expect("val") <= obj["levels"]["poc"].as_f64().expect("poc"));
        assert!(obj["levels"]["poc"].as_f64().expect("poc") <= obj["levels"]["vah"].as_f64().expect("vah"));
    }

    #[test]
    fn too_few_setup_bars_is_a_named_error() {
        let few: Vec<Kline> = (0..20)
            .map(|i| bar(BASE_MS + i as i64 * TF_30M, 100.0, 101.0, 99.0, 100.0, 10.0, Some(5.0)))
            .collect();
        let input = AmtInput::new("SOLUSDT", few, Vec::new(), Vec::new());
        let err = detect(&input).expect_err("too few bars");
        assert!(err.contains("insufficient setup bars"), "{err}");
    }

    #[test]
    fn unsupported_timeframe_labels_are_named_errors() {
        let setup = exhaustion_setup();
        let mut input = AmtInput::new("SOLUSDT", setup.clone(), setup, Vec::new());
        input.tf_setup = "7x".to_string();
        let err = detect(&input).expect_err("bad setup tf");
        assert!(err.contains("unsupported setup timeframe"), "{err}");
        let mut input = AmtInput::new("SOLUSDT", exhaustion_setup(), exhaustion_setup(), Vec::new());
        input.tf_trigger = "0m".to_string();
        let err = detect(&input).expect_err("bad trigger tf");
        assert!(err.contains("unsupported trigger timeframe"), "{err}");
    }

    #[test]
    fn a_confirming_bar_inside_the_anomaly_bar_is_not_a_later_bar() {
        // The trigger bar is the second half of setup bar 49, so it cannot confirm bar 49.
        let inside = BASE_MS + 49 * TF_30M + TF_15M;
        let input = AmtInput::new("BTCUSDT", exhaustion_setup(), bullish_trigger(inside), four_hour_uptrend());
        let snap = detect(&input).expect("snapshot");
        assert_ne!(snap.action, "LONG_SETUP");
        assert_ne!(snap.event, "val_sweep_reclaimed", "the read moves back to bar 48");
    }

    #[test]
    fn an_anomaly_without_an_entry_model_is_never_a_setup() {
        let mut setup = exhaustion_setup();
        // Same quiet bar in discount, but it never swept VAL.
        setup[49] = bar(BASE_MS + 49 * TF_30M, 99.9, 99.97, 99.86, 99.95, 10.0, Some(9.0));
        let input = AmtInput::new("BTCUSDT", setup, bullish_trigger(trigger_open()), four_hour_uptrend());
        let snap = detect(&input).expect("snapshot");
        assert!(snap.entry_gate_step1_anomaly && snap.entry_gate_step2_confirm);
        assert_eq!((snap.event.as_str(), snap.action.as_str()), ("none", "WATCH"));
    }

    #[test]
    fn entry_model_reads_sweeps_and_retests_in_both_directions() {
        let va = (100.0, 105.0, 110.0);
        let model = |a: &Kline, c: Option<&Kline>, d: i8| entry_model(a, c, va, va, 1.0, d);
        let sweep = bar(BASE_MS, 100.5, 103.0, 99.0, 102.0, 100.0, Some(50.0));
        assert_eq!(model(&sweep, None, 1), Some("val_sweep_reclaimed"));
        let reject = bar(BASE_MS, 109.0, 112.0, 108.0, 109.0, 100.0, Some(50.0));
        assert_eq!(model(&reject, None, -1), Some("vah_sweep_rejected"));
        let extended = bar(BASE_MS, 107.0, 108.0, 106.0, 107.5, 100.0, Some(50.0));
        let retest = bar(BASE_MS, 105.5, 107.0, 104.5, 106.5, 100.0, Some(80.0));
        assert_eq!(model(&extended, Some(&retest), 1), Some("poc_retest"));
        assert_eq!(model(&extended, None, 1), None, "a retest needs the later bar to sweep the POC");
        assert_eq!(model(&extended, Some(&extended), 1), None);
        let low_side = bar(BASE_MS, 103.0, 104.0, 102.0, 102.5, 100.0, Some(50.0));
        let retest_down = bar(BASE_MS, 104.5, 105.5, 103.0, 103.5, 100.0, Some(20.0));
        assert_eq!(model(&low_side, Some(&retest_down), -1), Some("poc_retest"));
    }

    #[test]
    fn move_classification_is_chop_in_balance_and_reversal_on_trend_into_opposite_zone() {
        let input = AmtInput::new(
            "SOLUSDT",
            exhaustion_setup(),
            bullish_trigger(trigger_open()),
            four_hour_uptrend(),
        );
        let snap = detect(&input).expect("snapshot");
        assert_eq!(snap.move_classification, "reversal_confirmed", "uptrend_4h + discount");
        // Under a 4h downtrend, a discount bar that swept nothing while the value
        // areas overlap is acceptance = chop.
        let downtrend: Vec<Kline> = four_hour_uptrend()
            .into_iter()
            .rev()
            .enumerate()
            .map(|(i, k)| {
                let t = BASE_MS - (20 - i) as i64 * FOUR_HOUR_MS;
                Kline { time: t as f64, ..k }
            })
            .collect();
        assert_eq!(prior_trend_read(&downtrend), "downtrend_4h");
        let mut quiet = exhaustion_setup();
        quiet[49] = bar(BASE_MS + 49 * TF_30M, 99.9, 99.97, 99.86, 99.95, 10.0, Some(9.0));
        let input = AmtInput::new(
            "SOLUSDT",
            quiet,
            bullish_trigger(trigger_open()),
            downtrend,
        );
        let snap = detect(&input).expect("snapshot");
        assert!(snap.va_overlap_pct >= VA_OVERLAP_MIN_PCT);
        assert_eq!(snap.move_classification, "chop");
    }

    #[test]
    fn weekly_pivot_reads_the_previous_monday_to_sunday_week() {
        // 2023-11-06 00:00 UTC is a Monday; 4h bars up to that second Saturday, so
        // a week cut on any other day would mix the two price levels.
        let monday = 1_699_228_800_000;
        let bars: Vec<Kline> = (0..75)
            .map(|i| {
                let base = if i < 42 { 100.0 } else { 200.0 };
                bar(monday + i as i64 * FOUR_HOUR_MS, base, base + 3.0, base - 3.0, base, 1.0, None)
            })
            .collect();
        assert_eq!(weekly_pivot(&bars, &bars), 100.0, "only the completed Monday-Sunday week counts");
    }

    #[test]
    fn swing_high_ignores_highs_older_than_the_structure_window() {
        let mut h4 = four_hour_uptrend();
        let first = h4[0].time as i64;
        let mut old: Vec<Kline> = (1..=40).rev().map(|i| bar(first - i * FOUR_HOUR_MS, 100.0, 100.5, 99.5, 100.0, 1.0, None)).collect();
        old[0].high = 900.0;
        old.append(&mut h4);
        let input = AmtInput::new("BTCUSDT", exhaustion_setup(), Vec::new(), old);
        assert!(detect(&input).expect("snapshot").levels.swing_high < 200.0);
    }

    #[test]
    fn a_trigger_longer_than_the_setup_is_a_named_error() {
        let mut input = AmtInput::new("BTCUSDT", exhaustion_setup(), exhaustion_setup(), Vec::new());
        input.tf_setup = "15m".to_string();
        input.tf_trigger = "1h".to_string();
        let err = detect(&input).expect_err("a 1h bar would contain the 15m anomaly bar");
        assert!(err.contains("must not be longer"), "{err}");
    }

    #[test]
    fn a_missing_trigger_series_is_named() {
        let input = AmtInput::new("BTCUSDT", exhaustion_setup(), Vec::new(), four_hour_uptrend());
        let snap = detect(&input).expect("snapshot");
        assert!(snap.missing_feeds.iter().any(|f| f == "trigger_klines"), "{:?}", snap.missing_feeds);
        let input = AmtInput::new("BTCUSDT", exhaustion_setup(), bullish_trigger(trigger_open()), four_hour_uptrend());
        let snap = detect(&input).expect("snapshot");
        assert!(!snap.missing_feeds.iter().any(|f| f == "trigger_klines"));
    }

    #[test]
    fn the_btc_filter_is_never_read_from_bars_longer_than_1h() {
        assert_eq!(btc_above_1h_ema(&btc_series(false), FOUR_HOUR_MS), None);
        assert_eq!(btc_above_1h_ema(&btc_series(false), TF_30M), Some(false));
    }

    #[test]
    fn the_next_hvn_is_above_the_price_even_inside_a_node() {
        let bars: Vec<Kline> = (0..48).map(|i| bar(BASE_MS + i as i64 * TF_30M, 100.0, 104.0, 100.0, 102.0, 10.0, None)).collect();
        let profile = build_volume_profile(&bars, VolumeProfileOptions { bins: Some(VA_BINS) }).expect("profile");
        assert!(next_hvn_above(&profile, 101.0, VA_BINS, 100.0, 104.0).is_some_and(|p| p > 101.0));
        assert_eq!(next_hvn_above(&profile, 103.5, VA_BINS, 100.0, 104.0), None, "the node's middle is already below the price");
    }

    #[test]
    fn the_session_is_the_one_the_last_setup_bar_opened_in() {
        let input = AmtInput::new("BTCUSDT", exhaustion_setup(), bullish_trigger(trigger_open()), four_hour_uptrend());
        let snap = detect(&input).expect("snapshot");
        assert_eq!(snap.session, session_of_ms(BASE_MS + 49 * TF_30M));
        // Shift the tape so the setup bar is 06:30-07:00 and the trigger bar opens in London.
        let shift = (6 * HOUR_MS + TF_30M - (BASE_MS + 49 * TF_30M).rem_euclid(24 * HOUR_MS)) as f64;
        let moved = |bars: Vec<Kline>| bars.into_iter().map(|k| Kline { time: k.time + shift, ..k }).collect::<Vec<_>>();
        let input = AmtInput::new("BTCUSDT", moved(exhaustion_setup()), moved(bullish_trigger(trigger_open())), moved(four_hour_uptrend()));
        assert_eq!(detect(&input).expect("snapshot").session, "asian");
    }
}
