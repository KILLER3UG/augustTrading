//! Port of `src/services/analysis/taLibrary.ts` — the indicator studies the
//! chart-indicator module does not own.
//!
//! Design rules carried over from the TS module:
//!
//!  - **Pure.** Every study is `compute(bars, inputs)` over an OHLCV slice
//!    with no chart, no UI and no I/O.
//!  - **Last value, not a series.** A study answers "what is Aroon on this
//!    tape", never a thousand values a reader will not use.
//!  - **Never throw, never NaN out.** Degenerate input (too few bars, a flat
//!    window) returns a zeroed/flagged result.
//!
//! Optional TS arguments (periods, multipliers, sources) are explicit Rust
//! parameters; the defaults are named in each doc comment.

use crate::indicators::{atr_series, ema_from_series, macd_series, nan_series, sma_series};

/// One OHLCV bar.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Kline {
    pub time: f64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: f64,
}

/// The per-bar value a study reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TaSource {
    Open,
    High,
    Low,
    /// `(high + low) / 2`
    Hl2,
    /// `(high + low + close) / 3`
    Hlc3,
    /// `(open + high + low + close) / 4`
    Ohlc4,
    /// `(high + low + close + close) / 4`
    Hlcc4,
    /// The default source.
    #[default]
    Close,
}

/// Resolve a source to a per-bar number.
pub fn resolve_source(bars: &[Kline], source: TaSource) -> Vec<f64> {
    bars.iter()
        .map(|b| match source {
            TaSource::Open => b.open,
            TaSource::High => b.high,
            TaSource::Low => b.low,
            TaSource::Hl2 => (b.high + b.low) / 2.0,
            TaSource::Hlc3 => (b.high + b.low + b.close) / 3.0,
            TaSource::Ohlc4 => (b.open + b.high + b.low + b.close) / 4.0,
            TaSource::Hlcc4 => (b.high + b.low + b.close + b.close) / 4.0,
            TaSource::Close => b.close,
        })
        .collect()
}

/// `Number.isFinite`.
pub fn is_num(n: f64) -> bool {
    n.is_finite()
}

/// The last element, or `fallback` when empty.
pub fn last<T: Copy>(arr: &[T], fallback: T) -> T {
    arr.last().copied().unwrap_or(fallback)
}

// ── primitives ────────────────────────────────────────────────────────────
// The series arithmetic is the chart module's (`indicators`, O-164): the
// studies keep the NaN-padded, bar-aligned shape they index, and get it by
// wrapping the chart's series, never by re-deriving it.

/// SMA, NaN until the window fills: `indicators` › [`sma_series`] (period 0
/// reads all-NaN, as the TS wrapper does).
pub fn sma_of(values: &[f64], period: usize) -> Vec<f64> {
    nan_series(&sma_series(values, period))
}

/// EMA seeded like the chart: the SMA of the first `period` finite values,
/// NaN before it. Delegates to the one implementation
/// (`indicators` › [`ema_from_series`]), which skips a leading warm-up, so an
/// EMA of an EMA (DEMA, TEMA, TSI) warms up after its inner pass.
pub fn ema_of(values: &[f64], period: usize) -> Vec<f64> {
    let series: Vec<Option<f64>> = values
        .iter()
        .map(|v| if v.is_finite() { Some(*v) } else { None })
        .collect();
    ema_from_series(&series, period)
        .into_iter()
        .map(|v| v.unwrap_or(f64::NAN))
        .collect()
}

/// The last finite value, or `fallback` (a warming-up study reads as such).
pub fn last_finite(arr: &[f64], fallback: f64) -> f64 {
    arr.iter()
        .rev()
        .find(|v| v.is_finite())
        .copied()
        .unwrap_or(fallback)
}

/// Weighted MA of the last `period` values, newest weighted heaviest.
pub fn wma_of(values: &[f64], period: usize) -> f64 {
    if period == 0 || values.len() < period {
        return 0.0;
    }
    let mut sum = 0.0;
    for i in 0..period {
        let value = values[values.len() - period + i];
        if !is_num(value) {
            return 0.0;
        }
        sum += value * (i as f64 + 1.0);
    }
    sum / ((period as f64 * (period as f64 + 1.0)) / 2.0)
}

