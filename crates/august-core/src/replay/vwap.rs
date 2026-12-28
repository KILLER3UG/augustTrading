//! The volume-weighted average price. Part of `vwapCore`.

use crate::market::Kline;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum VwapSide {
    Above,
    Below,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct VwapPosition {
    pub side: VwapSide,
    pub bars_since_cross: Option<usize>,
}

/// `vwapCore.computeVwap` (the VWAP value the replay reads).
pub(super) fn compute_vwap(candles: &[Kline]) -> Option<f64> {
    if candles.is_empty() {
        return None;
    }
    let mut pv = 0.0;
    let mut vol = 0.0;
    for c in candles {
        // NaN-aware guard: NaN volume must be skipped (TS parity).
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if !(c.volume > 0.0) {
            continue;
        }
        let typical = (c.high + c.low + c.close) / 3.0;
        pv += typical * c.volume;
        vol += c.volume;
    }
    if vol <= 0.0 {
        return None;
    }
    Some(pv / vol)
}

/// `vwapCore.vwapPosition`.
pub(super) fn vwap_position(vwap: f64, candles: &[Kline], close: f64) -> Option<VwapPosition> {
    if candles.is_empty() {
        return None;
    }
    let side = if close >= vwap { VwapSide::Above } else { VwapSide::Below };
    let mut bars_since_cross = None;
    for i in (0..candles.len()).rev() {
        let was_above = candles[i].close >= vwap;
        if was_above != (side == VwapSide::Above) {
            bars_since_cross = Some(candles.len() - 1 - i);
            break;
        }
    }
    Some(VwapPosition { side, bars_since_cross })
}
