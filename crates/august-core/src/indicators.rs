//! Port of `src/services/trade/chartIndicators.ts` — the one indicator module
//! the chart renders from.
//!
//! Conventions, all pinned by the TS module:
//!
//!  - **Bar-aligned.** Every series has one entry per input bar, `None` before
//!    warm-up completes. No offset arrays.
//!  - **EMA seeds with the SMA of the first `period` values**, `k = 2/(period+1)`.
//!  - **RSI and ATR use Wilder smoothing**, seeded with the SMA of the first
//!    `period` changes / true ranges.
//!  - **Bollinger is SMA + population standard deviation.**
//!  - **Every value at bar i reads only bars <= i**; no lookahead.
//!  - **No NaN from degenerate lengths** — warm-up is `None`, never NaN.

/// One bar-aligned indicator line: `None` until warm-up completes.
pub type Series = Vec<Option<f64>>;

/// Bollinger Bands, bar-aligned.
#[derive(Debug, Clone, PartialEq)]
pub struct BollingerSeries {
    pub mid: Series,
    pub upper: Series,
    pub lower: Series,
}

/// MACD line, its signal line and the histogram, bar-aligned.
#[derive(Debug, Clone, PartialEq)]
pub struct MacdSeries {
    pub macd: Series,
    pub signal: Series,
    pub histogram: Series,
}

/// True Strength Index and its signal line, bar-aligned.
#[derive(Debug, Clone, PartialEq)]
pub struct TsiSeries {
    pub tsi: Series,
    pub signal: Series,
}

/// The candle VWAP reads: time in seconds, OHLC and an optional volume.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VwapCandle {
    pub time: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    /// A bar with no volume (or zero) cannot move a volume-weighted average:
    /// its own entry stays `None` and the cumulative carries through.
    pub volume: Option<f64>,
}

fn empty_series(len: usize) -> Series {
    vec![None; len]
}

/// `Math.max`, keeping NaN contagious as the JS one is.
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

/// SMA, bar-aligned: `None` until bar `period-1`.
pub fn sma_series(values: &[f64], period: usize) -> Series {
    let mut out = empty_series(values.len());
    if period == 0 {
        return out;
    }
    let mut sum = 0.0;
    for (i, value) in values.iter().enumerate() {
        sum += value;
        if i >= period {
            sum -= values[i - period];
        }
        if i + 1 >= period {
            out[i] = Some(sum / period as f64);
        }
    }
    out
}

/// EMA, bar-aligned: SMA seed of the first `period` values, `None` until
/// `period-1`.
pub fn ema_series(values: &[f64], period: usize) -> Series {
    let mut out = empty_series(values.len());
    if period == 0 || values.len() < period {
        return out;
    }
    let mut prev = 0.0;
    for value in &values[..period] {
        prev += value;
    }
    prev /= period as f64;
    out[period - 1] = Some(prev);
    let k = 2.0 / (period as f64 + 1.0);
    for i in period..values.len() {
        prev = values[i] * k + prev * (1.0 - k);
        out[i] = Some(prev);
    }
    out
}

/// RSI (Wilder), bar-aligned: `None` until bar `period`.
pub fn rsi_series(closes: &[f64], period: usize) -> Series {
    let mut out = empty_series(closes.len());
    if period == 0 || closes.len() <= period {
        return out;
    }
    let mut gain = 0.0;
    let mut loss = 0.0;
    for i in 1..=period {
        let delta = closes[i] - closes[i - 1];
        if delta >= 0.0 {
            gain += delta;
        } else {
            loss -= delta;
        }
    }
    let period_f = period as f64;
    gain /= period_f;
    loss /= period_f;
    out[period] = Some(if loss == 0.0 {
        100.0
    } else {
        100.0 - 100.0 / (1.0 + gain / loss)
    });
    for i in period + 1..closes.len() {
        let delta = closes[i] - closes[i - 1];
        gain = (gain * (period_f - 1.0) + js_max(delta, 0.0)) / period_f;
        loss = (loss * (period_f - 1.0) + js_max(-delta, 0.0)) / period_f;
        out[i] = Some(if loss == 0.0 {
            100.0
        } else {
            100.0 - 100.0 / (1.0 + gain / loss)
        });
    }
    out
}