/// Wilder ATR, NaN until bar `period`: `indicators` › [`atr_series`] (true
/// range, seeded with the mean of TR[1..period]) — the ATR the chart draws.
fn atr_of_bars(bars: &[Kline], period: usize) -> Vec<f64> {
    let highs: Vec<f64> = bars.iter().map(|b| b.high).collect();
    let lows: Vec<f64> = bars.iter().map(|b| b.low).collect();
    let closes: Vec<f64> = bars.iter().map(|b| b.close).collect();
    nan_series(&atr_series(&highs, &lows, &closes, period))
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

/// `Math.max(lo, Math.min(hi, n))`; NaN passes through.
fn clamp(n: f64, lo: f64, hi: f64) -> f64 {
    if n < lo {
        lo
    } else if n > hi {
        hi
    } else {
        n
    }
}

/// `Math.round`: half-way values go toward positive infinity.
fn js_round(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    let floor = x.floor();
    if x - floor < 0.5 {
        floor
    } else {
        floor + 1.0
    }
}

/// Round to `dp` decimals, returning `0` for a non-finite input.
fn rounded(n: f64, dp: u32) -> f64 {
    if is_num(n) {
        let factor = 10f64.powi(dp as i32);
        js_round(n * factor) / factor
    } else {
        0.0
    }
}

// ── averages ──────────────────────────────────────────────────────────────

/// Double exponential MA (period default 20, source default close).
pub fn dema(bars: &[Kline], period: usize, source: TaSource) -> f64 {
    let v = resolve_source(bars, source);
    let e1 = last_finite(&ema_of(&v, period), f64::NAN);
    let e2 = last_finite(&ema_of(&ema_of(&v, period), period), f64::NAN);
    if e1.is_finite() && e2.is_finite() {
        rounded(2.0 * e1 - e2, 4)
    } else {
        0.0
    }
}

/// Triple exponential MA (period default 20, source default close).
pub fn tema(bars: &[Kline], period: usize, source: TaSource) -> f64 {
    let v = resolve_source(bars, source);
    let s1 = ema_of(&v, period);
    let s2 = ema_of(&s1, period);
    let e1 = last_finite(&s1, f64::NAN);
    let e2 = last_finite(&s2, f64::NAN);
    let e3 = last_finite(&ema_of(&s2, period), f64::NAN);
    if e1.is_finite() && e2.is_finite() && e3.is_finite() {
        rounded(3.0 * e1 - 3.0 * e2 + e3, 4)
    } else {
        0.0
    }
}

// ── bands & channels ──────────────────────────────────────────────────────

/// Which way a trend study points.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrendDirection {
    Up,
    Down,
}

/// SuperTrend's line and direction.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SuperTrendResult {
    pub line: f64,
    pub direction: TrendDirection,
}

/// SuperTrend — ATR-banded trend flipper (period default 10, multiplier 3).
///
/// The bands ratchet: a band only tightens while its trend holds.
pub fn super_trend(bars: &[Kline], period: usize, multiplier: f64) -> SuperTrendResult {
    if bars.len() < period.saturating_add(1) {
        return SuperTrendResult {
            line: 0.0,
            direction: TrendDirection::Up,
        };
    }
    let atr = atr_of_bars(bars, period);
    let hl2: Vec<f64> = bars.iter().map(|b| (b.high + b.low) / 2.0).collect();
    let mut upper = f64::INFINITY;
    let mut lower = f64::NEG_INFINITY;
    let mut direction = TrendDirection::Up;
    let mut line = hl2.first().copied().unwrap_or(0.0);
    for (i, bar) in bars.iter().enumerate() {
        let a = atr[i];
        if !is_num(a) {
            line = hl2[i];
            continue;
        }
        let basic_upper = hl2[i] + multiplier * a;
        let basic_lower = hl2[i] - multiplier * a;
        upper = if direction == TrendDirection::Down {
            upper.min(basic_upper)
        } else {
            basic_upper
        };
        lower = if direction == TrendDirection::Up {
            lower.max(basic_lower)
        } else {
            basic_lower
        };
        let close = bar.close;
        if close > upper {
            direction = TrendDirection::Up;
        } else if close < lower {
            direction = TrendDirection::Down;
        }
        line = if direction == TrendDirection::Up {
            lower
        } else {
            upper
        };
    }
    SuperTrendResult {
        line: rounded(line, 4),
        direction,
    }
}

