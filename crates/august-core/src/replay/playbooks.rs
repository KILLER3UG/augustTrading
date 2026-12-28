//! The entry patterns. Part of `playbooksCore`.

use crate::smc::SweepStatus;

use super::order_flow::{FlowKind, FlowSide};
use super::regime::RegimeDirection;
use super::setups::{PlaybookContext, PlaybookId, PlaybookMatch, Side};
use super::vwap::VwapSide;
use super::wyckoff::{Confidence, WyckoffKind};

/// The setups a replay can test. Value-area rotation and failed initial balance need data that a
/// replay does not have.
pub(super) fn scan_playbooks(ctx: &PlaybookContext) -> Vec<PlaybookMatch> {
    let mut matches = Vec::new();
    let candles = ctx.candles;
    let atr = ctx.atr;
    // NaN-aware guard: NaN must fail the positivity check (TS parity).
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    if candles.len() < 25 || !(atr > 0.0) {
        return matches;
    }
    let last = candles[candles.len() - 1].close;
    let recent_time = candles[candles.len() - 1].time;

    // Wyckoff spring / UTAD: only medium-confidence events qualify.
    if let Some(wy) = &ctx.wyckoff {
        if wy.range.is_some() {
            let spring = wy.events.iter().rev().find(|e| e.kind == WyckoffKind::Spring && e.confidence == Confidence::Medium);
            let utad = wy.events.iter().rev().find(|e| e.kind == WyckoffKind::Upthrust && e.confidence == Confidence::Medium);
            if spring.is_some() {
                matches.push(PlaybookMatch { playbook: PlaybookId::WyckoffSpring, side: Side::Long });
            }
            if utad.is_some() {
                matches.push(PlaybookMatch { playbook: PlaybookId::WyckoffUtad, side: Side::Short });
            }
        }
    }

    // Liquidity sweep + structure shift: the freshest aligned sweep is the trade.
    for sweep in ctx.sweeps.iter().take(3) {
        let aligned = ctx
            .structure
            .as_ref()
            .and_then(|s| s.last_break.as_ref())
            .map(|b| b.direction == sweep.side)
            .unwrap_or(false);
        if !aligned || !(sweep.status == SweepStatus::Confirmed || sweep.reclaimed) {
            continue;
        }
        matches.push(PlaybookMatch { playbook: PlaybookId::SweepStructureShift, side: Side::of_sweep(sweep.side) });
        break;
    }

    // Absorption reversal at a level.
    if let Some(flow) = &ctx.flow {
        if let Some(absorption) = flow.iter().rev().find(|e| e.kind == FlowKind::Absorption) {
            let bar = candles.iter().find(|c| c.time == absorption.time);
            let at_level = match bar {
                Some(bar) => ctx.key_levels.iter().any(|lvl| near(*lvl, (bar.high + bar.low) / 2.0, 0.5 * atr)),
                None => false,
            };
            let bar_ms = if candles.len() > 1 {
                candles[candles.len() - 1].time - candles[candles.len() - 2].time
            } else {
                60_000.0
            };
            let fresh = recent_time - absorption.time <= 5.0 * bar_ms;
            if bar.is_some() && at_level && fresh {
                let side = if absorption.side == FlowSide::Buy { Side::Short } else { Side::Long };
                matches.push(PlaybookMatch { playbook: PlaybookId::AbsorptionReversal, side });
            }
        }
    }

    // Trend pullback, Holy-Grail shape.
    if let Some(reg) = &ctx.regime {
        if reg.direction == RegimeDirection::Trend && reg.direction_strength >= 30.0 {
            let closes: Vec<f64> = candles.iter().map(|c| c.close).collect();
            let ema = ema_series_dense(&closes, 20);
            if let Some(ema_now) = ema.last().copied() {
                if near(last, ema_now, 0.5 * atr) && ema.len() > 10 {
                    let slope = ema[ema.len() - 1] - ema[ema.len() - 11];
                    if slope.abs() > 0.05 * atr {
                        let side = if slope > 0.0 { Side::Long } else { Side::Short };
                        matches.push(PlaybookMatch { playbook: PlaybookId::TrendPullback, side });
                    }
                }
            }
        }
    }

    // Turtle Soup: a close beyond the 20-bar extreme that the NEXT bar fails.
    if candles.len() >= 22 {
        let prior20 = &candles[candles.len() - 22..candles.len() - 2];
        let b = candles[candles.len() - 2];
        let c = candles[candles.len() - 1];
        let high20 = prior20.iter().map(|x| x.high).fold(f64::NEG_INFINITY, f64::max);
        let low20 = prior20.iter().map(|x| x.low).fold(f64::INFINITY, f64::min);
        if b.close > high20 && c.close < high20 {
            matches.push(PlaybookMatch { playbook: PlaybookId::TurtleSoup, side: Side::Short });
        }
        if b.close < low20 && c.close > low20 {
            matches.push(PlaybookMatch { playbook: PlaybookId::TurtleSoup, side: Side::Long });
        }
    }

    // Anchored-VWAP reclaim / rejection: a fresh cross (≤2 bars since).
    if let Some((_vwap, position)) = &ctx.session_vwap {
        if let Some(bars) = position.bars_since_cross {
            if bars <= 2 {
                let side = if position.side == VwapSide::Above { Side::Long } else { Side::Short };
                matches.push(PlaybookMatch { playbook: PlaybookId::VwapReclaim, side });
            }
        }
    }

    matches
}

fn near(a: f64, b: f64, tol: f64) -> bool {
    (a - b).abs() <= tol
}

/// `chartIndicators.emaSeries` without the warm-up.
fn ema_series_dense(values: &[f64], period: usize) -> Vec<f64> {
    if period == 0 || values.len() < period {
        return Vec::new();
    }
    let mut out: Vec<Option<f64>> = vec![None; values.len()];
    let mut prev: f64 = values[..period].iter().sum::<f64>() / period as f64;
    out[period - 1] = Some(prev);
    let k = 2.0 / (period as f64 + 1.0);
    for i in period..values.len() {
        prev = values[i] * k + prev * (1.0 - k);
        out[i] = Some(prev);
    }
    out.into_iter().flatten().collect()
}
