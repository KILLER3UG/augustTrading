//! How a signal ended, read from the candles after it.

use crate::excursion::{extend_max, extend_min, signed_move};
use crate::math::js_round;

use super::{FEE_TAKER_BPS, SIGNAL_BAR_MS, SIGNAL_DRILL_BAR_MS, SLIPPAGE_BPS};
use super::types::{
    ResolutionDraft, ResolvePath, ResolvedStatus, SignalBracket, SignalCandle, SignalDirection,
    SignalLevels,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SignalSide {
    Stop,
    Target,
    Both,
    None,
}

#[derive(Clone, Copy, Debug)]
struct StopExit {
    gap: bool,
    exit_price: f64,
    gross_r: f64,
}

/// Why a bracket is unusable, or `None` when it is valid.
pub fn bracket_error(levels: &SignalLevels, direction: SignalDirection) -> Option<&'static str> {
    let prices = [levels.entry, levels.stop, levels.target];
    if !prices.iter().all(|v| v.is_finite() && *v > 0.0) {
        return Some("entry, stop and target must be positive prices");
    }
    if levels.entry == levels.stop {
        return Some("entry and stop are the same price — there is no risk distance");
    }
    if levels.entry == levels.target {
        return Some("entry and target are the same price — there is no reward distance");
    }
    if direction.is_long() && !(levels.stop < levels.entry && levels.entry < levels.target) {
        return Some("a long needs stop < entry < target");
    }
    if direction.is_short() && !(levels.target < levels.entry && levels.entry < levels.stop) {
        return Some("a short needs target < entry < stop");
    }
    None
}

/// The risk distance in price units.
pub fn risk_per_unit(levels: &SignalLevels) -> f64 {
    (levels.entry - levels.stop).abs()
}

/// The plan's stop distance as a percent of price; `0` when unmeasurable.
pub fn stop_distance_percent(entry: f64, stop_loss: f64) -> f64 {
    if !entry.is_finite() || !stop_loss.is_finite() || entry <= 0.0 || stop_loss <= 0.0 {
        return 0.0;
    }
    ((entry - stop_loss).abs() / entry) * 100.0
}

fn round4(v: f64) -> f64 {
    js_round(v * 10_000.0) / 10_000.0
}

fn round6(v: f64) -> f64 {
    js_round(v * 1_000_000.0) / 1_000_000.0
}

/// Cost of both sides in R. Zero when the distance to the stop can't be measured.
#[allow(clippy::neg_cmp_op_on_partial_ord)] // NaN-aware guard: NaN risk distance is "not measurable".
pub fn signal_round_trip_cost_r(levels: &SignalLevels) -> f64 {
    if !(risk_per_unit(levels) > 0.0) {
        return 0.0;
    }
    let pct = stop_distance_percent(levels.entry, levels.stop);
    if !pct.is_finite() || pct <= 0.0 {
        return 0.0;
    }
    let cost_fraction = (FEE_TAKER_BPS * 2.0 + SLIPPAGE_BPS) / 10_000.0;
    round4(cost_fraction / (pct / 100.0))
}

fn touches(candle: &SignalCandle, direction: SignalDirection, price: f64) -> bool {
    if direction.is_long() {
        candle.low <= price
    } else {
        candle.high >= price
    }
}

/// A long's target is reached by the high, a short's by the low: the opposite of `touches`.
fn touches_target(candle: &SignalCandle, direction: SignalDirection, price: f64) -> bool {
    if direction.is_long() {
        candle.high >= price
    } else {
        candle.low <= price
    }
}

fn side_of(candle: &SignalCandle, direction: SignalDirection, levels: &SignalLevels) -> SignalSide {
    let stop = touches(candle, direction, levels.stop);
    let target = touches_target(candle, direction, levels.target);
    if stop && target {
        SignalSide::Both
    } else if stop {
        SignalSide::Stop
    } else if target {
        SignalSide::Target
    } else {
        SignalSide::None
    }
}