// ── oscillators ──────────────────────────────────────────────────────────

/// Schaff Trend Cycle (length default 10, fast 23, slow 50), rounded to 3
/// decimals. The stochastic pass maps each smoothed value into `0..=100`
/// against the TRUE rolling window extremes.
pub fn schaff_trend_cycle(bars: &[Kline], length: usize, fast: usize, slow: usize) -> f64 {
    let v = resolve_source(bars, TaSource::Close);
    // The chart's MACD line (`indicators` › [`macd_series`], NaN while
    // warming up) — it was an EMA re-run over every prefix, O(n²), with the
    // same values on finite closes.
    let macd_line: Vec<f64> = nan_series(&macd_series(&v, fast, slow, 9).macd);
    let smooth = |arr: &[f64], p: usize| -> Vec<f64> {
        if p == 0 {
            return vec![0.0; arr.len()];
        }
        let high: Vec<f64> = (0..arr.len())
            .map(|i| {
                if i + 1 < p {
                    f64::NAN
                } else {
                    js_max_slice(&arr[i + 1 - p..=i])
                }
            })
            .collect();
        let low: Vec<f64> = (0..arr.len())
            .map(|i| {
                if i + 1 < p {
                    f64::NAN
                } else {
                    js_min_slice(&arr[i + 1 - p..=i])
                }
            })
            .collect();
        arr.iter()
            .enumerate()
            .map(|(i, x)| {
                if !is_num(high[i]) || !is_num(low[i]) {
                    return 0.0;
                }
                let range = high[i] - low[i];
                if range == 0.0 {
                    0.0
                } else {
                    clamp(100.0 * (x - low[i]) / range, 0.0, 100.0)
                }
            })
            .collect()
    };
    let first = smooth(&smooth(&macd_line, length), length);
    let second = smooth(&first, length);
    rounded(last(&second, 0.0), 3)
}

/// `Math.max(...xs)`; NaN contagious, empty slice `-Infinity`.
fn js_max_slice(xs: &[f64]) -> f64 {
    xs.iter().fold(f64::NEG_INFINITY, |acc, &x| js_max(acc, x))
}

/// `Math.min(...xs)`; NaN contagious, empty slice `Infinity`.
fn js_min_slice(xs: &[f64]) -> f64 {
    xs.iter().fold(f64::INFINITY, |acc, &x| {
        if acc.is_nan() || x.is_nan() {
            f64::NAN
        } else if x < acc {
            x
        } else {
            acc
        }
    })
}

/// Detrended Price Oscillator (period default 21, source default close),
/// rounded to 4 decimals. Displaces the price back by `period/2 + 1` bars.
pub fn dpo(bars: &[Kline], period: usize, source: TaSource) -> f64 {
    let v = resolve_source(bars, source);
    if v.len() < period.saturating_add(1) {
        return 0.0;
    }
    let sma = last(&sma_of(&v, period), 0.0);
    let index = v.len() as isize - 1 - (period as isize / 2 + 1);
    if index < 0 {
        return 0.0;
    }
    let displaced = v[index as usize];
    if !is_num(displaced) {
        return 0.0;
    }
    rounded(displaced - sma, 4)
}

// ── volatility ───────────────────────────────────────────────────────────

