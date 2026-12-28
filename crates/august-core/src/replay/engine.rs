//! Walks through the candles, takes each trigger as a trade and counts the results.

use crate::js::js_round;
use crate::market::{round_trip_cost_r, to_precision, Kline};
use crate::math::FEE_TAKER_BPS;

use super::setups::{evaluate_setup_at_prefix, Side};
use super::types::{
    ExitReason, ReplayDirection, ReplayErrorKind, ReplaySetupName, SetupReplayError,
    SetupReplayInput, SetupReplayOccurrence, SetupReplayResult, SetupReplaySuccess, TradeSide,
    WilsonInterval, REPLAY_SUPPORTED_SETUPS,
};

fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
    hi.min(lo.max(v))
}

fn round4(v: f64) -> f64 {
    js_round(v * 10_000.0) / 10_000.0
}

fn round_px(v: f64) -> f64 {
    to_precision(v, 7)
}

fn median(xs: &[f64]) -> Option<f64> {
    if xs.is_empty() {
        return None;
    }
    let mut sorted = xs.to_vec();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let m = sorted.len() / 2;
    let raw = if sorted.len() % 2 == 1 { sorted[m] } else { (sorted[m - 1] + sorted[m]) / 2.0 };
    Some(round4(raw))
}

/// `signals/signalAccuracy.wilsonInterval95`.
fn wilson_interval95(wins: usize, n: usize) -> Option<WilsonInterval> {
    if n == 0 || wins > n {
        return None;
    }
    let z = 1.959_963_984_540_054_f64;
    let p = wins as f64 / n as f64;
    let denom = 1.0 + (z * z) / n as f64;
    let center = (p + (z * z) / (2.0 * n as f64)) / denom;
    let half = (z * ((p * (1.0 - p)) / n as f64 + (z * z) / (4.0 * n as f64 * n as f64)).sqrt()) / denom;
    Some(WilsonInterval { low: (center - half).max(0.0), high: (center + half).min(1.0) })
}

/// `sessionConvention.utcDayStart`.
pub(super) fn utc_day_start(ms: f64) -> f64 {
    (ms / 86_400_000.0).floor() * 86_400_000.0
}