/// ATR (Wilder), bar-aligned: `None` until bar `period`. Uses TRUE range.
pub fn atr_series(highs: &[f64], lows: &[f64], closes: &[f64], period: usize) -> Series {
    let mut out = empty_series(closes.len());
    if period == 0 || closes.len() <= period {
        return out;
    }
    let bar = |values: &[f64], i: usize| values.get(i).copied().unwrap_or(f64::NAN);
    let true_range = |i: usize| -> f64 {
        if i == 0 {
            return bar(highs, 0) - bar(lows, 0);
        }
        let previous_close = bar(closes, i - 1);
        let high = bar(highs, i);
        let low = bar(lows, i);
        js_max(js_max(high - low, (high - previous_close).abs()), (low - previous_close).abs())
    };
    let period_f = period as f64;
    let mut prev = 0.0;
    for i in 1..=period {
        prev += true_range(i);
    }
    prev /= period_f;
    out[period] = Some(prev);
    for (i, slot) in out.iter_mut().enumerate().skip(period + 1) {
        prev = (prev * (period_f - 1.0) + true_range(i)) / period_f;
        *slot = Some(prev);
    }
    out
}

/// ATR as a single last value — the legend's read.
pub fn atr_of(highs: &[f64], lows: &[f64], closes: &[f64], period: usize) -> Option<f64> {
    last_of(&atr_series(highs, lows, closes, period))
}

/// Bollinger Bands: SMA(period) ± mult × population SD, bar-aligned.
pub fn bollinger_series(closes: &[f64], period: usize, mult: f64) -> BollingerSeries {
    let mid = sma_series(closes, period);
    let mut upper = empty_series(closes.len());
    let mut lower = empty_series(closes.len());
    if period > 0 {
        for i in period - 1..closes.len() {
            let Some(centre) = mid[i] else { continue };
            let mut acc = 0.0;
            for close in &closes[i + 1 - period..=i] {
                acc += (close - centre).powi(2);
            }
            let sd = (acc / period as f64).sqrt();
            upper[i] = Some(centre + mult * sd);
            lower[i] = Some(centre - mult * sd);
        }
    }
    BollingerSeries { mid, upper, lower }
}

/// MACD(fast, slow, signal): EMA(fast) − EMA(slow), signal = EMA of that.
pub fn macd_series(closes: &[f64], fast: usize, slow: usize, signal: usize) -> MacdSeries {
    let fast_series = ema_series(closes, fast);
    let slow_series = ema_series(closes, slow);
    let macd: Series = closes
        .iter()
        .enumerate()
        .map(|(i, _)| match (fast_series[i], slow_series[i]) {
            (Some(f), Some(s)) => Some(f - s),
            _ => None,
        })
        .collect();
    // The signal is an EMA of the MACD line, seeded with the SMA of its first
    // `signal` values, so its first value lands at bar `slow - 1 + signal - 1`.
    let mut sig = empty_series(closes.len());
    if slow > 0 && signal > 0 {
        let first = slow - 1;
        if closes.len() >= first + signal {
            let mut prev = 0.0;
            for value in &macd[first..first + signal] {
                prev += value.unwrap_or(0.0);
            }
            prev /= signal as f64;
            sig[first + signal - 1] = Some(prev);
            let k = 2.0 / (signal as f64 + 1.0);
            for i in first + signal..closes.len() {
                prev = macd[i].unwrap_or(0.0) * k + prev * (1.0 - k);
                sig[i] = Some(prev);
            }
        }
    }
    let histogram: Series = closes
        .iter()
        .enumerate()
        .map(|(i, _)| match (macd[i], sig[i]) {
            (Some(m), Some(s)) => Some(m - s),
            _ => None,
        })
        .collect();
    MacdSeries {
        macd,
        signal: sig,
        histogram,
    }
}

/// EMA over a series that may start with `None`s: the seed is the SMA of the
/// first `period` NON-NULL values, so a composed study warms up after the
/// inner study, not from bar 0. An interior `None` reads as `0` in the
/// arithmetic, exactly as `series[i] as number` does in JS.
pub fn ema_from_series(series: &[Option<f64>], period: usize) -> Series {
    let mut out = empty_series(series.len());
    if period == 0 {
        return out;
    }
    let Some(first) = series.iter().position(|v| v.is_some()) else {
        return out;
    };
    if series.len() - first < period {
        return out;
    }
    let mut prev = 0.0;
    for value in &series[first..first + period] {
        prev += value.unwrap_or(0.0);
    }
    prev /= period as f64;
    out[first + period - 1] = Some(prev);
    let k = 2.0 / (period as f64 + 1.0);
    for i in first + period..series.len() {
        prev = series[i].unwrap_or(0.0) * k + prev * (1.0 - k);
        out[i] = Some(prev);
    }
    out
}

