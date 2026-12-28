//! The candle, its ATR, and the rounding every read here shares.

use serde::{Deserialize, Serialize};

/// One closed candle. `taker_buy_volume` is what buyers took at the market price; it is `None` when
/// the source does not have it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Kline {
    pub time: f64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taker_buy_volume: Option<f64>,
}

impl Kline {
    pub fn new(time: f64, open: f64, high: f64, low: f64, close: f64, volume: f64) -> Self {
        Self { time, open, high, low, close, volume, taker_buy_volume: None }
    }
}

/// `Number(value.toPrecision(p))`: p significant digits, then parsed back.
pub(crate) fn to_precision(value: f64, precision: usize) -> f64 {
    if !value.is_finite() || value == 0.0 || precision == 0 {
        return value;
    }
    format!("{:.*e}", precision - 1, value)
        .parse::<f64>()
        .unwrap_or(value)
}

/// Wilder ATR, one entry per candle and `None` until there are enough.
pub(crate) fn atr_series(highs: &[f64], lows: &[f64], closes: &[f64], period: usize) -> Vec<Option<f64>> {
    let mut out = vec![None; closes.len()];
    if period == 0 || closes.len() <= period {
        return out;
    }
    let true_range = |i: usize| -> f64 {
        if i == 0 {
            highs[0] - lows[0]
        } else {
            (highs[i] - lows[i])
                .max((highs[i] - closes[i - 1]).abs())
                .max((lows[i] - closes[i - 1]).abs())
        }
    };
    let mut prev = 0.0;
    for i in 1..=period {
        prev += true_range(i);
    }
    prev /= period as f64;
    out[period] = Some(prev);
    for (i, slot) in out.iter_mut().enumerate().skip(period + 1) {
        prev = (prev * (period as f64 - 1.0) + true_range(i)) / period as f64;
        *slot = Some(prev);
    }
    out
}

/// The newest ATR, or `None` when there are too few candles.
pub(crate) fn current_atr(candles: &[Kline], period: usize) -> Option<f64> {
    let highs: Vec<f64> = candles.iter().map(|c| c.high).collect();
    let lows: Vec<f64> = candles.iter().map(|c| c.low).collect();
    let closes: Vec<f64> = candles.iter().map(|c| c.close).collect();
    atr_series(&highs, &lows, &closes, period).into_iter().flatten().last()
}