/// The 1m bars inside a longer bar, or `None` when minutes are missing.
fn drill_for(bar: &SignalCandle, drill: &[SignalCandle]) -> Option<Vec<SignalCandle>> {
    let want = SIGNAL_BAR_MS / SIGNAL_DRILL_BAR_MS;
    let end = bar.time.saturating_add(SIGNAL_BAR_MS);
    let inside: Vec<SignalCandle> =
        drill.iter().copied().filter(|c| c.time >= bar.time && c.time < end).collect();
    if inside.len() as i64 != want {
        return None;
    }
    for pair in inside.windows(2) {
        if pair[1].time - pair[0].time != SIGNAL_DRILL_BAR_MS {
            return None;
        }
    }
    Some(inside)
}

/// Price and R of a stop exit on `bar`. With `apply_gap`, a bar that opened past the stop fills at
/// its open. Without it (the entry bar) the fill is the stop price, exactly -1R.
fn stop_exit(
    bar: &SignalCandle,
    direction: SignalDirection,
    levels: &SignalLevels,
    risk: f64,
    apply_gap: bool,
) -> StopExit {
    let gap = apply_gap
        && if direction.is_long() {
            bar.open < levels.stop
        } else {
            bar.open > levels.stop
        };
    let exit_price = if gap { bar.open } else { levels.stop };
    let gross_r = if direction.is_long() {
        (exit_price - levels.entry) / risk
    } else {
        (levels.entry - exit_price) / risk
    };
    StopExit { gap, exit_price, gross_r }
}

#[allow(clippy::too_many_arguments)]
fn record_bar(
    bar: &SignalCandle,
    is_long: bool,
    entry: f64,
    risk: f64,
    target_r: f64,
    cap_win: bool,
    cap_loss: bool,
    mfe: &mut f64,
    mae: &mut f64,
) {
    let (fav_price, adv_price) = if is_long { (bar.high, bar.low) } else { (bar.low, bar.high) };
    let r_of = |price: f64| signed_move(is_long, entry, price) / risk;
    let mut fav_r = r_of(fav_price);
    let mut adv_r = r_of(adv_price);
    if cap_win {
        fav_r = fav_r.min(target_r);
    }
    if cap_loss {
        adv_r = adv_r.max(-1.0);
    }
    extend_max(mfe, fav_r);
    extend_min(mae, adv_r);
}

struct ExcursionArgs<'a> {
    bars: &'a [SignalCandle],
    trigger_index: usize,
    exit_index: usize,
    direction: SignalDirection,
    levels: SignalLevels,
    risk: f64,
    status: ResolvedStatus,
    exit_gross_r: f64,
    ambiguous: bool,
    gap_adjusted: bool,
    drill_minutes_up_to_exit: Option<&'a [SignalCandle]>,
}

/// Peak favorable (>= 0) and adverse (<= 0) excursion over the held window.
fn compute_excursion_r(args: ExcursionArgs<'_>) -> (f64, f64) {
    let ExcursionArgs {
        bars,
        trigger_index,
        exit_index,
        direction,
        levels,
        risk,
        status,
        exit_gross_r,
        ambiguous,
        gap_adjusted,
        drill_minutes_up_to_exit,
    } = args;
    let is_long = direction.is_long();
    let target_r = (levels.target - levels.entry).abs() / risk;
    let mut mfe = 0.0_f64;
    let mut mae = 0.0_f64;

    for bar in bars.iter().take(exit_index).skip(trigger_index) {
        record_bar(bar, is_long, levels.entry, risk, target_r, false, false, &mut mfe, &mut mae);
    }

    if let Some(exit_bar) = bars.get(exit_index) {
        if gap_adjusted {
            if exit_gross_r < mae {
                mae = exit_gross_r;
            }
        } else if ambiguous {
            mae = mae.min(-1.0);
        } else if let Some(minutes) = drill_minutes_up_to_exit.filter(|m| !m.is_empty()) {
            for (k, minute) in minutes.iter().enumerate() {
                let is_last = k == minutes.len() - 1;
                record_bar(
                    minute,
                    is_long,
                    levels.entry,
                    risk,
                    target_r,
                    is_last && status == ResolvedStatus::Won,
                    is_last && status == ResolvedStatus::Lost,
                    &mut mfe,
                    &mut mae,
                );
            }
            if status == ResolvedStatus::Won {
                mfe = mfe.max(target_r);
            }
            if status == ResolvedStatus::Lost {
                mae = mae.min(exit_gross_r);
            }
        } else if status == ResolvedStatus::Won {
            record_bar(exit_bar, is_long, levels.entry, risk, target_r, true, false, &mut mfe, &mut mae);
            mfe = mfe.max(target_r);
        } else if status == ResolvedStatus::Lost {
            record_bar(exit_bar, is_long, levels.entry, risk, target_r, false, true, &mut mfe, &mut mae);
            mae = mae.min(exit_gross_r);
        } else {
            record_bar(exit_bar, is_long, levels.entry, risk, target_r, false, false, &mut mfe, &mut mae);
        }
    }

    (round6(mfe.max(0.0)), round6(mae.min(0.0)))
}

