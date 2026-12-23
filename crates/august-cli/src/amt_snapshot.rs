//! Live and offline wiring for the deterministic AMT auction snapshot
//! (`august-cli quant amt-snapshot`, `august_offline_amt_snapshot`).
//!
//! The pure rule engine is `august_core::amt`. This module only fetches the
//! closed candles (SYMBOL and BTCUSDT at the setup TF, the trigger TF and 4h)
//! through `august_runtime::market_fetch`, drops the still-open last bar, and
//! hands the series to `august_core::amt::detect`.
//!
//! Already-fetched candle JSON goes through `quant_wire::amt_snapshot_from_candles`,
//! the adapter the desktop app shares.

use serde_json::Value;

use august_core::amt::{self, AmtInput, StreakState};
use august_core::market::Kline;
use august_runtime::{market_fetch, quant_wire};

/// Default number of candles fetched per timeframe. The detector needs 50
/// closed setup bars for the value area; 500 half-hour bars also give the 1h
/// EMA50 BTC filter 250 hours to forget its seed, as in the backtest. (ATR and BTC
/// return windows need far less.)
pub const DEFAULT_BARS: usize = 500;
pub const DEFAULT_TF_SETUP: &str = "30m";
pub const DEFAULT_TF_TRIGGER: &str = "15m";
pub const DEFAULT_TF_HIGHER: &str = "4h";
pub const BTC_SYMBOL: &str = "BTCUSDT";

/// The wall clock in unix milliseconds: the as-of time of a live read.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// Drop the last bar of a list: the still-open bar the exchange returns last.
/// Used by the live fetch, where the forming candle is always the final row.
pub fn drop_open_last(mut bars: Vec<Kline>) -> Vec<Kline> {
    bars.pop();
    bars
}

/// Hours of BTC a 1h EMA50 needs to forget its seed.
const BTC_TREND_HOURS: i64 = 125;

/// How many BTC trigger bars to read. BTC's 1h trend comes from the setup
/// series, or from the trigger series when the setup bars are longer than 1h:
/// 500 five-minute bars are only 41 hours, too few for the EMA.
/// (TypeScript twin: `amtSnapshotTool.ts`.)
fn btc_trigger_bars(tf_setup: &str, tf_trigger: &str) -> usize {
    const HOUR_MS: i64 = 3_600_000;
    match (amt::timeframe_ms(tf_setup), amt::timeframe_ms(tf_trigger)) {
        (Some(setup), Some(trigger)) if setup > HOUR_MS && trigger > 0 => {
            let needed = (BTC_TREND_HOURS * HOUR_MS + trigger - 1) / trigger;
            (needed as usize).clamp(DEFAULT_BARS, market_fetch::MAX_BARS)
        }
        _ => DEFAULT_BARS,
    }
}

/// Fetch one symbol's series for the three timeframes and drop the still-open
/// last bar of each (the exchange returns the forming candle last).
fn fetch_series(symbol: &str, tf_setup: &str, tf_trigger: &str, trigger_bars: usize) -> Result<(Vec<Kline>, Vec<Kline>, Vec<Kline>), String> {
    let pull = |tf: &str, bars: usize| -> Result<Vec<Kline>, String> {
        let fetched = market_fetch::fetch_public_market_blocking(symbol, tf, bars)?;
        let candles = fetched.get("candles").ok_or_else(|| format!("{symbol} {tf}: live market fetch returned no candles"))?;
        let bars = quant_wire::klines(candles.clone())?;
        Ok(drop_open_last(bars))
    };
    let setup = pull(tf_setup, DEFAULT_BARS)?;
    let trigger = pull(tf_trigger, trigger_bars)?;
    let higher = pull(DEFAULT_TF_HIGHER, DEFAULT_BARS)?;
    Ok((setup, trigger, higher))
}

