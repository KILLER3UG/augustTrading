//! Around the trade: the 4h trend, BTC, the weekly pivot, the session and the coin's size.

use crate::indicators::ema_series;
use crate::market::Kline;

use super::bar::{atr_at, true_ranges};
use super::series::{aggregate_klines, HOUR_MS, WEEK_MS};
use super::{high_of, low_of};

pub const BTC_EMA_PERIOD: usize = 50;
pub const BTC_SELLOFF_RETURN_PCT: f64 = -3.0;
pub const BTC_IMPULSE_RETURN_PCT: f64 = 5.0;
/// Bars of the setup timeframe that a return covers.
pub const BTC_RETURN_WINDOW: usize = 48;
/// The gap to BTC's return, in percentage points, from which a coin leads or lags.
pub const RS_THRESHOLD_PCT: f64 = 1.0;

/// Monday 5 January 1970 00:00 UTC. The epoch itself is a Thursday.
const FIRST_MONDAY_MS: i64 = 4 * 24 * HOUR_MS;

pub const LARGE_CAP_BASES: [&str; 28] = [
    "BTC", "ETH", "SOL", "XRP", "BNB", "DOGE", "ADA", "TRX", "TON", "AVAX", "LINK", "DOT",
    "LTC", "BCH", "UNI", "XLM", "HBAR", "ATOM", "NEAR", "ETC", "FIL", "MATIC", "POL", "ICP",
    "ARB", "OP", "SUI", "APT",
];
/// The first that fits is taken off, so `USDT` must come before `USD`.
const QUOTE_SUFFIXES: [&str; 5] = ["USDT", "USDC", "BUSD", "USD", "PERP"];

/// In 4h bars.
pub const HTF_STRUCTURE_LOOKBACK: usize = 30;
pub const HTF_TREND_LOOKBACK: usize = 6;
pub const HTF_TREND_THRESHOLD_PCT: f64 = 1.0;

/// Return in percent over the last `window` bars. `None` with too few bars, or a base price that is
/// not positive.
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

/// `uptrend_4h` or `downtrend_4h` when the last close moved at least 1 % over 6 bars of 4h, else
/// `range_4h`.
pub(super) fn prior_trend_read(bars_4h: &[Kline]) -> &'static str {
    match window_return_pct(bars_4h, HTF_TREND_LOOKBACK) {
        Some(change) if change >= HTF_TREND_THRESHOLD_PCT => "uptrend_4h",
        Some(change) if change <= -HTF_TREND_THRESHOLD_PCT => "downtrend_4h",
        _ => "range_4h",
    }
}

/// Compares the last bar with the 30 before it. A close beyond their high or low is a break. Else
/// the trend and the side of the middle decide, and what is left is `range`.
pub(super) fn htf_structure_read(bars_4h: &[Kline]) -> &'static str {
    let Some((last, before)) = bars_4h.split_last().filter(|(_, before)| before.len() >= 2) else {
        return "range";
    };
    let window = &before[before.len().saturating_sub(HTF_STRUCTURE_LOOKBACK)..];
    let (swing_high, swing_low) = (high_of(window), low_of(window));
    if last.close > swing_high {
        return "bullish_above_swing_low";
    }
    if last.close < swing_low {
        return "bearish_below_swing_high";
    }
    let middle = (swing_high + swing_low) / 2.0;
    match prior_trend_read(bars_4h) {
        "uptrend_4h" if last.close > middle => "bullish_above_swing_low",
        "downtrend_4h" if last.close < middle => "bearish_below_swing_high",
        _ => "range",
    }
}

/// Whether BTC's last closed 1h bar is above its EMA50. `None` when there are too few bars, or they
/// are longer than 1h.
pub fn btc_above_1h_ema(btc_bars: &[Kline], tf_ms: i64) -> Option<bool> {
    if tf_ms > HOUR_MS {
        return None;
    }
    let hourly = if tf_ms < HOUR_MS { aggregate_klines(btc_bars, tf_ms, HOUR_MS) } else { btc_bars.to_vec() };
    let closes: Vec<f64> = hourly.iter().map(|k| k.close).collect();
    let ema = ema_series(&closes, BTC_EMA_PERIOD).into_iter().flatten().last()?;
    hourly.last().map(|k| k.close > ema)
}