fn values_to_series(values: &[f64]) -> Series {
    values.iter().map(|v| Some(*v)).collect()
}

/// True Strength Index (OKX 25, 13, 13): double-smoothed momentum over
/// double-smoothed absolute momentum, plus its EMA signal.
pub fn tsi_series(closes: &[f64], long: usize, short: usize, signal: usize) -> TsiSeries {
    let momentum: Vec<f64> = closes
        .iter()
        .enumerate()
        .map(|(i, c)| if i == 0 { 0.0 } else { c - closes[i - 1] })
        .collect();
    let absolute: Vec<f64> = momentum.iter().map(|m| m.abs()).collect();
    let double_smooth = |values: &[f64]| {
        ema_from_series(
            &ema_from_series(&values_to_series(values), long),
            short,
        )
    };
    let smoothed = double_smooth(&momentum);
    let smoothed_abs = double_smooth(&absolute);
    let tsi: Series = closes
        .iter()
        .enumerate()
        .map(|(i, _)| match (smoothed[i], smoothed_abs[i]) {
            (Some(s), Some(a)) if a != 0.0 => Some(100.0 * (s / a)),
            _ => None,
        })
        .collect();
    let signal_line = ema_from_series(&tsi, signal);
    TsiSeries {
        tsi,
        signal: signal_line,
    }
}

/// Warm-up nulls dropped: the dense series a consumer indexes from its first
/// value.
pub fn dense_series(series: &[Option<f64>]) -> Vec<f64> {
    series.iter().filter_map(|v| *v).collect()
}

/// Bar-aligned with the warm-up kept as NaN: for consumers that compare
/// numerically.
pub fn nan_series(series: &[Option<f64>]) -> Vec<f64> {
    series.iter().map(|v| v.unwrap_or(f64::NAN)).collect()
}

/// The last non-null value of a series, or `None`. What a legend prints.
pub fn last_of(series: &[Option<f64>]) -> Option<f64> {
    series.iter().rev().find_map(|v| *v)
}

