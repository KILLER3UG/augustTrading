//! Timeframe labels, and candles made ready to read: sorted, cleaned and closed.

use crate::market::Kline;

use super::{high_of, low_of};

pub(super) const HOUR_MS: i64 = 3_600_000;
pub(super) const FOUR_HOUR_MS: i64 = 4 * HOUR_MS;
pub(super) const WEEK_MS: i64 = 7 * 24 * HOUR_MS;

/// The length in ms of a Binance timeframe such as `15m`, `4h`, `1d` or `1w`.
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

/// The open time in ms. Some sources give it in seconds.
pub fn kline_open_ms(time: f64) -> Option<i64> {
    if !time.is_finite() || time <= 0.0 {
        return None;
    }
    Some(if time < 1e12 { (time * 1000.0).round() as i64 } else { time.round() as i64 })
}

/// Sort by open time, keep the last of duplicate bars, convert times to milliseconds and drop bars
/// that close after `asof_ms`. Every later read uses only the bars this returns.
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

/// Merge closed bars into a longer timeframe. A bucket with a missing bar is left out.
/// `taker_buy_volume` is summed only when every bar has it.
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
            let taker_buy = group
                .iter()
                .map(|k| k.taker_buy_volume)
                .try_fold(0.0, |acc, v| v.map(|x| acc + x));
            out.push(Kline {
                time: bucket as f64,
                open: group[0].open,
                high: high_of(group),
                low: low_of(group),
                close: group[group.len() - 1].close,
                volume: group.iter().map(|k| k.volume).sum(),
                taker_buy_volume: taker_buy,
            });
        }
        start = end;
    }
    out
}