/// Pure deterministic historical replay engine
/// (`setupReplayCore.runSetupReplay`).
pub fn run_setup_replay(raw_candles: &[Kline], input: &SetupReplayInput) -> SetupReplayResult {
    let setup = match ReplaySetupName::parse(&input.setup) {
        Some(s) => s,
        None => {
            return SetupReplayResult::Error(SetupReplayError {
                error: ReplayErrorKind::UnknownSetup,
                message: format!(
                    "Unknown setup \"{}\". Supported setups: {}.",
                    input.setup,
                    REPLAY_SUPPORTED_SETUPS.join(", ")
                ),
                supported_setups: Some(REPLAY_SUPPORTED_SETUPS.to_vec()),
            })
        }
    };

    let lookback_bars = js_round(clamp(input.lookback_bars.unwrap_or(500.0), 200.0, 1000.0)) as usize;
    let stop_atr_mult = clamp(input.stop_atr_mult.unwrap_or(1.5), 0.5, 5.0);
    let target_r = clamp(input.target_r.unwrap_or(2.0), 0.5, 10.0);
    let max_hold_bars = js_round(clamp(input.max_hold_bars.unwrap_or(48.0), 5.0, 200.0)) as usize;
    let direction = input.direction.unwrap_or(ReplayDirection::Both);
    let round_trip_fee_rate = (2.0 * FEE_TAKER_BPS) / 10_000.0;

    let candles: &[Kline] = if raw_candles.len() > lookback_bars {
        &raw_candles[raw_candles.len() - lookback_bars..]
    } else {
        raw_candles
    };

    if candles.len() < 40 {
        return SetupReplayResult::Error(SetupReplayError {
            error: ReplayErrorKind::InsufficientCandles,
            message: format!(
                "Need at least 40 closed candles for setup_replay (got {}).",
                candles.len()
            ),
            supported_setups: None,
        });
    }

    let mut occurrences: Vec<SetupReplayOccurrence> = Vec::new();
    let period = 14usize;
    let mut atr = 0.0f64;
    let mut tr_sum = 0.0f64;

    // Causal bar-by-bar loop: ATR and detector see ONLY candles[0..=i].
    let mut i = 0usize;
    while i < candles.len() - 1 {
        if i >= 1 {
            advance_atr(candles, i, period, &mut tr_sum, &mut atr);
        }

        // NaN-aware guard: NaN must fail the positivity check (TS parity).
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if i < 24 || !(atr > 0.0) {
            i += 1;
            continue;
        }

        // Bounded causal prefix ending strictly at bar `i`.
        let win_start = i.saturating_sub(129);
        let prefix = &candles[win_start..=i];
        let matched = match evaluate_setup_at_prefix(setup, prefix, atr) {
            Some(m) => m,
            None => {
                i += 1;
                continue;
            }
        };

        let match_dir = if matched.side == Side::Long { TradeSide::Long } else { TradeSide::Short };
        let direction_matches = match direction {
            ReplayDirection::Both => true,
            ReplayDirection::Long => match_dir == TradeSide::Long,
            ReplayDirection::Short => match_dir == TradeSide::Short,
        };
        if !direction_matches {
            i += 1;
            continue;
        }

        // Realistic entry at the NEXT bar's open (`i + 1`).
        let entry_bar_idx = i + 1;
        let entry_bar = candles[entry_bar_idx];
        let entry = entry_bar.open;
        let risk_dist = atr * stop_atr_mult;
        // NaN-aware guard: NaN entry or risk must abort (TS parity).
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if !(entry > 0.0) || !(risk_dist > 0.0) {
            i += 1;
            continue;
        }

        let is_long = match_dir == TradeSide::Long;
        let stop = if is_long { entry - risk_dist } else { entry + risk_dist };
        let target = if is_long { entry + risk_dist * target_r } else { entry - risk_dist * target_r };

        // Fee drag in R via the canonical round-trip cost model.
        let stop_distance_pct = (risk_dist / entry) * 100.0;
        let cost = round_trip_cost_r(stop_distance_pct);
        let fee_drag_r = cost
            .cost_r
            .unwrap_or_else(|| (entry * round_trip_fee_rate) / risk_dist);

        let max_exit_idx = (candles.len() - 1).min(entry_bar_idx + max_hold_bars - 1);
        let mut exit_idx = max_exit_idx;
        let mut exit_reason = ExitReason::Timeout;
        let mut gross_r = 0.0f64;
        let mut mfe_r = 0.0f64;
        let mut mae_r = 0.0f64;

        for (j, bar) in candles.iter().enumerate().take(max_exit_idx + 1).skip(entry_bar_idx) {
            let bar_fav = if is_long { (bar.high - entry) / risk_dist } else { (entry - bar.low) / risk_dist };
            let bar_adv = if is_long { (entry - bar.low) / risk_dist } else { (bar.high - entry) / risk_dist };
            if bar_adv > mae_r {
                mae_r = bar_adv;
            }

            let hit_stop = if is_long { bar.low <= stop } else { bar.high >= stop };
            let hit_target = if is_long { bar.high >= target } else { bar.low <= target };

            // CONSERVATIVE INTRABAR RESOLUTION: stop ALWAYS wins over target.
            if hit_stop {
                exit_idx = j;
                exit_reason = ExitReason::Stop;
                gross_r = -1.0;
                mae_r = 1.0; // a stop hit is exactly 1R of adverse excursion
                break;
            }
            if bar_fav > mfe_r {
                mfe_r = bar_fav;
            }
            if hit_target {
                exit_idx = j;
                exit_reason = ExitReason::Target;
                gross_r = target_r;
                mfe_r = target_r.min(mfe_r.max(target_r));
                break;
            }
        }

        if exit_reason == ExitReason::Timeout {
            let exit_price = candles[exit_idx].close;
            gross_r = if is_long { (exit_price - entry) / risk_dist } else { (entry - exit_price) / risk_dist };
        }

        let net_r = gross_r - fee_drag_r;
        let bars_held = exit_idx - entry_bar_idx + 1;

        occurrences.push(SetupReplayOccurrence {
            trigger_time: candles[i].time,
            entry_time: entry_bar.time,
            direction: match_dir,
            entry: round_px(entry),
            stop: round_px(stop),
            target: round_px(target),
            exit_reason,
            bars_held,
            gross_r: round4(gross_r),
            net_r: round4(net_r),
            mfe_r: round4(0.0f64.max(target_r.min(mfe_r))),
            mae_r: round4(0.0f64.max(1.0f64.min(mae_r))),
        });

        // NON-OVERLAPPING TRADES: advance past the resolved bar, catching ATR up.
        let mut k = i + 1;
        while k <= exit_idx && k < candles.len() {
            advance_atr(candles, k, period, &mut tr_sum, &mut atr);
            k += 1;
        }
        i = exit_idx + 1;
    }

    let sample_count = occurrences.len();
    let target_hits = occurrences.iter().filter(|o| o.exit_reason == ExitReason::Target).count();
    let stop_hits = occurrences.iter().filter(|o| o.exit_reason == ExitReason::Stop).count();
    let timeouts = occurrences.iter().filter(|o| o.exit_reason == ExitReason::Timeout).count();
    let wins = occurrences.iter().filter(|o| o.net_r > 0.0).count();
    let losses = sample_count - wins;
    let win_rate = if sample_count > 0 { Some(round4(wins as f64 / sample_count as f64)) } else { None };
    let wilson95_ci = if sample_count > 0 {
        wilson_interval95(wins, sample_count)
            .map(|w| WilsonInterval { low: round4(w.low), high: round4(w.high) })
    } else {
        None
    };
    let gross_expectancy_r = if sample_count > 0 {
        Some(round4(occurrences.iter().map(|o| o.gross_r).sum::<f64>() / sample_count as f64))
    } else {
        None
    };
    let net_expectancy_r = if sample_count > 0 {
        Some(round4(occurrences.iter().map(|o| o.net_r).sum::<f64>() / sample_count as f64))
    } else {
        None
    };
    let avg_bars_to_resolve = if sample_count > 0 {
        Some(round4(occurrences.iter().map(|o| o.bars_held as f64).sum::<f64>() / sample_count as f64))
    } else {
        None
    };
    let sufficient_sample = sample_count >= 5;
    let recent_occurrences = occurrences[occurrences.len().saturating_sub(5)..].to_vec();

    SetupReplayResult::Success(Box::new(SetupReplaySuccess {
        setup,
        symbol: input.symbol.clone(),
        interval: input.interval.clone(),
        direction,
        bars_scanned: candles.len(),
        sample_count,
        wins,
        losses,
        target_hits,
        stop_hits,
        timeouts,
        win_rate,
        wilson95_ci,
        gross_expectancy_r,
        net_expectancy_r,
        round_trip_fee_rate,
        median_mfe_r: median(&occurrences.iter().map(|o| o.mfe_r).collect::<Vec<_>>()),
        median_mae_r: median(&occurrences.iter().map(|o| o.mae_r).collect::<Vec<_>>()),
        avg_bars_to_resolve,
        sufficient_sample,
        warning: if !sufficient_sample {
            Some(format!(
                "Insufficient sample (N={sample_count} < 5) — do not claim empirical edge from this replay."
            ))
        } else {
            None
        },
        recent_occurrences,
    }))
}

/// One Wilder ATR step at bar `k` (the loop's incremental update).
fn advance_atr(candles: &[Kline], k: usize, period: usize, tr_sum: &mut f64, atr: &mut f64) {
    if k == 0 {
        return;
    }
    let c = candles[k];
    let prev = candles[k - 1];
    let tr = (c.high - c.low)
        .max((c.high - prev.close).abs())
        .max((c.low - prev.close).abs());
    if k <= period {
        *tr_sum += tr;
        if k == period {
            *atr = *tr_sum / period as f64;
        }
    } else {
        *atr = (*atr * (period as f64 - 1.0) + tr) / period as f64;
    }
}
