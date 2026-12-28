//! The simple rule itself: what the same trade, or a plain momentum entry, would have made.

use crate::math::js_round;

use super::{
    BASELINE_HORIZON_BARS, BASELINE_REWARD_PCT, BASELINE_RULE, BASELINE_STOP_PCT, MIN_TAPE_BARS,
    SIGNAL_BAR_MS, SMA_PERIOD,
};
use super::resolve::resolve_signal;
use super::types::{
    BaselineLane, LongLane, ResolvedStatus, SignalBaseRate, SignalBracket, SignalCandle,
    SignalDirection,
};

/// How the same stop and target distances would have done from every bar, entered at the next bar's
/// open. `None` without a usable distance, or when no bar has enough later candles.
#[allow(clippy::neg_cmp_op_on_partial_ord)] // NaN-aware guards: NaN prices/distances are rejected.
pub fn base_rate_for(signal: &SignalBracket, candles: &[SignalCandle]) -> Option<SignalBaseRate> {
    if candles.len() < 3 {
        return None;
    }
    let risk_pct = (signal.entry - signal.stop).abs() / signal.entry;
    let reward_pct = (signal.target - signal.entry).abs() / signal.entry;
    let duration = signal.expires_at - signal.emitted_at;
    if !(risk_pct > 0.0) || !(reward_pct > 0.0) || duration <= 0 {
        return None;
    }
    let mut samples = 0_u64;
    let mut wins = 0_u64;
    for i in 0..candles.len() {
        let Some(next) = candles.get(i + 1) else { continue };
        if !(next.open > 0.0) {
            continue;
        }
        let entry = next.open;
        let emitted_at = next.time;
        let stop = if signal.direction.is_long() {
            entry * (1.0 - risk_pct)
        } else {
            entry * (1.0 + risk_pct)
        };
        let target = if signal.direction.is_long() {
            entry * (1.0 + reward_pct)
        } else {
            entry * (1.0 - reward_pct)
        };
        let bracket = SignalBracket {
            direction: signal.direction,
            entry,
            stop,
            target,
            emitted_at,
            expires_at: emitted_at.saturating_add(duration),
        };
        let draft = resolve_signal(&bracket, candles, &[], bracket.expires_at);
        // No result means the candles end too early. That is not a sample, and must not count as a
        // loss.
        let Some(draft) = draft else { continue };
        if draft.status == ResolvedStatus::NeverTriggered && draft.used_bar_times.is_empty() {
            continue;
        }
        samples += 1;
        if draft.status == ResolvedStatus::Won {
            wins += 1;
        }
    }
    if samples == 0 {
        return None;
    }
    Some(SignalBaseRate {
        samples: Some(samples),
        hit_rate: Some(wins as f64 / samples as f64),
        horizon_bars: Some(js_round(duration as f64 / SIGNAL_BAR_MS as f64) as u64),
        risk_pct: Some(risk_pct),
        reward_pct: Some(reward_pct),
        rule_hit_rate: None,
        rule_fills: None,
        rule_expectancy_r: None,
    })
}

fn sma20(closes: &[f64]) -> Vec<f64> {
    let mut out = Vec::with_capacity(closes.len());
    let mut sum = 0.0_f64;
    for (i, close) in closes.iter().enumerate() {
        sum += *close;
        if i >= SMA_PERIOD {
            sum -= closes[i - SMA_PERIOD];
        }
        out.push(if i >= SMA_PERIOD - 1 { sum / SMA_PERIOD as f64 } else { f64::NAN });
    }
    out
}

/// One lane: a long at the close of each entry bar, settled like a signal. `outcome_rs` is in entry
/// order.
pub fn resolve_long_lane(rule: &str, candles: &[SignalCandle], entry_indices: &[usize]) -> LongLane {
    let mut signals = 0_usize;
    let mut fills = 0_usize;
    let mut wins = 0_usize;
    let mut outcome_rs: Vec<f64> = Vec::new();
    // A window of the bars the bracket can live in keeps a 30-day replay linear.
    let span = (BASELINE_HORIZON_BARS + 2) as usize;
    for &i in entry_indices {
        let Some(bar) = candles.get(i) else { continue };
        let entry = bar.close;
        if !(entry.is_finite() && entry > 0.0) {
            continue;
        }
        signals += 1;
        // One ms before the next bar, so that the signal's own bar cannot settle it.
        let emitted_at = bar.time + SIGNAL_BAR_MS - 1;
        let bracket = SignalBracket {
            direction: SignalDirection::Long,
            entry,
            stop: entry * (1.0 - BASELINE_STOP_PCT),
            target: entry * (1.0 + BASELINE_REWARD_PCT),
            emitted_at,
            expires_at: emitted_at + BASELINE_HORIZON_BARS * SIGNAL_BAR_MS,
        };
        let end = (i + span).min(candles.len());
        let draft = resolve_signal(&bracket, &candles[i..end], &[], bracket.expires_at);
        let Some(draft) = draft else { continue };
        if draft.status == ResolvedStatus::NeverTriggered {
            continue;
        }
        fills += 1;
        if draft.status == ResolvedStatus::Won {
            wins += 1;
        }
        outcome_rs.push(draft.outcome_r);
    }
    LongLane {
        rule: rule.to_string(),
        signals,
        fills,
        hit_rate: if fills > 0 { Some(wins as f64 / fills as f64) } else { None },
        expectancy_r: if fills > 0 {
            Some(outcome_rs.iter().sum::<f64>() / fills as f64)
        } else {
            None
        },
        outcome_rs,
    }
}

/// The bars where the fixed rule enters: a 5m close crossing above SMA20.
pub fn momentum_entry_indices(candles: &[SignalCandle]) -> Vec<usize> {
    let closes: Vec<f64> = candles.iter().map(|c| c.close).collect();
    let sma = sma20(&closes);
    let mut out = Vec::new();
    for i in SMA_PERIOD..candles.len() {
        // A cross, not a state: entering on every above-bar would stack dozens
        // of overlapping brackets on one trend.
        if closes[i] > sma[i] && closes[i - 1] <= sma[i - 1] {
            out.push(i);
        }
    }
    out
}

/// The fixed rule, resolved per entry by the ledger's own resolver.
/// `None` when the tape is too short to be a sample.
pub fn momentum_baseline_for(candles: &[SignalCandle]) -> Option<BaselineLane> {
    if candles.len() < MIN_TAPE_BARS {
        return None;
    }
    let lane = resolve_long_lane(BASELINE_RULE, candles, &momentum_entry_indices(candles));
    Some(BaselineLane {
        rule: lane.rule,
        signals: lane.signals,
        fills: lane.fills,
        hit_rate: lane.hit_rate,
        expectancy_r: lane.expectancy_r,
    })
}