/// Per-bar VWAP, bar-aligned, in TWO anchor modes:
///
///  - `anchor_time` `None` — SESSION VWAP: the accumulation resets at every
///    UTC day boundary;
///  - `anchor_time` set — ANCHORED VWAP: every bar before the anchor is
///    `None`, and the accumulation starts at the anchor bar.
///
/// The cumulative is exact recursion: each bar's value is `cumPV / cumV`, so a
/// forming bar changes only its own entry.
pub fn vwap_series(candles: &[VwapCandle], anchor_time: Option<f64>) -> Series {
    const UTC_DAY_MS: f64 = 86_400_000.0;
    let mut out = empty_series(candles.len());
    let mut cum_pv = 0.0;
    let mut cum_v = 0.0;
    let mut current_day: Option<f64> = None;
    let mut anchored = anchor_time.is_none();
    for (i, candle) in candles.iter().enumerate() {
        match anchor_time {
            Some(anchor) => {
                if !anchored {
                    if candle.time < anchor {
                        continue;
                    }
                    anchored = true;
                }
            }
            None => {
                let day = (candle.time * 1000.0 / UTC_DAY_MS).floor();
                if current_day != Some(day) {
                    current_day = Some(day);
                    cum_pv = 0.0;
                    cum_v = 0.0;
                }
            }
        }
        let volume = match candle.volume {
            Some(v) if v.is_finite() && v > 0.0 => Some(v),
            _ => None,
        };
        let Some(volume) = volume else { continue };
        let typical = (candle.high + candle.low + candle.close) / 3.0;
        cum_pv += typical * volume;
        cum_v += volume;
        out[i] = if cum_v > 0.0 {
            Some(cum_pv / cum_v)
        } else {
            None
        };
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const FIXTURE: &str = include_str!("../tests/fixtures/indicators.json");

    fn cases() -> Vec<Value> {
        let parsed: Value = serde_json::from_str(FIXTURE).expect("indicators.json parses");
        parsed["cases"].as_array().expect("cases array").clone()
    }

    fn f64_list(v: &Value) -> Vec<f64> {
        v.as_array()
            .expect("number array")
            .iter()
            .map(|n| n.as_f64().expect("number"))
            .collect()
    }

    fn compare_series(actual: &[Option<f64>], expected: &Value, label: &str) {
        let expected = expected.as_array().expect("series array");
        assert_eq!(expected.len(), actual.len(), "{label}: length");
        for (i, (got, want)) in actual.iter().zip(expected).enumerate() {
            if want.is_null() {
                assert!(got.is_none(), "{label}[{i}]: expected null, got {got:?}");
                continue;
            }
            let want = want.as_f64().expect("number");
            let got = got.unwrap_or_else(|| panic!("{label}[{i}]: expected {want}, got null"));
            let tolerance = 1e-9 * want.abs().max(1.0);
            assert!(
                (got - want).abs() <= tolerance,
                "{label}[{i}]: expected {want:?}, got {got:?}"
            );
        }
    }

    fn vwap_candles(input: &Value) -> Vec<VwapCandle> {
        input["candles"]
            .as_array()
            .expect("candles")
            .iter()
            .map(|c| VwapCandle {
                time: c["time"].as_f64().unwrap(),
                high: c["high"].as_f64().unwrap(),
                low: c["low"].as_f64().unwrap(),
                close: c["close"].as_f64().unwrap(),
                volume: c["volume"].as_f64(),
            })
            .collect()
    }

    #[test]
    fn indicator_fixture_parity() {
        for case in cases() {
            let name = case["name"].as_str().expect("case name");
            let input = &case["input"];
            let expected = &case["expected"];
            match name {
                "sma-warmup" => {
                    let values = f64_list(&input["values"]);
                    let period = input["period"].as_u64().unwrap() as usize;
                    compare_series(&sma_series(&values, period), expected, name);
                }
                "ema-seed" => {
                    let values = f64_list(&input["values"]);
                    let period = input["period"].as_u64().unwrap() as usize;
                    compare_series(&ema_series(&values, period), expected, name);
                }
                "rsi-wilder" => {
                    let closes = f64_list(&input["closes"]);
                    let period = input["period"].as_u64().unwrap() as usize;
                    compare_series(&rsi_series(&closes, period), expected, name);
                }
                "atr-wilder" => {
                    let highs = f64_list(&input["highs"]);
                    let lows = f64_list(&input["lows"]);
                    let closes = f64_list(&input["closes"]);
                    let period = input["period"].as_u64().unwrap() as usize;
                    compare_series(&atr_series(&highs, &lows, &closes, period), expected, name);
                }
                "bollinger" => {
                    let closes = f64_list(&input["closes"]);
                    let period = input["period"].as_u64().unwrap() as usize;
                    let mult = input["mult"].as_f64().unwrap();
                    let actual = bollinger_series(&closes, period, mult);
                    compare_series(&actual.mid, &expected["mid"], "bollinger.mid");
                    compare_series(&actual.upper, &expected["upper"], "bollinger.upper");
                    compare_series(&actual.lower, &expected["lower"], "bollinger.lower");
                }
                "macd" => {
                    let closes = f64_list(&input["closes"]);
                    let actual = macd_series(&closes, 12, 26, 9);
                    compare_series(&actual.macd, &expected["macd"], "macd.macd");
                    compare_series(&actual.signal, &expected["signal"], "macd.signal");
                    compare_series(&actual.histogram, &expected["histogram"], "macd.histogram");
                }
                "tsi" => {
                    let closes = f64_list(&input["closes"]);
                    let actual = tsi_series(&closes, 25, 13, 13);
                    compare_series(&actual.tsi, &expected["tsi"], "tsi.tsi");
                    compare_series(&actual.signal, &expected["signal"], "tsi.signal");
                }
                "vwap-session-utc" => {
                    let candles = vwap_candles(input);
                    compare_series(&vwap_series(&candles, None), expected, name);
                }
                "vwap-anchored" => {
                    let candles = vwap_candles(input);
                    let anchor = input["anchorTime"].as_f64();
                    compare_series(&vwap_series(&candles, anchor), expected, name);
                }
                // Handled by the ta module.
                "stc-is-a-real-oscillator"
                | "dema-warmup-zero"
                | "tema-warmup-zero"
                | "zigzag-flat"
                | "zigzag-turns"
                | "supertrend-falling"
                | "pivots"
                | "pivots-daily"
                | "dpo"
                | "historical-volatility-hourly" => {}
                other => panic!("unhandled fixture case {other}"),
            }
        }
    }

    #[test]
    fn zero_period_returns_all_nulls() {
        assert!(sma_series(&[1.0, 2.0], 0).iter().all(Option::is_none));
        assert!(ema_series(&[1.0, 2.0], 0).iter().all(Option::is_none));
        assert!(rsi_series(&[1.0, 2.0, 3.0], 0).iter().all(Option::is_none));
        assert!(
            atr_series(&[2.0, 3.0], &[1.0, 1.0], &[1.5, 2.5], 0)
                .iter()
                .all(Option::is_none)
        );
        let bollinger = bollinger_series(&[1.0, 2.0], 0, 2.0);
        assert!(bollinger.mid.iter().all(Option::is_none));
        assert!(bollinger.upper.iter().all(Option::is_none));
        let macd = macd_series(&[1.0, 2.0, 3.0], 0, 0, 0);
        assert!(macd.macd.iter().all(Option::is_none));
        assert!(macd.signal.iter().all(Option::is_none));
        assert!(tsi_series(&[1.0, 2.0], 0, 0, 0).tsi.iter().all(Option::is_none));
        assert!(ema_from_series(&[Some(1.0), Some(2.0)], 0)
            .iter()
            .all(Option::is_none));
    }

    #[test]
    fn insufficient_length_returns_all_nulls() {
        assert!(ema_series(&[1.0, 2.0], 5).iter().all(Option::is_none));
        // RSI needs MORE than `period` bars (it consumes `period` changes).
        assert!(rsi_series(&[1.0, 2.0, 3.0], 3).iter().all(Option::is_none));
        assert!(atr_series(&[1.0; 4], &[1.0; 4], &[1.0; 4], 4)
            .iter()
            .all(Option::is_none));
        assert_eq!(atr_of(&[1.0; 4], &[1.0; 4], &[1.0; 4], 4), None);
        assert!(ema_from_series(&[Some(1.0), Some(2.0)], 3)
            .iter()
            .all(Option::is_none));
    }

    #[test]
    fn flat_series_warm_up_then_hold() {
        let values = [5.0; 6];
        let sma = sma_series(&values, 3);
        assert_eq!(sma, vec![None, None, Some(5.0), Some(5.0), Some(5.0), Some(5.0)]);
        let ema = ema_series(&values, 3);
        assert_eq!(ema, vec![None, None, Some(5.0), Some(5.0), Some(5.0), Some(5.0)]);
    }

    #[test]
    fn rsi_flat_and_rising_guards() {
        // Flat closes: no losses, so RSI pins at 100 after warm-up.
        let rsi = rsi_series(&[5.0; 16], 14);
        assert_eq!(rsi[14], Some(100.0));
        // Strictly rising: also pinned at 100.
        let rising: Vec<f64> = (0..16).map(|i| i as f64).collect();
        assert_eq!(rsi_series(&rising, 14)[15], Some(100.0));
    }

    #[test]
    fn mismatched_slices_do_not_panic() {
        let atr = atr_series(&[2.0], &[1.0], &[1.0; 20], 14);
        assert_eq!(atr.len(), 20);
        assert!(atr[14].is_some());
    }

    #[test]
    fn series_helpers_round_trip() {
        let series = vec![None, Some(1.0), None, Some(2.0)];
        assert_eq!(dense_series(&series), vec![1.0, 2.0]);
        assert_eq!(last_of(&series), Some(2.0));
        assert_eq!(last_of(&[None, None]), None);
        let nan = nan_series(&series);
        assert!(nan[0].is_nan());
        assert_eq!(nan[1], 1.0);
    }

    #[test]
    fn vwap_zero_volume_bar_is_carried_not_averaged() {
        let candles = vec![
            VwapCandle { time: 0.0, high: 101.0, low: 99.0, close: 100.0, volume: Some(2.0) },
            VwapCandle { time: 1.0, high: 103.0, low: 101.0, close: 102.0, volume: Some(0.0) },
            VwapCandle { time: 2.0, high: 104.0, low: 100.0, close: 102.0, volume: Some(f64::NAN) },
            VwapCandle { time: 3.0, high: 105.0, low: 101.0, close: 103.0, volume: Some(2.0) },
        ];
        assert_eq!(
            vwap_series(&candles, None),
            vec![Some(100.0), None, None, Some(101.5)]
        );
    }
}