fn entry_open_r(direction: SignalDirection, open: f64, entry: f64, risk: f64) -> f64 {
    signed_move(direction.is_long(), entry, open) / risk
}

/// Settle one signal, or return `None` while it is open. The candles must be closed and in order.
/// `now` is the current time.
pub fn resolve_signal(
    signal: &SignalBracket,
    coarse: &[SignalCandle],
    drill: &[SignalCandle],
    now: i64,
) -> Option<ResolutionDraft> {
    let levels = signal.levels();
    if bracket_error(&levels, signal.direction).is_some() {
        return None;
    }
    let window_end = signal.expires_at.min(now);
    let bars: Vec<SignalCandle> = coarse
        .iter()
        .copied()
        .filter(|c| {
            c.time >= signal.emitted_at
                && c.time.saturating_add(SIGNAL_BAR_MS) <= window_end
                && c.high.is_finite()
                && c.low.is_finite()
                && c.close.is_finite()
        })
        .collect();
    if bars.is_empty() {
        return if now >= signal.expires_at {
            Some(ResolutionDraft {
                status: ResolvedStatus::NeverTriggered,
                gross_r: 0.0,
                fee_r: 0.0,
                outcome_r: 0.0,
                used_bar_times: Vec::new(),
                path: ResolvePath::Bar,
                ambiguous: false,
                triggered_at: None,
                exit_at: None,
                exit_price: None,
                gap_adjusted: None,
                entry_open_r: None,
                exit_open_r: None,
                mfe_r: None,
                mae_r: None,
            })
        } else {
            None
        };
    }

    let fee_r = signal_round_trip_cost_r(&levels);
    let risk = risk_per_unit(&levels);
    let Some(trigger_index) = bars.iter().position(|c| touches(c, signal.direction, levels.entry)) else {
        if now < signal.expires_at {
            return None;
        }
        return Some(ResolutionDraft {
            status: ResolvedStatus::NeverTriggered,
            gross_r: 0.0,
            fee_r: 0.0,
            outcome_r: 0.0,
            used_bar_times: bars.iter().map(|c| c.time).collect(),
            path: ResolvePath::Bar,
            ambiguous: false,
            triggered_at: None,
            exit_at: None,
            exit_price: None,
            gap_adjusted: None,
            entry_open_r: None,
            exit_open_r: None,
            mfe_r: None,
            mae_r: None,
        });
    };

    let trigger = bars[trigger_index];
    let entry_open = entry_open_r(signal.direction, trigger.open, signal.entry, risk);

    for i in trigger_index..bars.len() {
        let bar = bars[i];
        let side = side_of(&bar, signal.direction, &levels);
        if side == SignalSide::None {
            continue;
        }
        let used_bar_times: Vec<i64> = bars[trigger_index..=i].iter().map(|c| c.time).collect();

        if side != SignalSide::Both {
            let win = side == SignalSide::Target;
            let se = if win {
                StopExit {
                    gap: false,
                    exit_price: signal.target,
                    gross_r: (signal.target - signal.entry).abs() / risk,
                }
            } else {
                // The gap rule applies only AFTER the position exists; the
                // trigger bar keeps the stop-price birth-tick convention.
                stop_exit(&bar, signal.direction, &levels, risk, i > trigger_index)
            };
            let status = if win { ResolvedStatus::Won } else { ResolvedStatus::Lost };
            let (mfe_r, mae_r) = compute_excursion_r(ExcursionArgs {
                bars: &bars,
                trigger_index,
                exit_index: i,
                direction: signal.direction,
                levels,
                risk,
                status,
                exit_gross_r: se.gross_r,
                ambiguous: false,
                gap_adjusted: se.gap,
                drill_minutes_up_to_exit: None,
            });
            return Some(ResolutionDraft {
                status,
                gross_r: se.gross_r,
                fee_r,
                outcome_r: se.gross_r - fee_r,
                used_bar_times,
                path: ResolvePath::Bar,
                ambiguous: false,
                triggered_at: Some(trigger.time),
                exit_at: Some(bar.time),
                exit_price: Some(se.exit_price),
                gap_adjusted: se.gap.then_some(true),
                entry_open_r: Some(entry_open),
                exit_open_r: Some(entry_open_r(signal.direction, bar.open, signal.entry, risk)),
                mfe_r: Some(mfe_r),
                mae_r: Some(mae_r),
            });
        }

        // A later bar that opened past the stop: the stop came first, whatever the rest of the bar
        // did.
        if i > trigger_index {
            let se = stop_exit(&bar, signal.direction, &levels, risk, true);
            if se.gap {
                let (mfe_r, mae_r) = compute_excursion_r(ExcursionArgs {
                    bars: &bars,
                    trigger_index,
                    exit_index: i,
                    direction: signal.direction,
                    levels,
                    risk,
                    status: ResolvedStatus::Lost,
                    exit_gross_r: se.gross_r,
                    ambiguous: false,
                    gap_adjusted: true,
                    drill_minutes_up_to_exit: None,
                });
                return Some(ResolutionDraft {
                    status: ResolvedStatus::Lost,
                    gross_r: se.gross_r,
                    fee_r,
                    outcome_r: se.gross_r - fee_r,
                    used_bar_times,
                    path: ResolvePath::Bar,
                    ambiguous: false,
                    triggered_at: Some(trigger.time),
                    exit_at: Some(bar.time),
                    exit_price: Some(se.exit_price),
                    gap_adjusted: Some(true),
                    entry_open_r: Some(entry_open),
                    exit_open_r: Some(entry_open_r(signal.direction, bar.open, signal.entry, risk)),
                    mfe_r: Some(mfe_r),
                    mae_r: Some(mae_r),
                });
            }
        }

        // Both levels inside one coarse bar: try to order them on 1m data.
        let minutes = drill_for(&bar, drill);
        let mut path = ResolvePath::Bar;
        if let Some(minutes) = minutes {
            path = ResolvePath::OneMinute;
            // On the entry bar, a target before the first touch of the entry does not count,
            // because there was no position yet.
            let mut entry_seen = i > trigger_index;
            for (m_idx, minute) in minutes.iter().enumerate() {
                if !entry_seen {
                    if !touches(minute, signal.direction, levels.entry) {
                        continue;
                    }
                    entry_seen = true;
                }
                // The gap rule at minute granularity (post-trigger bars).
                if i > trigger_index {
                    let mse = stop_exit(minute, signal.direction, &levels, risk, true);
                    if mse.gap {
                        let (mfe_r, mae_r) = compute_excursion_r(ExcursionArgs {
                            bars: &bars,
                            trigger_index,
                            exit_index: i,
                            direction: signal.direction,
                            levels,
                            risk,
                            status: ResolvedStatus::Lost,
                            exit_gross_r: mse.gross_r,
                            ambiguous: false,
                            gap_adjusted: true,
                            drill_minutes_up_to_exit: Some(&minutes[..m_idx]),
                        });
                        return Some(ResolutionDraft {
                            status: ResolvedStatus::Lost,
                            gross_r: mse.gross_r,
                            fee_r,
                            outcome_r: mse.gross_r - fee_r,
                            used_bar_times,
                            path,
                            ambiguous: false,
                            triggered_at: Some(trigger.time),
                            exit_at: Some(bar.time),
                            exit_price: Some(mse.exit_price),
                            gap_adjusted: Some(true),
                            entry_open_r: None,
                            exit_open_r: None,
                            mfe_r: Some(mfe_r),
                            mae_r: Some(mae_r),
                        });
                    }
                }
                let m_side = side_of(minute, signal.direction, &levels);
                if m_side == SignalSide::None {
                    continue;
                }
                if m_side == SignalSide::Both {
                    break; // still unknowable, stop-first
                }
                let win = m_side == SignalSide::Target;
                let exit_price = if win { signal.target } else { signal.stop };
                let gross_r = if win { (signal.target - signal.entry).abs() / risk } else { -1.0 };
                let status = if win { ResolvedStatus::Won } else { ResolvedStatus::Lost };
                let (mfe_r, mae_r) = compute_excursion_r(ExcursionArgs {
                    bars: &bars,
                    trigger_index,
                    exit_index: i,
                    direction: signal.direction,
                    levels,
                    risk,
                    status,
                    exit_gross_r: gross_r,
                    ambiguous: false,
                    gap_adjusted: false,
                    drill_minutes_up_to_exit: Some(&minutes[..=m_idx]),
                });
                return Some(ResolutionDraft {
                    status,
                    gross_r,
                    fee_r,
                    outcome_r: gross_r - fee_r,
                    used_bar_times,
                    path,
                    ambiguous: false,
                    triggered_at: Some(trigger.time),
                    exit_at: Some(bar.time),
                    exit_price: Some(exit_price),
                    gap_adjusted: None,
                    entry_open_r: Some(entry_open),
                    exit_open_r: Some(entry_open_r(signal.direction, minute.open, signal.entry, risk)),
                    mfe_r: Some(mfe_r),
                    mae_r: Some(mae_r),
                });
            }
        }

        let (mfe_r, mae_r) = compute_excursion_r(ExcursionArgs {
            bars: &bars,
            trigger_index,
            exit_index: i,
            direction: signal.direction,
            levels,
            risk,
            status: ResolvedStatus::Lost,
            exit_gross_r: -1.0,
            ambiguous: true,
            gap_adjusted: false,
            drill_minutes_up_to_exit: None,
        });
        return Some(ResolutionDraft {
            status: ResolvedStatus::Lost,
            gross_r: -1.0,
            fee_r,
            outcome_r: -1.0 - fee_r,
            used_bar_times,
            path,
            ambiguous: true,
            triggered_at: Some(trigger.time),
            exit_at: Some(bar.time),
            exit_price: Some(signal.stop),
            gap_adjusted: None,
            entry_open_r: Some(entry_open),
            exit_open_r: Some(entry_open_r(signal.direction, bar.open, signal.entry, risk)),
            mfe_r: Some(mfe_r),
            mae_r: Some(mae_r),
        });
    }

    if now < signal.expires_at {
        return None;
    }

    // Nothing hit by expiry: mark the last closed bar's close.
    let last = bars[bars.len() - 1];
    let mark_r = if signal.direction.is_long() {
        (last.close - signal.entry) / risk
    } else {
        (signal.entry - last.close) / risk
    };
    let (mfe_r, mae_r) = compute_excursion_r(ExcursionArgs {
        bars: &bars,
        trigger_index,
        exit_index: bars.len() - 1,
        direction: signal.direction,
        levels,
        risk,
        status: ResolvedStatus::Expired,
        exit_gross_r: mark_r,
        ambiguous: false,
        gap_adjusted: false,
        drill_minutes_up_to_exit: None,
    });
    Some(ResolutionDraft {
        status: ResolvedStatus::Expired,
        gross_r: mark_r,
        fee_r,
        outcome_r: mark_r - fee_r,
        used_bar_times: bars[trigger_index..].iter().map(|c| c.time).collect(),
        path: ResolvePath::Bar,
        ambiguous: false,
        triggered_at: Some(trigger.time),
        exit_at: Some(last.time),
        exit_price: Some(last.close),
        gap_adjusted: None,
        entry_open_r: Some(entry_open),
        exit_open_r: Some(entry_open_r(signal.direction, last.open, signal.entry, risk)),
        mfe_r: Some(mfe_r),
        mae_r: Some(mae_r),
    })
}