/// BTC's state from its closed bars on the setup timeframe, over 48 bars:
///
/// - `aggressive_selloff`: down 3 % or more.
/// - `below_1h_ema50`: not above the 1h EMA50. Like the selloff, it blocks alt longs, never shorts.
/// - `impulse_up_no_first_pullback`: up 5 % or more, with no pullback of one ATR yet.
/// - `healthy_pullback_complete`: up 5 % or more, after such a pullback.
/// - `range`: everything else.
pub fn btc_state_read(btc_bars: &[Kline], above_1h_ema: Option<bool>) -> &'static str {
    let change = window_return_pct(btc_bars, BTC_RETURN_WINDOW);
    if change.is_some_and(|pct| pct <= BTC_SELLOFF_RETURN_PCT) {
        return "aggressive_selloff";
    }
    if above_1h_ema == Some(false) {
        return "below_1h_ema50";
    }
    if !change.is_some_and(|pct| pct >= BTC_IMPULSE_RETURN_PCT) {
        return "range";
    }
    let last = btc_bars.len() - 1;
    let pullback = high_of(&btc_bars[last + 1 - BTC_RETURN_WINDOW..]) - btc_bars[last].close;
    let atr = atr_at(&true_ranges(btc_bars), last).unwrap_or(0.0);
    if pullback >= atr {
        "healthy_pullback_complete"
    } else {
        "impulse_up_no_first_pullback"
    }
}

/// Whether BTC's state blocks an alt long: a selloff, or not above its 1h EMA50.
pub fn btc_blocks_longs(state: &str) -> bool {
    matches!(state, "aggressive_selloff" | "below_1h_ema50")
}

/// The coin's 48-bar return minus BTC's: `outperforming` from +1 percentage point, `lagging` from
/// -1, else `neutral`.
pub fn coin_vs_btc_read(coin: &[Kline], btc: &[Kline]) -> &'static str {
    let returns = window_return_pct(coin, BTC_RETURN_WINDOW).zip(window_return_pct(btc, BTC_RETURN_WINDOW));
    match returns.map(|(coin, btc)| coin - btc) {
        Some(gap) if gap >= RS_THRESHOLD_PCT => "outperforming",
        Some(gap) if gap <= -RS_THRESHOLD_PCT => "lagging",
        _ => "neutral",
    }
}

/// The pivot `(H + L + C) / 3` of the last full week (Monday to Sunday, UTC). Without bars in that
/// week, it uses the last 168 setup bars.
pub(super) fn weekly_pivot(bars_4h: &[Kline], bars_setup: &[Kline]) -> f64 {
    let Some(last) = bars_setup.last().or(bars_4h.last()) else { return 0.0 };
    let since_monday = (last.time as i64 - FIRST_MONDAY_MS).rem_euclid(WEEK_MS);
    let week_start = last.time as i64 - since_monday;
    let last_week = |bars: &[Kline]| -> Vec<Kline> {
        let in_week = (week_start - WEEK_MS)..week_start;
        bars.iter().filter(|k| in_week.contains(&(k.time as i64))).copied().collect()
    };
    let mut week = last_week(bars_4h);
    if week.is_empty() {
        week = last_week(bars_setup);
    }
    if week.is_empty() {
        week = bars_setup[bars_setup.len().saturating_sub(168)..].to_vec();
    }
    week.last().map_or(0.0, |k| (high_of(&week) + low_of(&week) + k.close) / 3.0)
}

/// The session at a UTC time in ms: `asian` 00:00-07:00, `london` 07:00-13:00, `new_york`
/// 13:00-22:00, then `asian` again. A boundary belongs to the later session.
pub fn session_of_ms(ms: i64) -> &'static str {
    match ms.div_euclid(HOUR_MS).rem_euclid(24) {
        7..13 => "london",
        13..22 => "new_york",
        _ => "asian",
    }
}

/// `large_cap` for a listed coin, else `unknown`. Never guessed from a price or a name.
pub fn market_cap_tier(symbol: &str) -> &'static str {
    let symbol = symbol.trim().to_uppercase();
    let base = QUOTE_SUFFIXES
        .iter()
        .find_map(|quote| symbol.strip_suffix(quote).filter(|base| !base.is_empty()))
        .unwrap_or(&symbol);
    if LARGE_CAP_BASES.contains(&base) { "large_cap" } else { "unknown" }
}
