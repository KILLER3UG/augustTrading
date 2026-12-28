//! Walks through the candles, takes each trigger as a trade and counts the results.

use crate::excursion::{extend_max, signed_move};
use crate::js::js_round;
use crate::market::{atr_series, round_trip_cost_r, to_precision, Kline};
use crate::math::FEE_TAKER_BPS;
use crate::signals::wilson_interval_95;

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

/// `sessionConvention.utcDayStart`.
pub(super) fn utc_day_start(ms: f64) -> f64 {
    (ms / 86_400_000.0).floor() * 86_400_000.0
}

const ATR_BARS: usize = 14;
/// How many candles, up to the trigger, a detector gets.
const PREFIX_BARS: usize = 130;
/// With fewer trades than this, the result proves nothing.
const MIN_SAMPLE: usize = 5;

struct TradeRules {
    stop_atr_mult: f64,
    target_r: f64,
    max_hold_bars: usize,
}

/// Follows a trade from the open of `entry_index` until stop, target or time limit. `None` when
/// there is no usable price.
fn replay_trade(
    candles: &[Kline],
    entry_index: usize,
    direction: TradeSide,
    atr: f64,
    rules: &TradeRules,
) -> Option<SetupReplayOccurrence> {
    let target_r = rules.target_r;
    let entry = candles[entry_index].open;
    let risk = atr * rules.stop_atr_mult;
    if entry.is_nan() || entry <= 0.0 || risk.is_nan() || risk <= 0.0 {
        return None;
    }
    let is_long = direction == TradeSide::Long;
    let r_at = |price: f64| signed_move(is_long, entry, price) / risk;
    let stop = if is_long { entry - risk } else { entry + risk };
    let target = if is_long { entry + risk * target_r } else { entry - risk * target_r };

    let mut exit_index = candles.len().min(entry_index + rules.max_hold_bars) - 1;
    let mut exit_reason = ExitReason::Timeout;
    let mut gross_r = r_at(candles[exit_index].close);
    let mut mfe_r = 0.0_f64;
    let mut mae_r = 0.0_f64;
    for (i, bar) in candles.iter().enumerate().take(exit_index + 1).skip(entry_index) {
        let (best, worst) = if is_long { (bar.high, bar.low) } else { (bar.low, bar.high) };
        extend_max(&mut mae_r, -r_at(worst));
        // The stop first: when a bar touches both, it counts as a loss, and its best price does not
        // count.
        let is_stopped = if is_long { bar.low <= stop } else { bar.high >= stop };
        if is_stopped {
            (exit_index, exit_reason, gross_r, mae_r) = (i, ExitReason::Stop, -1.0, 1.0);
            break;
        }
        extend_max(&mut mfe_r, r_at(best));
        let is_target = if is_long { bar.high >= target } else { bar.low <= target };
        if is_target {
            (exit_index, exit_reason, gross_r, mfe_r) = (i, ExitReason::Target, target_r, target_r);
            break;
        }
    }

    let fee_r = round_trip_cost_r((risk / entry) * 100.0).cost_r.unwrap_or(0.0);
    Some(SetupReplayOccurrence {
        trigger_time: candles[entry_index - 1].time,
        entry_time: candles[entry_index].time,
        direction,
        entry: round_px(entry),
        stop: round_px(stop),
        target: round_px(target),
        exit_reason,
        bars_held: exit_index - entry_index + 1,
        gross_r: round4(gross_r),
        net_r: round4(gross_r - fee_r),
        mfe_r: round4(mfe_r.min(target_r)),
        mae_r: round4(mae_r.min(1.0)),
    })
}