/// Live snapshot: fetch SYMBOL and BTCUSDT klines for the setup TF, the
/// trigger TF and 4h, drop the still-open last bar of each, and run the core
/// detector. Returns the snapshot JSON object (with `ok: true`).
pub fn snapshot_live(symbol: &str, tf_setup: &str, tf_trigger: &str, streak: StreakState) -> Result<Value, String> {
    let symbol = market_fetch::validate_symbol(symbol)?;
    let tf_setup = market_fetch::validate_interval(tf_setup)?.to_string();
    let tf_trigger = market_fetch::validate_interval(tf_trigger)?.to_string();
    market_fetch::validate_interval(DEFAULT_TF_HIGHER)?;

    let btc_bars = btc_trigger_bars(&tf_setup, &tf_trigger);
    let own_bars = if symbol == BTC_SYMBOL { btc_bars } else { DEFAULT_BARS };
    let (setup, trigger, higher) = fetch_series(&symbol, &tf_setup, &tf_trigger, own_bars)?;
    let btc = if symbol == BTC_SYMBOL {
        (setup.clone(), trigger.clone(), higher.clone())
    } else {
        fetch_series(BTC_SYMBOL, &tf_setup, &tf_trigger, btc_bars)?
    };

    let mut input = AmtInput::new(symbol.as_str(), setup, trigger, higher)
        .with_btc(btc.0, btc.1, btc.2)
        .with_streak(streak.consecutive_wins, streak.consecutive_losses)
        .with_asof(now_ms());
    input.tf_setup = tf_setup;
    input.tf_trigger = tf_trigger;
    let snapshot = amt::detect(&input)?;
    quant_wire::amt_snapshot_json(&snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_4h_setup_reads_enough_btc_trigger_bars_for_the_1h_trend() {
        for (setup, trigger, bars) in [("4h", "5m", 1500), ("4h", "15m", 500), ("4h", "1h", 500), ("30m", "5m", 500), ("1h", "5m", 500)] {
            assert_eq!(btc_trigger_bars(setup, trigger), bars, "{setup}/{trigger}");
        }
        // What is left after the open bar is dropped still fills the EMA from whole hours.
        let five_minutes = 300_000_i64;
        let series = |n: usize| -> Vec<Kline> {
            (0..n).map(|i| Kline { time: (i as i64 * five_minutes) as f64, open: 1.0, high: 1.0, low: 1.0, close: 1.0 + i as f64, volume: 1.0, taker_buy_volume: None }).collect()
        };
        assert_eq!(amt::btc_above_1h_ema(&series(499), five_minutes), None, "the old 500 bars could not say");
        assert_eq!(amt::btc_above_1h_ema(&series(1499), five_minutes), Some(true));
    }
    use serde_json::json;

    fn candle(i: i64, o: f64, h: f64, l: f64, c: f64, v: f64, tb: Option<f64>) -> Value {
        let mut obj = json!({ "time": 1_700_000_000 + i * 1800, "open": o, "high": h, "low": l, "close": c, "volume": v });
        if let Some(tb) = tb {
            obj["takerBuyVolume"] = json!(tb);
        }
        obj
    }

    #[test]
    fn klines_from_json_reads_taker_buy_volume_and_keeps_missing_as_none() {
        let raw = json!([candle(0, 100.0, 101.0, 99.0, 100.5, 10.0, Some(6.0)), candle(1, 100.0, 101.0, 99.0, 100.5, 10.0, None)]);
        let bars = quant_wire::klines(raw.clone()).expect("klines");
        assert_eq!(bars.len(), 2);
        assert_eq!(bars[0].taker_buy_volume, Some(6.0));
        assert_eq!(bars[1].taker_buy_volume, None);
        assert!(quant_wire::klines(json!({})).is_err());
        assert!(quant_wire::klines(json!([{ "open": 1.0 }])).is_err());
    }

    #[test]
    fn drop_open_last_removes_exactly_the_last_bar() {
        let raw = json!([candle(0, 100.0, 101.0, 99.0, 100.5, 10.0, Some(5.0)), candle(1, 100.0, 101.0, 99.0, 100.5, 10.0, Some(5.0))]);
        let bars = quant_wire::klines(raw.clone()).expect("klines");
        assert_eq!(drop_open_last(bars).len(), 1);
        let one = quant_wire::klines(json!([candle(0, 100.0, 101.0, 99.0, 100.5, 10.0, Some(5.0))])).expect("klines");
        assert!(drop_open_last(one).is_empty());
    }

    #[test]
    fn snapshot_from_candles_runs_the_detector_end_to_end() {
        let setup: Vec<Value> = (0..50)
            .map(|i| {
                if i < 49 {
                    candle(i, 100.0, 100.5, 99.5, 100.0, 100.0, Some(50.0))
                } else {
                    candle(i, 98.1, 98.5, 98.1, 98.3, 10.0, Some(9.0))
                }
            })
            .collect();
        let candles = json!({ "setup": setup });
        let snap = quant_wire::amt_snapshot_from_candles("SOLUSDT", "30m", "15m", StreakState::default(), candles, None).expect("snapshot");
        assert_eq!(snap.asset, "SOLUSDT");
        assert_eq!(snap.zone, "discount");
        assert_eq!(snap.vsa_tier, "low");
        assert_eq!(snap.effort_result, "exhaustion");
        assert!(snap.entry_gate_step1_anomaly);
        assert!(!snap.entry_gate_step2_confirm, "no trigger series");
        assert_eq!(snap.action, "WATCH");
        assert_eq!(snap.timeframe_pair, "30m_setup_15m_trigger");
        for feed in amt::MISSING_FEEDS_ALWAYS {
            assert!(snap.missing_feeds.iter().any(|f| f == feed), "{feed}");
        }
        let json = quant_wire::amt_snapshot_json(&snap).expect("json");
        assert_eq!(json["ok"], true);
        assert!(json["btc_dominance_pct"].is_null());
        assert!(json["liquidation_imbalance"].is_null());
    }

    #[test]
    fn snapshot_from_candles_requires_the_setup_series() {
        let err = quant_wire::amt_snapshot_from_candles("SOLUSDT", "30m", "15m", StreakState::default(), json!({}), None)
            .expect_err("no setup series");
        assert!(err.contains("setup"), "{err}");
        let err = quant_wire::amt_snapshot_from_candles("SOLUSDT", "30m", "15m", StreakState::default(), json!({ "setup": "nope" }), None)
            .expect_err("bad setup series");
        assert!(err.contains("setup"), "{err}");
    }

    #[test]
    fn streak_counts_reach_the_action() {
        let setup: Vec<Value> = (0..50)
            .map(|i| candle(i, 100.0, 100.5, 99.5, 100.0, 100.0, Some(50.0)))
            .collect();
        let candles = json!({ "setup": setup });
        let streak = StreakState { consecutive_wins: 0, consecutive_losses: 3 };
        let snap = quant_wire::amt_snapshot_from_candles("SOLUSDT", "30m", "15m", streak, candles, None).expect("snapshot");
        assert_eq!(snap.action, "PAUSE_TRADING");
        assert_eq!(snap.streak_state.consecutive_losses, 3);
    }
}