/// Historical volatility (period default 20, annualised by default against
/// 365 periods/year): the population stdev of log returns, in percent,
/// rounded to 3 decimals.
pub fn historical_volatility(
    bars: &[Kline],
    period: usize,
    annualize: bool,
    periods_per_year: f64,
) -> f64 {
    if bars.len() < period.saturating_add(1) {
        return 0.0;
    }
    let mut returns = Vec::new();
    for i in bars.len() - period..bars.len() {
        if bars[i - 1].close > 0.0 {
            returns.push((bars[i].close / bars[i - 1].close).ln());
        }
    }
    if returns.len() < 2 {
        return 0.0;
    }
    let mean = returns.iter().sum::<f64>() / returns.len() as f64;
    let sd = (returns
        .iter()
        .map(|r| (r - mean).powi(2))
        .sum::<f64>()
        / returns.len() as f64)
        .sqrt();
    rounded(
        (if annualize { sd * periods_per_year.sqrt() } else { sd }) * 100.0,
        3,
    )
}

// ── overlays ─────────────────────────────────────────────────────────────

// -- the one pivot definition (O-168 D8): port of taLibrary › pivotSession,
// classicPivotLevels and pivotPoints. The anchor is the previous completed UTC
// day; a window with no day boundary folds every completed bar into one
// pseudo-session and says so (`TfRelative`).

const MS_PER_DAY: f64 = 86_400_000.0;

/// A kline timestamp in milliseconds (seconds are scaled); NaN when unusable.
fn to_ms(t: f64) -> f64 {
    if !t.is_finite() || t <= 0.0 {
        f64::NAN
    } else if t < 1e12 {
        t * 1000.0
    } else {
        t
    }
}

/// UTC day index of a kline (NaN when its timestamp is unusable).
fn utc_day_index(k: &Kline) -> f64 {
    let ms = to_ms(k.time);
    if ms.is_nan() {
        f64::NAN
    } else {
        (ms / MS_PER_DAY).floor()
    }
}

/// Which session the pivots are anchored on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PivotScope {
    /// The previous completed UTC day of the window.
    Daily,
    /// No day boundary in the window: every completed bar, not a daily level.
    #[default]
    TfRelative,
}

/// The session a pivot is anchored on: (high, low, close, scope).
pub fn pivot_session(bars: &[Kline]) -> Option<(f64, f64, f64, PivotScope)> {
    let last = bars.last()?;
    let aggregate = |set: &[&Kline]| {
        let high = set.iter().map(|b| b.high).fold(f64::NEG_INFINITY, f64::max);
        let low = set.iter().map(|b| b.low).fold(f64::INFINITY, f64::min);
        (high, low, set[set.len() - 1].close)
    };
    let usable = bars.iter().all(|b| !utc_day_index(b).is_nan());
    if usable {
        let last_day = utc_day_index(last);
        let target = bars
            .iter()
            .map(utc_day_index)
            .filter(|d| *d < last_day)
            .fold(f64::NEG_INFINITY, f64::max);
        if target.is_finite() {
            let day: Vec<&Kline> = bars.iter().filter(|b| utc_day_index(b) == target).collect();
            let (h, l, c) = aggregate(&day);
            return Some((h, l, c, PivotScope::Daily));
        }
    }
    let completed: Vec<&Kline> = if bars.len() > 1 {
        bars[..bars.len() - 1].iter().collect()
    } else {
        bars.iter().collect()
    };
    let (h, l, c) = aggregate(&completed);
    Some((h, l, c, PivotScope::TfRelative))
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct PivotResult {
    pub pp: f64,
    pub r1: f64,
    pub r2: f64,
    pub r3: f64,
    pub s1: f64,
    pub s2: f64,
    pub s3: f64,
    pub scope: PivotScope,
}

/// Classic floor pivots, rounded to 4 decimals: R3 = H + 2(PP − L),
/// S3 = L − 2(H − PP). An empty tape returns zeros.
pub fn pivot_points(bars: &[Kline]) -> PivotResult {
    let Some((high, low, close, scope)) = pivot_session(bars) else {
        return PivotResult::default();
    };
    let pp = (high + low + close) / 3.0;
    let range = high - low;
    PivotResult {
        pp: rounded(pp, 4),
        r1: rounded(2.0 * pp - low, 4),
        r2: rounded(pp + range, 4),
        r3: rounded(high + 2.0 * (pp - low), 4),
        s1: rounded(2.0 * pp - high, 4),
        s2: rounded(pp - range, 4),
        s3: rounded(low - 2.0 * (high - pp), 4),
        scope,
    }
}

/// Which extreme a swing point is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwingLabel {
    High,
    Low,
}