/// Every trade the setup would have given, one at a time.
fn replay_trades(
    candles: &[Kline],
    setup: ReplaySetupName,
    direction: ReplayDirection,
    rules: &TradeRules,
) -> Vec<SetupReplayOccurrence> {
    let column = |of: fn(&Kline) -> f64| candles.iter().map(of).collect::<Vec<f64>>();
    let atrs = atr_series(&column(|c| c.high), &column(|c| c.low), &column(|c| c.close), ATR_BARS);
    let mut trades: Vec<SetupReplayOccurrence> = Vec::new();
    // The last bar can't trigger, because no bar follows it to enter on.
    let mut next = 24;
    while next < candles.len() - 1 {
        let i = next;
        next += 1;
        let Some(atr) = atrs[i].filter(|atr| *atr > 0.0) else { continue };
        let prefix = &candles[(i + 1).saturating_sub(PREFIX_BARS)..=i];
        let Some(found) = evaluate_setup_at_prefix(setup, prefix, atr) else { continue };
        let side = if found.side == Side::Long { TradeSide::Long } else { TradeSide::Short };
        let is_wanted = match direction {
            ReplayDirection::Both => true,
            ReplayDirection::Long => side == TradeSide::Long,
            ReplayDirection::Short => side == TradeSide::Short,
        };
        if !is_wanted {
            continue;
        }
        if let Some(trade) = replay_trade(candles, i + 1, side, atr, rules) {
            next += trade.bars_held;
            trades.push(trade);
        }
    }
    trades
}

/// Runs the setup over the candles. Twin of `runSetupReplay` in `setupReplayCore.ts`: change both.
pub fn run_setup_replay(raw_candles: &[Kline], input: &SetupReplayInput) -> SetupReplayResult {
    let Some(setup) = ReplaySetupName::parse(&input.setup) else {
        return SetupReplayResult::Error(SetupReplayError {
            error: ReplayErrorKind::UnknownSetup,
            message: format!(
                "Unknown setup \"{}\". Supported setups: {}.",
                input.setup,
                REPLAY_SUPPORTED_SETUPS.join(", ")
            ),
            supported_setups: Some(REPLAY_SUPPORTED_SETUPS.to_vec()),
        });
    };
    let lookback_bars = js_round(clamp(input.lookback_bars.unwrap_or(500.0), 200.0, 1000.0)) as usize;
    let candles = &raw_candles[raw_candles.len().saturating_sub(lookback_bars)..];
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

    let direction = input.direction.unwrap_or(ReplayDirection::Both);
    let rules = TradeRules {
        stop_atr_mult: clamp(input.stop_atr_mult.unwrap_or(1.5), 0.5, 5.0),
        target_r: clamp(input.target_r.unwrap_or(2.0), 0.5, 10.0),
        max_hold_bars: js_round(clamp(input.max_hold_bars.unwrap_or(48.0), 5.0, 200.0)) as usize,
    };
    let trades = replay_trades(candles, setup, direction, &rules);

    let sample_count = trades.len();
    let count_exits = |reason| trades.iter().filter(|t| t.exit_reason == reason).count();
    let column = |of: fn(&SetupReplayOccurrence) -> f64| trades.iter().map(of).collect::<Vec<f64>>();
    let average = |of: fn(&SetupReplayOccurrence) -> f64| {
        (sample_count > 0).then(|| round4(column(of).iter().sum::<f64>() / sample_count as f64))
    };
    let wins = trades.iter().filter(|t| t.net_r > 0.0).count();
    let sufficient_sample = sample_count >= MIN_SAMPLE;
    SetupReplayResult::Success(Box::new(SetupReplaySuccess {
        setup,
        symbol: input.symbol.clone(),
        interval: input.interval.clone(),
        direction,
        bars_scanned: candles.len(),
        sample_count,
        wins,
        losses: sample_count - wins,
        target_hits: count_exits(ExitReason::Target),
        stop_hits: count_exits(ExitReason::Stop),
        timeouts: count_exits(ExitReason::Timeout),
        win_rate: (sample_count > 0).then(|| round4(wins as f64 / sample_count as f64)),
        wilson95_ci: wilson_interval_95(wins, sample_count)
            .map(|w| WilsonInterval { low: round4(w.low), high: round4(w.high) }),
        gross_expectancy_r: average(|t| t.gross_r),
        net_expectancy_r: average(|t| t.net_r),
        round_trip_fee_rate: (2.0 * FEE_TAKER_BPS) / 10_000.0,
        median_mfe_r: median(&column(|t| t.mfe_r)),
        median_mae_r: median(&column(|t| t.mae_r)),
        avg_bars_to_resolve: average(|t| t.bars_held as f64),
        sufficient_sample,
        warning: (!sufficient_sample).then(|| {
            format!(
                "Insufficient sample (N={sample_count} < {MIN_SAMPLE}) — do not claim empirical edge from this replay."
            )
        }),
        recent_occurrences: trades[sample_count.saturating_sub(5)..].to_vec(),
    }))
}
