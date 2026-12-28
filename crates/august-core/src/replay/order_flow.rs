//! Absorption and other events in the volume delta. Part of `orderFlowCore`.

use crate::market::Kline;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum FlowKind {
    Absorption,
    Exhaustion,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum FlowSide {
    Buy,
    Sell,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct FlowEvent {
    pub time: f64,
    pub kind: FlowKind,
    pub side: FlowSide,
}

/// `orderFlowCore.candleDelta`: `null` when the taker-buy field is absent.
fn candle_delta(c: &Kline) -> Option<f64> {
    match c.taker_buy_volume {
        Some(v) if v.is_finite() && v >= 0.0 && c.volume >= 0.0 => Some(2.0 * v - c.volume),
        _ => None,
    }
}

/// `orderFlowCore.flowEvents`, keeping the events.
pub(super) fn flow_events(candles: &[Kline], atr: f64, window: usize) -> Option<Vec<FlowEvent>> {
    let n = window.min(candles.len());
    if n < 10 {
        return None;
    }
    let mut all_deltas: Vec<f64> = Vec::with_capacity(candles.len());
    for c in candles {
        all_deltas.push(candle_delta(c)?);
    }
    let recent = &candles[candles.len() - n..];
    let recent_deltas = &all_deltas[all_deltas.len() - n..];
    let vols: Vec<f64> = recent.iter().map(|c| c.volume).collect();
    let mu = vols.iter().sum::<f64>() / vols.len() as f64;
    let sd = if vols.len() < 2 {
        0.0
    } else {
        (vols.iter().map(|v| (v - mu) * (v - mu)).sum::<f64>() / vols.len() as f64).sqrt()
    };
    if mu <= 0.0 || sd <= 0.0 {
        return None;
    }

    let mut events: Vec<FlowEvent> = Vec::new();
    for i in 0..n {
        let c = recent[i];
        // NaN-aware guard: NaN volume must be skipped (TS parity).
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if !(c.volume > 0.0) {
            continue;
        }
        let delta = recent_deltas[i];
        let z = (c.volume - mu) / sd;
        if z < 2.0 {
            continue;
        }
        let delta_share = delta.abs() / c.volume;
        let net_move = (c.close - c.open).abs();
        if delta_share <= 0.1 {
            events.push(FlowEvent { time: c.time, kind: FlowKind::Exhaustion, side: if delta >= 0.0 { FlowSide::Buy } else { FlowSide::Sell } });
        } else if atr > 0.0 && net_move <= 0.4 * atr {
            events.push(FlowEvent { time: c.time, kind: FlowKind::Absorption, side: if delta >= 0.0 { FlowSide::Buy } else { FlowSide::Sell } });
        }
    }
    Some(events[events.len().saturating_sub(6)..].to_vec())
}