/// One swing point. `index` is `i64` because the TS sentinel for an empty
/// tape is `-1`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ZigzagPoint {
    pub index: i64,
    pub price: f64,
}

/// ZigZag's last swing point.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ZigzagResult {
    pub point: ZigzagPoint,
    pub label: SwingLabel,
    pub confirmed: bool,
}

/// ZigZag — the last swing point at least `deviation` percent away
/// (deviation default 5). On a series that never reverses, `confirmed` is
/// false rather than inventing a pivot.
pub fn zigzag(bars: &[Kline], deviation: f64) -> ZigzagResult {
    if bars.len() < 3 {
        return ZigzagResult {
            point: ZigzagPoint {
                index: bars.len() as i64 - 1,
                price: 0.0,
            },
            label: SwingLabel::High,
            confirmed: false,
        };
    }
    let closes: Vec<f64> = bars.iter().map(|b| b.close).collect();
    let mut last_index = 0usize;
    let mut last_price = closes[0];
    let mut label = SwingLabel::High;
    for i in 1..closes.len() {
        let move_pct = ((closes[i] - last_price) / last_price) * 100.0;
        if label == SwingLabel::High && move_pct <= -deviation {
            last_index = i - 1;
            last_price = closes[last_index];
            label = SwingLabel::Low;
        } else if label == SwingLabel::Low && move_pct >= deviation {
            last_index = i - 1;
            last_price = closes[last_index];
            label = SwingLabel::High;
        }
    }
    ZigzagResult {
        point: ZigzagPoint {
            index: last_index as i64,
            price: rounded(last_price, 4),
        },
        label,
        confirmed: last_index > 0 || label == SwingLabel::Low,
    }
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

    fn kline(time: f64, open: f64, high: f64, low: f64, close: f64, volume: f64) -> Kline {
        Kline {
            time,
            open,
            high,
            low,
            close,
            volume,
        }
    }

    /// The shared deterministic tape the fixture generator used.
    fn wave_bars(n: usize) -> Vec<Kline> {
        (0..n)
            .map(|i| {
                let x = i as f64;
                let close = 100.0 + x + (x / 3.0).sin() * 2.0;
                kline(i as f64 * 3_600_000.0, close - 0.5, close + 1.0, close - 1.0, close, 10.0)
            })
            .collect()
    }

    fn ramp_bars(n: usize) -> Vec<Kline> {
        (0..n)
            .map(|i| {
                let v = i as f64 + 1.0;
                kline(i as f64 * 3_600_000.0, v, v, v, v, 1.0)
            })
            .collect()
    }

    fn flat_bars(n: usize) -> Vec<Kline> {
        (0..n)
            .map(|i| kline(i as f64 * 3_600_000.0, 100.0, 100.0, 100.0, 100.0, 1.0))
            .collect()
    }

    #[test]
    fn ta_fixture_parity() {
        for case in cases() {
            let name = case["name"].as_str().expect("case name");
            let input = &case["input"];
            let expected = &case["expected"];
            match name {
                "stc-is-a-real-oscillator" => {
                    let bars = wave_bars(input["bars"].as_u64().unwrap() as usize);
                    assert_eq!(schaff_trend_cycle(&bars, 10, 23, 50), expected.as_f64().unwrap(), "{name}");
                }
                "dema-warmup-zero" => {
                    let bars = wave_bars(input["bars"].as_u64().unwrap() as usize);
                    assert_eq!(dema(&bars, 20, TaSource::Close), expected.as_f64().unwrap(), "{name}");
                }
                "tema-warmup-zero" => {
                    let bars = wave_bars(input["bars"].as_u64().unwrap() as usize);
                    assert_eq!(tema(&bars, 20, TaSource::Close), expected.as_f64().unwrap(), "{name}");
                }
                "zigzag-flat" => {
                    let bars = flat_bars(input["bars"].as_u64().unwrap() as usize);
                    let actual = zigzag(&bars, 5.0);
                    assert_eq!(actual.point.index, expected["point"]["index"].as_i64().unwrap(), "{name} index");
                    assert_eq!(actual.point.price, expected["point"]["price"].as_f64().unwrap(), "{name} price");
                    assert_eq!(actual.label == SwingLabel::High, expected["label"] == "high", "{name} label");
                    assert_eq!(actual.confirmed, expected["confirmed"].as_bool().unwrap(), "{name} confirmed");
                }
                "supertrend-falling" => {
                    let bars: Vec<Kline> = (0..input["bars"].as_u64().unwrap() as usize)
                        .map(|i| {
                            let p = 200.0 - i as f64;
                            kline(i as f64 * 3_600_000.0, p, p + 1.0, p - 1.0, p, 5.0)
                        })
                        .collect();
                    let actual = super_trend(&bars, 10, 3.0);
                    assert_eq!(actual.line, expected["line"].as_f64().unwrap(), "{name} line");
                    assert_eq!(
                        actual.direction == TrendDirection::Down,
                        expected["direction"] == "down",
                        "{name} direction"
                    );
                }
                "pivots" | "pivots-daily" => {
                    let bars: Vec<Kline> = input["bars"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .enumerate()
                        .map(|(i, b)| {
                            kline(
                                b["time"].as_f64().unwrap_or(i as f64),
                                b["open"].as_f64().unwrap(),
                                b["high"].as_f64().unwrap(),
                                b["low"].as_f64().unwrap(),
                                b["close"].as_f64().unwrap(),
                                0.0,
                            )
                        })
                        .collect();
                    let actual = pivot_points(&bars);
                    for (field, key) in [
                        (actual.pp, "pp"),
                        (actual.r1, "r1"),
                        (actual.r2, "r2"),
                        (actual.r3, "r3"),
                        (actual.s1, "s1"),
                        (actual.s2, "s2"),
                        (actual.s3, "s3"),
                    ] {
                        assert_eq!(field, expected[key].as_f64().unwrap(), "{name} {key}");
                    }
                    let scope = match actual.scope {
                        PivotScope::Daily => "daily",
                        PivotScope::TfRelative => "tf-relative",
                    };
                    assert_eq!(scope, expected["scope"].as_str().unwrap(), "{name} scope");
                }
                "dpo" => {
                    let bars = ramp_bars(input["bars"].as_u64().unwrap() as usize);
                    let period = input["period"].as_u64().unwrap() as usize;
                    assert_eq!(dpo(&bars, period, TaSource::Close), expected.as_f64().unwrap(), "{name}");
                }
                "historical-volatility-hourly" => {
                    let bars: Vec<Kline> = (0..input["bars"].as_u64().unwrap() as usize)
                        .map(|i| kline(i as f64 * 3_600_000.0, 100.0, 101.0, 99.0, 100.0, 1.0))
                        .collect();
                    assert_eq!(
                        historical_volatility(&bars, 20, true, 365.0),
                        expected.as_f64().unwrap(),
                        "{name}"
                    );
                }
                "sma-warmup" | "ema-seed" | "rsi-wilder" | "atr-wilder" | "bollinger" | "macd"
                | "tsi" | "vwap-session-utc" | "vwap-anchored" => {}
                other => panic!("unhandled fixture case {other}"),
            }
        }
    }

    fn assert_numbers(actual: Vec<f64>, expected: Vec<f64>) {
        assert_eq!(actual.len(), expected.len());
        for (i, (got, want)) in actual.iter().zip(expected).enumerate() {
            assert!(
                (*got == want) || (got.is_nan() && want.is_nan()),
                "[{i}]: expected {want:?}, got {got:?}"
            );
        }
    }

    #[test]
    fn primitive_warm_ups() {
        assert_numbers(sma_of(&[1.0, 2.0, 3.0], 2), vec![f64::NAN, 1.5, 2.5]);
        assert_numbers(ema_of(&[1.0, 2.0, 3.0], 2), vec![f64::NAN, 1.5, 2.5]);
        assert!(sma_of(&[1.0], 0).iter().all(|v| v.is_nan()));
        assert!(ema_of(&[f64::NAN, f64::NAN], 2)
            .iter()
            .all(|v| v.is_nan()));
        assert_eq!(last_finite(&[f64::NAN, 4.0, f64::NAN], -1.0), 4.0);
        assert_eq!(last_finite(&[f64::NAN], -1.0), -1.0);
        assert_eq!(last::<f64>(&[], 7.0), 7.0);
        assert_eq!(wma_of(&[1.0, 2.0, 3.0], 3), (1.0 + 4.0 + 9.0) / 6.0);
        assert_eq!(wma_of(&[1.0, 2.0], 3), 0.0);
        assert_eq!(wma_of(&[1.0, f64::NAN], 2), 0.0);
    }

    #[test]
    fn resolve_source_covers_every_kind() {
        let bar = kline(0.0, 10.0, 14.0, 6.0, 8.0, 1.0);
        let bars = [bar];
        assert_eq!(resolve_source(&bars, TaSource::Open), vec![10.0]);
        assert_eq!(resolve_source(&bars, TaSource::High), vec![14.0]);
        assert_eq!(resolve_source(&bars, TaSource::Low), vec![6.0]);
        assert_eq!(resolve_source(&bars, TaSource::Close), vec![8.0]);
        assert_eq!(resolve_source(&bars, TaSource::Hl2), vec![10.0]);
        assert_eq!(resolve_source(&bars, TaSource::Hlc3), vec![28.0 / 3.0]);
        assert_eq!(resolve_source(&bars, TaSource::Ohlc4), vec![9.5]);
        assert_eq!(resolve_source(&bars, TaSource::Hlcc4), vec![9.0]);
        assert_eq!(resolve_source(&bars, TaSource::default()), vec![8.0]);
    }

    #[test]
    fn short_inputs_return_their_zeroed_result() {
        let two = flat_bars(2);
        assert_eq!(
            super_trend(&two, 10, 3.0),
            SuperTrendResult { line: 0.0, direction: TrendDirection::Up }
        );
        assert_eq!(dpo(&two, 21, TaSource::Close), 0.0);
        assert_eq!(historical_volatility(&two, 20, true, 365.0), 0.0);
        assert_eq!(pivot_points(&[]), PivotResult::default());
        assert_eq!(pivot_points(&two[..1]).scope, PivotScope::TfRelative);
        assert_eq!(schaff_trend_cycle(&[], 10, 23, 50), 0.0);
        let zz = zigzag(&two, 5.0);
        assert_eq!(zz.point, ZigzagPoint { index: 1, price: 0.0 });
        assert!(!zz.confirmed);
    }

    #[test]
    fn all_nan_tape_reads_as_warming_up() {
        let bars: Vec<Kline> = (0..40)
            .map(|i| kline(i as f64, f64::NAN, f64::NAN, f64::NAN, f64::NAN, 1.0))
            .collect();
        assert_eq!(dema(&bars, 20, TaSource::Close), 0.0);
        assert_eq!(tema(&bars, 20, TaSource::Close), 0.0);
        assert_eq!(schaff_trend_cycle(&bars, 10, 23, 50), 0.0);
        assert_eq!(historical_volatility(&bars, 20, true, 365.0), 0.0);
    }

    #[test]
    fn zigzag_confirms_a_real_reversal() {
        let bars = vec![
            kline(0.0, 100.0, 100.0, 100.0, 100.0, 1.0),
            kline(1.0, 110.0, 110.0, 110.0, 110.0, 1.0),
            kline(2.0, 90.0, 90.0, 90.0, 90.0, 1.0),
        ];
        let zz = zigzag(&bars, 5.0);
        assert_eq!(zz.label, SwingLabel::Low);
        assert_eq!(zz.point.index, 1);
        assert_eq!(zz.point.price, 110.0);
        assert!(zz.confirmed);
    }
}
