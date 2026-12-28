//! Trend or range. Part of `regimeCore`.

use crate::market::Kline;
use crate::math::js_round;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RegimeDirection {
    Trend,
    Range,
    Neutral,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct RegimeRead {
    pub direction: RegimeDirection,
    pub direction_strength: f64,
}

fn efficiency_ratio(closes: &[f64], n: usize) -> Option<f64> {
    if closes.len() < n + 1 {
        return None;
    }
    let tail = &closes[closes.len() - (n + 1)..];
    let net = (tail[tail.len() - 1] - tail[0]).abs();
    let mut path = 0.0;
    for i in 1..tail.len() {
        path += (tail[i] - tail[i - 1]).abs();
    }
    Some(if path > 0.0 { net / path } else { 0.0 })
}

fn r4(v: f64) -> f64 {
    js_round(v * 10_000.0) / 10_000.0
}

/// `regimeCore.regimeRead`, keeping the two fields the playbooks read.
pub(super) fn regime_read(candles: &[Kline]) -> Option<RegimeRead> {
    if candles.len() < 80 {
        return None;
    }
    let closes: Vec<f64> = candles.iter().map(|c| c.close).collect();
    let last_adx = adx_last(candles, 14)?;
    let eff = efficiency_ratio(&closes, 10)?;

    let direction = if last_adx >= 25.0 && eff >= 0.35 {
        RegimeDirection::Trend
    } else if last_adx <= 20.0 {
        RegimeDirection::Range
    } else {
        RegimeDirection::Neutral
    };
    Some(RegimeRead { direction, direction_strength: r4(last_adx) })
}

/// The last Wilder ADX value in one pass, without building the series. Same operations in the same
/// order as `regimeCore.adxSeries`.
fn adx_last(candles: &[Kline], period: usize) -> Option<f64> {
    // `adxSeries` refuses a window shorter than 2·period + 1.
    if candles.len() < period * 2 + 1 {
        return None;
    }
    let p = period as f64;
    let mut acc_p = 0.0f64;
    let mut acc_m = 0.0f64;
    let mut acc_t = 0.0f64;
    let mut dx_count = 0usize;
    let mut dx_sum = 0.0f64;
    let mut adx = 0.0f64;
    let mut have_adx = false;

    for i in 1..candles.len() {
        let c = candles[i];
        let prev = candles[i - 1];
        let up = c.high - prev.high;
        let down = prev.low - c.low;
        let plus = if up > down && up > 0.0 { up } else { 0.0 };
        let minus = if down > up && down > 0.0 { down } else { 0.0 };
        let tr = (c.high - c.low)
            .max((c.high - prev.close).abs())
            .max((c.low - prev.close).abs());
        if i <= period {
            acc_p += plus;
            acc_m += minus;
            acc_t += tr;
        } else {
            acc_p = acc_p - acc_p / p + plus;
            acc_m = acc_m - acc_m / p + minus;
            acc_t = acc_t - acc_t / p + tr;
        }
        if i < period {
            continue;
        }
        let dx = if acc_t <= 0.0 {
            0.0
        } else {
            let di_p = (100.0 * acc_p) / acc_t;
            let di_m = (100.0 * acc_m) / acc_t;
            let sum = di_p + di_m;
            if sum > 0.0 { (100.0 * (di_p - di_m).abs()) / sum } else { 0.0 }
        };
        dx_count += 1;
        if dx_count <= period {
            dx_sum += dx;
            if dx_count == period {
                adx = dx_sum / p;
                have_adx = true;
            }
        } else {
            adx = (adx * (p - 1.0) + dx) / p;
        }
    }
    if have_adx { Some(adx) } else { None }
}
