//! Port of `src/utils/smcStructure.ts` and the swing read of
//! `swingStructureCore.ts`: the market structure a desk read is built on, so
//! an agent has it with the August window closed. `setup_replay` uses the same
//! pool and sweep detectors, so there is one definition of each.
//!
//! Every detector drops the last candle: it may still be open. Pinned to the
//! TypeScript by `tests/fixtures/smc_structure.json`. The two reads that need
//! more than candles (draw on liquidity, calendar flags) stay in the app.

use serde::Serialize;

use crate::market::Kline;
use crate::replay::{atr14, read_structure, StructureRead, SweepSide};

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Pool {
    pub level: f64,
    pub touches: usize,
}

fn completed(klines: &[Kline], lookback: usize) -> &[Kline] {
    let done = &klines[..klines.len().saturating_sub(1)];
    &done[done.len().saturating_sub(lookback)..]
}
fn max_of(it: impl Iterator<Item = f64>) -> f64 {
    it.fold(f64::NEG_INFINITY, f64::max)
}
fn min_of(it: impl Iterator<Item = f64>) -> f64 {
    it.fold(f64::INFINITY, f64::min)
}

/// `detectEqualLevels`: resting-liquidity pools, equal highs then equal lows.
pub(crate) fn detect_equal_levels(klines: &[Kline], lookback: usize, tol_pct: f64) -> (Vec<Pool>, Vec<Pool>) {
    let ks = completed(klines, lookback);
    if ks.len() < 10 {
        return (Vec::new(), Vec::new());
    }
    // A tie with ONE neighbour a side is allowed (owner ruling O-168).
    let extremes = |v: &dyn Fn(&Kline) -> f64| -> Vec<f64> {
        (2..ks.len() - 2)
            .filter(|&i| {
                let p = v(&ks[i]);
                let [a, b, c, d] = [v(&ks[i - 1]), v(&ks[i - 2]), v(&ks[i + 1]), v(&ks[i + 2])];
                p >= a && p >= b && p >= c && p >= d && (p > a || p > b) && (p > c || p > d)
            })
            .map(|i| v(&ks[i]))
            .collect()
    };
    let pool = |xs: &[f64], pick: fn(f64, f64) -> f64| -> Vec<Pool> {
        let mut used = vec![false; xs.len()];
        let mut out = Vec::new();
        for a in 0..xs.len() {
            if used[a] {
                continue;
            }
            let (mut level, mut touches) = (xs[a], 1);
            for b in a + 1..xs.len() {
                if !used[b] && (xs[b] - xs[a]).abs() / xs[a] <= tol_pct / 100.0 {
                    used[b] = true;
                    level = pick(level, xs[b]);
                    touches += 1;
                }
            }
            if touches >= 2 {
                out.push(Pool { level, touches });
            }
        }
        out
    };
    let lows: Vec<f64> = extremes(&|k| -k.low).into_iter().map(|p| -p).collect();
    (pool(&extremes(&|k| k.high), f64::max), pool(&lows, f64::min))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SweepStatus {
    Confirmed,
    Developing,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Zone {
    pub top: f64,
    pub bottom: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepReversal {
    pub side: SweepSide,
    #[serde(skip)]
    pub level_index: usize,
    pub level_label: String,
    pub level: f64,
    pub extreme: f64,
    pub status: SweepStatus,
    pub sweep_index: usize,
    pub confirm_index: Option<usize>,
    /// Open times of the sweep and confirming candles (not in the TypeScript).
    pub time: f64,
    pub confirm_time: Option<f64>,
    pub bars_elapsed: usize,
    pub reclaimed: bool,
    pub structure_broken: bool,
    pub confirmation_level: f64,
    pub zone: Zone,
}

/// `detectSweepReversals`: sweep → reclaim → structure break, newest first.
pub(crate) fn detect_sweep_reversals(klines: &[Kline], levels: &[f64], atr_override: Option<f64>) -> Vec<SweepReversal> {
    const STRUCTURE_LOOKBACK: usize = 3;
    const MIN_DISPLACEMENT_ATR: f64 = 0.2;
    const MAX_BARS_TO_CONFIRM: usize = 12;
    const SCAN_BARS: usize = 120;
    const MAX_READS: usize = 3;

    let ks = completed(klines, usize::MAX);
    if ks.len() < STRUCTURE_LOOKBACK + 2 {
        return Vec::new();
    }
    let atr = atr_override.filter(|a| a.is_finite()).unwrap_or_else(|| atr14(klines));
    if !atr.is_finite() || atr <= 0.0 {
        return Vec::new();
    }
    let min_body = MIN_DISPLACEMENT_ATR * atr;
    let from = STRUCTURE_LOOKBACK.max(ks.len().saturating_sub(SCAN_BARS));
    let mut out: Vec<SweepReversal> = Vec::new();

    for (level_index, &level) in levels.iter().enumerate().filter(|(_, l)| l.is_finite() && **l > 0.0) {
        for side in [SweepSide::Bearish, SweepSide::Bullish] {
            let bearish = side == SweepSide::Bearish;
            let zone = |extreme: f64| if bearish { Zone { top: extreme, bottom: level } } else { Zone { top: level, bottom: extreme } };
            let mut state: Option<SweepReversal> = None;
            for i in from..ks.len() {
                let b = ks[i];
                if ![b.open, b.high, b.low, b.close].iter().all(|v| v.is_finite()) {
                    continue;
                }
                let reclaims = if bearish { b.close < level } else { b.close > level };
                if state.is_none() {
                    // The bar must START from the level, then trade through it.
                    let swept = if bearish { b.open <= level && b.high >= level } else { b.open >= level && b.low <= level };
                    if !swept {
                        continue;
                    }
                    let prior = &ks[i - STRUCTURE_LOOKBACK..i];
                    let conf = if bearish { min_of(prior.iter().map(|k| k.low)) } else { max_of(prior.iter().map(|k| k.high)) };
                    if !conf.is_finite() {
                        continue;
                    }
                    state = Some(SweepReversal {
                        side,
                        level_index,
                        level_label: String::new(),
                        level,
                        extreme: if bearish { b.high } else { b.low },
                        status: SweepStatus::Developing,
                        sweep_index: i,
                        confirm_index: None,
                        time: b.time,
                        confirm_time: None,
                        bars_elapsed: 0,
                        reclaimed: reclaims,
                        structure_broken: false,
                        confirmation_level: conf,
                        zone: Zone { top: 0.0, bottom: 0.0 },
                    });
                }
                let Some(st) = state.as_mut() else { continue };
                st.extreme = if bearish { st.extreme.max(b.high) } else { st.extreme.min(b.low) };
                st.bars_elapsed = i - st.sweep_index + 1;
                st.reclaimed |= reclaims;
                let broke = if bearish { b.close < st.confirmation_level } else { b.close > st.confirmation_level };
                if st.reclaimed && broke && (b.close - b.open).abs() >= min_body {
                    st.status = SweepStatus::Confirmed;
                    st.confirm_index = Some(i);
                    st.confirm_time = Some(b.time);
                    st.structure_broken = true;
                    st.zone = zone(st.extreme);
                    out.extend(state.take());
                } else if i - st.sweep_index > MAX_BARS_TO_CONFIRM {
                    state = None;
                }
            }
            if let Some(mut st) = state {
                st.zone = zone(st.extreme);
                out.push(st);
            }
        }
    }
    out.sort_by_key(|b| std::cmp::Reverse(b.sweep_index));
    out.truncate(MAX_READS);
    out
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fvg {
    pub direction: SweepSide,
    pub top: f64,
    pub bottom: f64,
    pub midpoint: f64,
    pub opened_at: usize,
    pub mitigated: bool,
    /// Open time of the gap's first candle.
    pub time: f64,
}

/// `detectFvg`: three-candle gaps, newest first.
fn detect_fvg(klines: &[Kline]) -> Vec<Fvg> {
    let ks = completed(klines, 40);
    let mut out = Vec::new();
    for i in (0..ks.len().saturating_sub(2)).rev() {
        if out.len() == 3 {
            break;
        }
        let (a, c, later) = (&ks[i], &ks[i + 2], &ks[i + 3..]);
        let (direction, top, bottom, mitigated) = if a.high < c.low {
            (SweepSide::Bullish, c.low, a.high, later.iter().any(|k| k.low <= c.low))
        } else if a.low > c.high {
            (SweepSide::Bearish, a.low, c.high, later.iter().any(|k| k.high >= c.high))
        } else {
            continue;
        };
        out.push(Fvg { direction, top, bottom, midpoint: (top + bottom) / 2.0, opened_at: i, mitigated, time: a.time });
    }
    out
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderBlock {
    pub direction: SweepSide,
    pub top: f64,
    pub bottom: f64,
    pub index: usize,
    pub displacement_atr: f64,
    pub time: f64,
}

/// `detectOrderBlocks`: the last opposite candle before a displacement leg.
fn detect_order_blocks(klines: &[Kline]) -> Vec<OrderBlock> {
    let ks = completed(klines, 40);
    let atr = atr14(klines);
    let mut out = Vec::new();
    if ks.len() < 8 || atr <= 0.0 {
        return out;
    }
    for i in (0..=ks.len() - 5).rev() {
        if out.len() == 2 {
            break;
        }
        let (ob, leg) = (&ks[i], &ks[i + 1..i + 4]);
        let displacement_atr = (max_of(leg.iter().map(|k| k.high)) - min_of(leg.iter().map(|k| k.low))) / atr;
        if displacement_atr < 2.0 {
            continue;
        }
        let up = leg.iter().all(|k| k.close > ob.close) && leg[2].close > leg[0].close;
        let down = leg.iter().all(|k| k.close < ob.close) && leg[2].close < leg[0].close;
        let direction = if ob.close < ob.open && up {
            SweepSide::Bullish
        } else if ob.close > ob.open && down {
            SweepSide::Bearish
        } else {
            continue;
        };
        out.push(OrderBlock { direction, top: ob.high, bottom: ob.low, index: i, displacement_atr, time: ob.time });
    }
    out
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PremiumDiscount {
    pub range_high: f64,
    pub range_low: f64,
    pub equilibrium: f64,
    pub zone: &'static str,
    pub position_pct: f64,
}

/// `computePremiumDiscount` over the last 60 completed candles.
pub fn premium_discount(klines: &[Kline], current_price: f64) -> Option<PremiumDiscount> {
    let ks = completed(klines, 60);
    if ks.len() < 10 {
        return None;
    }
    let (range_high, range_low) = (max_of(ks.iter().map(|k| k.high)), min_of(ks.iter().map(|k| k.low)));
    let range = range_high - range_low;
    if range.is_nan() || range <= 0.0 {
        return None;
    }
    let price = if current_price.is_finite() && current_price > 0.0 { current_price } else { ks[ks.len() - 1].close };
    let position_pct = ((price - range_low) / range) * 100.0;
    let zone = if position_pct > 60.0 { "premium" } else if position_pct < 40.0 { "discount" } else { "equilibrium" };
    Some(PremiumDiscount { range_high, range_low, equilibrium: (range_high + range_low) / 2.0, zone, position_pct })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cvd {
    pub session_cvd: f64,
    pub trend: &'static str,
    /// Price made a new extreme that the volume delta did not.
    pub bearish_divergence: bool,
    pub bullish_divergence: bool,
}

/// First index of the largest value (`Array.reduce` with a strict `>`).
fn first_max(values: impl Iterator<Item = f64>) -> usize {
    let mut best = (0, f64::NEG_INFINITY);
    for (i, v) in values.enumerate() {
        if v > best.1 {
            best = (i, v);
        }
    }
    best.0
}

/// `computeSessionCvd`; `None` when any candle lacks taker volume.
fn session_cvd(klines: &[Kline]) -> Option<Cvd> {
    let ks = completed(klines, usize::MAX);
    if ks.len() < 10 {
        return None;
    }
    let mut cvd = 0.0;
    let mut series = Vec::with_capacity(ks.len());
    for k in ks {
        let buy = k.taker_buy_volume?;
        cvd += buy - (k.volume - buy);
        series.push(cvd);
    }
    let quarter = series[(series.len() as f64 * 0.75).floor() as usize];
    let trend = if (cvd - quarter).abs() < (quarter - series[0]).abs() * 0.1 + 1e-9 {
        "flat"
    } else if cvd > quarter {
        "rising"
    } else {
        "falling"
    };
    let late = |i: usize| i as f64 > ks.len() as f64 * 0.7;
    let high = first_max(ks.iter().map(|k| k.high));
    let low = first_max(ks.iter().map(|k| -k.low));
    Some(Cvd {
        session_cvd: cvd,
        trend,
        bearish_divergence: late(high) && series[high] < series[first_max(ks[..high].iter().map(|k| k.high))],
        bullish_divergence: late(low) && series[low] > series[first_max(ks[..low].iter().map(|k| -k.low))],
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeasuredMove {
    pub projection: f64,
    pub range_atr: f64,
    pub method: &'static str,
}

/// `projectMeasuredMove`: the last leg projected from its pullback (AB=CD).
fn measured_move(klines: &[Kline]) -> Option<MeasuredMove> {
    let ks = completed(klines, usize::MAX);
    let atr = atr14(klines);
    if ks.len() < 12 || atr <= 0.0 {
        return None;
    }
    let pivot = |v: &dyn Fn(&Kline) -> f64| {
        (3..=ks.len() - 3).rev().find(|&i| {
            let p = v(&ks[i]);
            p > v(&ks[i - 1]) && p > v(&ks[i - 2]) && p >= v(&ks[i + 1]) && p >= v(&ks[i + 2])
        })
    };
    let (high, low) = (pivot(&|k| k.high)?, pivot(&|k| -k.low)?);
    let leg = ks[high].high - ks[low].low;
    let after = &ks[high.max(low) + 1..];
    if high == low || leg <= 0.0 || after.len() < 2 {
        return None;
    }
    let projection = if low < high {
        Some(min_of(after.iter().map(|k| k.low))).filter(|c| *c <= ks[high].high)? + leg
    } else {
        Some(max_of(after.iter().map(|k| k.high))).filter(|c| *c >= ks[low].low)? - leg
    };
    Some(MeasuredMove { projection, range_atr: leg / atr, method: "ab=cd" })
}

/// The structure of one timeframe.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmcRead {
    pub structure: Option<StructureRead>,
    pub atr14: f64,
    pub equal_highs: Vec<Pool>,
    pub equal_lows: Vec<Pool>,
    pub fvg: Vec<Fvg>,
    pub order_blocks: Vec<OrderBlock>,
    pub premium_discount: Option<PremiumDiscount>,
    pub cvd: Option<Cvd>,
    pub measured_move: Option<MeasuredMove>,
    pub sweep_reversals: Vec<SweepReversal>,
}

/// Every detector over one candle series whose last candle may still be open.
pub fn read_smc(klines: &[Kline], current_price: f64) -> SmcRead {
    let (equal_highs, equal_lows) = detect_equal_levels(klines, 60, 0.15);
    let labelled: Vec<(f64, String)> = equal_highs
        .iter()
        .map(|p| (p.level, format!("EQH ×{}", p.touches)))
        .chain(equal_lows.iter().map(|p| (p.level, format!("EQL ×{}", p.touches))))
        .collect();
    let levels: Vec<f64> = labelled.iter().map(|l| l.0).collect();
    let mut sweep_reversals = detect_sweep_reversals(klines, &levels, None);
    for s in &mut sweep_reversals {
        s.level_label.clone_from(&labelled[s.level_index].1);
    }
    SmcRead {
        structure: read_structure(completed(klines, usize::MAX)),
        atr14: atr14(klines),
        fvg: detect_fvg(klines),
        order_blocks: detect_order_blocks(klines),
        premium_discount: premium_discount(klines, current_price),
        cvd: session_cvd(klines),
        measured_move: measured_move(klines),
        equal_highs,
        equal_lows,
        sweep_reversals,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// Every key TypeScript wrote must read back the same here.
    fn same(got: &Value, want: &Value, at: &str) {
        match want {
            Value::Object(map) => map.iter().for_each(|(k, v)| same(&got[k], v, &format!("{at}.{k}"))),
            Value::Array(rows) => {
                assert_eq!(got.as_array().map(Vec::len), Some(rows.len()), "{at}: {got} vs {want}");
                rows.iter().enumerate().for_each(|(i, v)| same(&got[i], v, &format!("{at}[{i}]")));
            }
            Value::Number(n) => {
                // serde_json may read a decimal one bit off, so not bit-exact.
                let (got, want) = (got.as_f64().unwrap_or(f64::NAN), n.as_f64().unwrap());
                assert!((got - want).abs() <= 1e-12 * want.abs().max(1.0), "{at}: {got} vs {want}");
            }
            _ => assert_eq!(got, want, "{at}"),
        }
    }

    #[test]
    fn matches_typescript_on_every_tape() {
        let doc: Value = serde_json::from_str(include_str!("../tests/fixtures/smc_structure.json")).unwrap();
        for case in doc["cases"].as_array().unwrap() {
            let klines: Vec<Kline> = case["input"]["candles"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| {
                    let n = |k: &str| c[k].as_f64().unwrap();
                    Kline { taker_buy_volume: c["takerBuyVolume"].as_f64(), ..Kline::new(n("time"), n("open"), n("high"), n("low"), n("close"), n("volume")) }
                })
                .collect();
            let read = read_smc(&klines, case["input"]["currentPrice"].as_f64().unwrap());
            same(&serde_json::to_value(read).unwrap(), &case["expected"], case["name"].as_str().unwrap());
        }
    }

    #[test]
    fn short_or_empty_series_read_as_nothing_and_never_panic() {
        for n in 0..20 {
            let ks = vec![Kline::new(0.0, 100.0, 101.0, 99.0, 100.0, 1.0); n];
            let read = read_smc(&ks, 100.0);
            assert!(read.structure.is_none() && read.cvd.is_none() && read.sweep_reversals.is_empty(), "{n}");
        }
    }
}
