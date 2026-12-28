//! Swing points, sweeps and breaks of structure. Part of `swingStructureCore`.

use serde::Serialize;

use crate::market::Kline;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SwingKind {
    High,
    Low,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct SwingPoint {
    pub price: f64,
    pub kind: SwingKind,
    pub index: usize,
}

/// Fractal pivots: k candles each side must be lower (high) / higher (low).
pub(super) fn find_swings(candles: &[Kline], k: usize) -> Vec<SwingPoint> {
    let mut swings = Vec::new();
    if candles.len() < 2 * k + 1 {
        return swings;
    }
    for i in k..candles.len() - k {
        let mut is_high = true;
        let mut is_low = true;
        for j in i - k..=i + k {
            if j == i {
                continue;
            }
            if candles[j].high >= candles[i].high {
                is_high = false;
            }
            if candles[j].low <= candles[i].low {
                is_low = false;
            }
        }
        if is_high {
            swings.push(SwingPoint { price: candles[i].high, kind: SwingKind::High, index: i });
        }
        if is_low {
            swings.push(SwingPoint { price: candles[i].low, kind: SwingKind::Low, index: i });
        }
    }
    swings
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SweepSide {
    Bearish,
    Bullish,
}

/// The last close beyond an opposing swing. `BOS` goes with the previous
/// break, `CHoCH` is the first one against it.
#[derive(Debug, Clone, Serialize)]
pub struct StructureBreak {
    pub kind: &'static str,
    pub direction: SweepSide,
    pub level: f64,
    pub time: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureRead {
    pub trend: &'static str,
    pub last_break: Option<StructureBreak>,
}

/// `swingStructureCore.readStructure`: the swing trend and the last break.
pub(crate) fn read_structure(candles: &[Kline]) -> Option<StructureRead> {
    const K: usize = 2;
    if candles.len() < (K + 1) * 2 + 4 {
        return None;
    }
    let swings = find_swings(candles, K);
    if swings.len() < 4 {
        return None;
    }
    let of = |kind: SwingKind| -> Vec<SwingPoint> { swings.iter().copied().filter(|s| s.kind == kind).collect() };
    let (highs, lows) = (of(SwingKind::High), of(SwingKind::Low));
    // Is one of the last two steps up / not up?
    let steps = |points: &[SwingPoint]| {
        points.windows(2).rev().take(2).fold((false, false), |(up, down), w| {
            let rose = w[1].price > w[0].price;
            (up || rose, down || !rose)
        })
    };
    let ((hh, lh), (hl, ll)) = (steps(&highs), steps(&lows));
    let trend = match (hh && hl, lh && ll) {
        (true, false) => "uptrend",
        (false, true) => "downtrend",
        _ => "range",
    };

    let mut last_break: Option<StructureBreak> = None;
    for (i, c) in candles.iter().enumerate().skip(2) {
        let above = highs.iter().rev().find(|s| s.index < i - 1).filter(|s| c.close > s.price);
        let below = lows.iter().rev().find(|s| s.index < i - 1).filter(|s| c.close < s.price);
        let (direction, level) = match (above, below) {
            (Some(s), _) => (SweepSide::Bullish, s.price),
            (None, Some(s)) => (SweepSide::Bearish, s.price),
            _ => continue,
        };
        let kind = if last_break.as_ref().is_some_and(|b| b.direction != direction) { "CHoCH" } else { "BOS" };
        last_break = Some(StructureBreak { kind, direction, level, time: c.time });
    }
    Some(StructureRead { trend, last_break })
}
