//! Port of `src/services/backtesting/outcomeEngine.ts` — the shared
//! trade-outcome engine behind post-mortem validation, backtest simulation
//! and auto-capture verification.
//!
//! The TypeScript module stays authoritative: `scripts/export-rust-parity-fixtures.ts`
//! replays literal inputs through it into
//! `crates/august-core/tests/fixtures/outcome_engine.json`, and the tests
//! below assert every case. Nothing is wired into `rustQuantBridge` yet.
//!
//! The canonical semantics, all pinned by the fixture:
//!  - the entry trigger is the first candle touching the entry level
//!    (limit-fill: a long fills coming DOWN, a short coming UP);
//!  - a resting stop fills before any target the SAME candle realizes, so a
//!    same-candle SL+TP is a LOSS;
//!  - an initial SL touch does NOT end the scan: price may recover inside the
//!    150% extended-SL zone and hit a target on a later candle;
//!  - a 150% zone breach before TP1 is a hard-stop LOSS;
//!  - TP1 scales out and moves the effective stop to breakeven; the 150% zone
//!    is disarmed and a later breakeven touch exits the remainder flat;
//!  - outcome priority is TP(s) → zone breach → SL touch → OPEN;
//!  - an inverted plan is never scored: `utils/levelOrder.ts` refuses it and
//!    the resolution is INVALID.
//!
//! JavaScript semantics handled explicitly:
//!  - `Math.max` PROPAGATES NaN (Rust's `f64::max` ignores it) and prefers
//!    `+0` over `-0`; [`js_max`] is the port used for `maxDrawdown`;
//!  - `Math.round` is [`js_round`] (half toward +∞), used by
//!    [`to_leveraged_excursion_pct`];
//!  - `new Date(ms).toISOString()` truncates fractional ms toward zero and
//!    throws outside ±8.64e15 ms; [`iso_timestamp`] truncates and returns an
//!    empty string instead of throwing;
//!  - a missing take-profit is `undefined` in the comparisons: modelled as
//!    NaN, which is never `> 0` and never touched by `high >= tp`;
//!  - `excludeFormingCandle` slices the last candle only when there is more
//!    than one, and only when the flag is truthy;
//!  - indices are JS numbers: [`compute_trade_excursions`] takes `f64`
//!    indices so `Number.isInteger` (including NaN) is modelled exactly;
//!  - `startIndex` in TS is any number: `-1` returns an untriggered result and
//!    any other out-of-range value throws on `klines[startIndex].time`. The
//!    port takes `Option<i64>` and returns the untriggered result for every
//!    index outside `[0, len)` instead of panicking.

use serde::{Deserialize, Serialize};

use crate::excursion::{extend_max, signed_move};
use crate::market::Kline;
use crate::math::{js_number_to_string, js_round, level_ordering_fixes, PlannedRiskDirection};

/// `Math.round(ms / 60000)` minutes folded into `h m`; the hours part only
/// shows when positive, so a negative duration reads `-1m`, exactly like TS.
pub fn format_duration_ms(ms: f64) -> String {
    let minutes = (ms / 60_000.0).floor();
    let hours = (minutes / 60.0).floor();
    let remaining_minutes = minutes % 60.0;
    if hours > 0.0 {
        format!(
            "{}h {}m",
            js_number_to_string(hours),
            js_number_to_string(remaining_minutes)
        )
    } else {
        format!("{}m", js_number_to_string(minutes))
    }
}

/// A take-profit level in hit order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ScanTpLevel {
    #[serde(rename = "TP1")]
    Tp1,
    #[serde(rename = "TP2")]
    Tp2,
    #[serde(rename = "TP3")]
    Tp3,
}

/// One banked target.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TradeScanHit {
    pub level: ScanTpLevel,
    pub price: f64,
    pub candle_index: usize,
    pub candle_time: String,
    /// Duration since the entry candle (entry-relative label).
    pub time_after_entry: String,
}

/// What one candle scan observed. Field-for-field the TS `TradeScanResult`;
/// `entry_triggered_at_index` keeps the TS `-1` sentinel and the optional
/// fields stay `None` where TS leaves the key off.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TradeScanResult {
    pub entry_triggered: bool,
    pub entry_triggered_at_index: i64,
    /// 150% extended-SL price (the hard-stop level before TP1).
    pub extended_sl_price: f64,
    pub max_drawdown: f64,
    pub sl_touched: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sl_touch_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sl_touch_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sl_touch_price: Option<f64>,
    pub extended_sl_exceeded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sl_exceeded_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sl_exceeded_time: Option<String>,
    /// Targets in hit order (TP1 before TP2 before TP3 within one candle).
    pub tp_hits: Vec<TradeScanHit>,
    /// TP1 hit → scale out; the effective stop moved to breakeven.
    pub breakeven_active: bool,
    pub breakeven_hit: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub breakeven_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub breakeven_time: Option<String>,
    /// The breakeven stop price (= entry); the resolution blends a
    /// TP1→breakeven exit as `(TP1 + breakeven) / 2`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub breakeven_price: Option<f64>,
    /// The plan's SL/TP ordering contradicts the direction even after the
    /// sanitizer: nothing triggered, and the resolution is INVALID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_invalid: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_invalid_reason: Option<String>,
}

/// The canonical verdict.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Outcome {
    #[serde(rename = "WIN")]
    Win,
    #[serde(rename = "LOSS")]
    Loss,
    #[serde(rename = "OPEN")]
    Open,
    #[serde(rename = "INVALID")]
    Invalid,
}

/// Which level the verdict names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum HitTarget {
    #[serde(rename = "NONE")]
    None,
    #[serde(rename = "SL")]
    Sl,
    #[serde(rename = "TP1")]
    Tp1,
    #[serde(rename = "TP2")]
    Tp2,
    #[serde(rename = "TP3")]
    Tp3,
}

/// The resolved outcome. Optional fields are absent exactly where TS leaves
/// them `undefined`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutcomeResolution {
    pub outcome: Outcome,
    pub hit_target: HitTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_price: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_candle_index: Option<usize>,
    /// Present when `outcome` is INVALID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invalid_reason: Option<String>,
}

/// Scan options (`{ excludeFormingCandle?, startIndex? }`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ScanOptions {
    /// Drop the final (still-forming) candle of live data.
    pub exclude_forming_candle: bool,
    /// The caller already resolved a multi-entry trigger: skip entry
    /// detection, treat this candle as the entry, and skip the fill-candle
    /// ambiguity gate. Any value outside `[0, len)` returns the untriggered
    /// result (TS throws for everything but `-1`).
    pub start_index: Option<i64>,
}

/// `Math.max`: NaN propagates, and equal zeros prefer `+0`.
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        return f64::NAN;
    }
    if a == b {
        return if a.is_sign_negative() { b } else { a };
    }
    if a > b {
        a
    } else {
        b
    }
}

/// `Number.isInteger`: a finite value with no fractional part.
fn js_is_integer(value: f64) -> bool {
    value.is_finite() && value.trunc() == value
}

/// Days since 1970-01-01 → proleptic Gregorian civil date (Howard Hinnant).
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// `new Date(ms).toISOString()` for the representable range. Fractional ms
/// truncate toward zero (Date's TimeClip); a non-finite or out-of-range value
/// reads `""` where JS throws a RangeError. Expanded years (`+010000`,
/// `-000001`) follow the ECMAScript format.
fn iso_timestamp(ms: f64) -> String {
    const DATE_LIMIT_MS: f64 = 8.64e15;
    if !ms.is_finite() || ms.abs() > DATE_LIMIT_MS {
        return String::new();
    }
    let ms = ms.trunc() as i64;
    let days = ms.div_euclid(86_400_000);
    let rest = ms.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    let hours = rest / 3_600_000;
    let minutes = (rest / 60_000) % 60;
    let seconds = (rest / 1_000) % 60;
    let millis = rest % 1_000;
    let year_text = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!("{year:+07}")
    };
    format!(
        "{year_text}-{month:02}-{day:02}T{hours:02}:{minutes:02}:{seconds:02}.{millis:03}Z"
    )
}

fn empty_scan(extended_sl_price: f64) -> TradeScanResult {
    TradeScanResult {
        entry_triggered: false,
        entry_triggered_at_index: -1,
        extended_sl_price,
        max_drawdown: 0.0,
        sl_touched: false,
        sl_touch_index: None,
        sl_touch_time: None,
        sl_touch_price: None,
        extended_sl_exceeded: false,
        sl_exceeded_index: None,
        sl_exceeded_time: None,
        tp_hits: Vec::new(),
        breakeven_active: false,
        breakeven_hit: false,
        breakeven_index: None,
        breakeven_time: None,
        breakeven_price: None,
        plan_invalid: None,
        plan_invalid_reason: None,
    }
}

/// The k-th take-profit, or NaN where TS destructures `undefined`.
fn tp_at(take_profits: &[f64], index: usize) -> f64 {
    take_profits.get(index).copied().unwrap_or(f64::NAN)
}

fn has_tp(hits: &[TradeScanHit], level: ScanTpLevel) -> bool {
    hits.iter().any(|hit| hit.level == level)
}

/// Scan candles for the entry trigger, SL/zone touches and TP hits under the
/// canonical semantics. Callers map the neutral result onto their own output.
pub fn scan_trade_outcome(
    klines: &[Kline],
    entry_price: f64,
    stop_loss: f64,
    take_profits: &[f64],
    is_long: bool,
    options: Option<ScanOptions>,
) -> TradeScanResult {
    let options = options.unwrap_or_default();
    let scan_klines: &[Kline] =
        if options.exclude_forming_candle && klines.len() > 1 { &klines[..klines.len() - 1] } else { klines };
    let tp1 = tp_at(take_profits, 0);
    let tp2 = tp_at(take_profits, 1);
    let tp3 = tp_at(take_profits, 2);

    let sl_distance = (entry_price - stop_loss).abs();
    let extended_sl_price = if is_long {
        stop_loss - sl_distance * 0.5
    } else {
        stop_loss + sl_distance * 0.5
    };

    // Inverted-plan refusal: the AI-boundary sanitizer already repairs
    // ordering, so a plan that still arrives inverted bypassed it. The
    // abs/zone math below cannot tell an inverted target from a real one, so
    // refuse to score instead of handing out a phantom same-candle win.
    let ordering: Vec<Option<f64>> = take_profits
        .iter()
        .map(|tp| Some(*tp).filter(|v| v.is_finite() && *v > 0.0))
        .collect();
    let refusal = level_ordering_fixes(
        if is_long { PlannedRiskDirection::Long } else { PlannedRiskDirection::Short },
        Some(entry_price).filter(|v| v.is_finite() && *v > 0.0),
        Some(stop_loss).filter(|v| v.is_finite() && *v > 0.0),
        &ordering,
    );
    if let Some(fixes) = refusal {
        let mut refused = empty_scan(extended_sl_price);
        refused.plan_invalid = Some(true);
        refused.plan_invalid_reason = Some(fixes.join("; "));
        return refused;
    }

    if scan_klines.is_empty() {
        return empty_scan(extended_sl_price);
    }

    // Entry trigger: first candle touching the entry level (limit fill).
    let entry_triggered_at_index: i64 = match options.start_index {
        Some(index) => index,
        None => scan_klines
            .iter()
            .position(|candle| {
                if is_long {
                    candle.low <= entry_price
                } else {
                    candle.high >= entry_price
                }
            })
            .map(|index| index as i64)
            .unwrap_or(-1),
    };
    if entry_triggered_at_index == -1 {
        return empty_scan(extended_sl_price);
    }
    // TS dereferences `scanKlines[startIndex]` here and throws for anything
    // outside the tape except -1 (handled above); refusing is the non-panic port.
    let Some(entry_index) =
        usize::try_from(entry_triggered_at_index).ok().filter(|index| *index < scan_klines.len())
    else {
        return empty_scan(extended_sl_price);
    };

    let mut result = empty_scan(extended_sl_price);
    result.entry_triggered = true;
    result.entry_triggered_at_index = entry_triggered_at_index;

    let entry_candle = &scan_klines[entry_index];
    let entry_candle_time = entry_candle.time;
    let time_label = |t: f64| format_duration_ms(t - entry_candle_time);

    // Order-aware entry-candle crediting: a limit fills SOMEWHERE inside its
    // candle, so a target printed on the same candle may have touched before
    // the fill. Only the fill candle is gated, and only when it did not open
    // already executable. `startIndex` callers hand us an already-filled
    // position, so their candle is never gated.
    let entry_candle_ambiguous = options.start_index.is_none()
        && !(if is_long {
            entry_candle.open <= entry_price
        } else {
            entry_candle.open >= entry_price
        });

    for i in entry_index..scan_klines.len() {
        let candle = &scan_klines[i];
        let candle_time = iso_timestamp(candle.time);
        let can_credit_tp = i != entry_index || !entry_candle_ambiguous;

        if is_long {
            let drawdown = (entry_price - candle.low) / entry_price * 100.0;
            result.max_drawdown = js_max(result.max_drawdown, drawdown);

            // 150% zone exceeded: hard-stop LOSS (disarmed after TP1).
            if !result.breakeven_active && candle.low <= extended_sl_price {
                result.extended_sl_exceeded = true;
                result.sl_exceeded_index = Some(i);
                result.sl_exceeded_time = Some(candle_time);
                break;
            }

            if result.breakeven_active {
                if !result.breakeven_hit && candle.low <= entry_price {
                    result.breakeven_hit = true;
                    result.breakeven_index = Some(i);
                    result.breakeven_time = Some(candle_time.clone());
                    result.breakeven_price = Some(entry_price);
                }
            } else if candle.low <= stop_loss {
                // The LATEST touch, not the first: the resolution compares the
                // first TP candle against this index, so a same-candle SL+TP
                // after a re-touch must resolve LOSS (the resting stop fills
                // first). Do not break: TPs still count inside the zone.
                result.sl_touched = true;
                result.sl_touch_index = Some(i);
                result.sl_touch_time = Some(candle_time.clone());
                result.sl_touch_price = Some(stop_loss);
            }

            if can_credit_tp && !has_tp(&result.tp_hits, ScanTpLevel::Tp1) && tp1 > 0.0 && candle.high >= tp1 {
                result.tp_hits.push(TradeScanHit {
                    level: ScanTpLevel::Tp1,
                    price: tp1,
                    candle_index: i,
                    candle_time: candle_time.clone(),
                    time_after_entry: time_label(candle.time),
                });
                result.breakeven_active = true;
            }
            // After a breakeven exit the remainder is flat: a later rally to
            // TP2/TP3 was never realized by a live position.
            if can_credit_tp && !has_tp(&result.tp_hits, ScanTpLevel::Tp2) && tp2 > 0.0 && !result.breakeven_hit && candle.high >= tp2 {
                result.tp_hits.push(TradeScanHit {
                    level: ScanTpLevel::Tp2,
                    price: tp2,
                    candle_index: i,
                    candle_time: candle_time.clone(),
                    time_after_entry: time_label(candle.time),
                });
            }
            if can_credit_tp && !has_tp(&result.tp_hits, ScanTpLevel::Tp3) && tp3 > 0.0 && !result.breakeven_hit && candle.high >= tp3 {
                result.tp_hits.push(TradeScanHit {
                    level: ScanTpLevel::Tp3,
                    price: tp3,
                    candle_index: i,
                    candle_time,
                    time_after_entry: time_label(candle.time),
                });
                break;
            }
        } else {
            // Short position (mirrored).
            let drawdown = (candle.high - entry_price) / entry_price * 100.0;
            result.max_drawdown = js_max(result.max_drawdown, drawdown);

            if !result.breakeven_active && candle.high >= extended_sl_price {
                result.extended_sl_exceeded = true;
                result.sl_exceeded_index = Some(i);
                result.sl_exceeded_time = Some(candle_time);
                break;
            }

            if result.breakeven_active {
                if !result.breakeven_hit && candle.high >= entry_price {
                    result.breakeven_hit = true;
                    result.breakeven_index = Some(i);
                    result.breakeven_time = Some(candle_time.clone());
                    result.breakeven_price = Some(entry_price);
                }
            } else if candle.high >= stop_loss {
                result.sl_touched = true;
                result.sl_touch_index = Some(i);
                result.sl_touch_time = Some(candle_time.clone());
                result.sl_touch_price = Some(stop_loss);
            }

            if can_credit_tp && !has_tp(&result.tp_hits, ScanTpLevel::Tp1) && tp1 > 0.0 && candle.low <= tp1 {
                result.tp_hits.push(TradeScanHit {
                    level: ScanTpLevel::Tp1,
                    price: tp1,
                    candle_index: i,
                    candle_time: candle_time.clone(),
                    time_after_entry: time_label(candle.time),
                });
                result.breakeven_active = true;
            }
            if can_credit_tp && !has_tp(&result.tp_hits, ScanTpLevel::Tp2) && tp2 > 0.0 && !result.breakeven_hit && candle.low <= tp2 {
                result.tp_hits.push(TradeScanHit {
                    level: ScanTpLevel::Tp2,
                    price: tp2,
                    candle_index: i,
                    candle_time: candle_time.clone(),
                    time_after_entry: time_label(candle.time),
                });
            }
            if can_credit_tp && !has_tp(&result.tp_hits, ScanTpLevel::Tp3) && tp3 > 0.0 && !result.breakeven_hit && candle.low <= tp3 {
                result.tp_hits.push(TradeScanHit {
                    level: ScanTpLevel::Tp3,
                    price: tp3,
                    candle_index: i,
                    candle_time,
                    time_after_entry: time_label(candle.time),
                });
                break;
            }
        }
    }

    result
}

fn hit_target_of(level: ScanTpLevel) -> HitTarget {
    match level {
        ScanTpLevel::Tp1 => HitTarget::Tp1,
        ScanTpLevel::Tp2 => HitTarget::Tp2,
        ScanTpLevel::Tp3 => HitTarget::Tp3,
    }
}

/// Resolve the neutral scan into the canonical verdict.
pub fn resolve_outcome_from_scan(scan: &TradeScanResult) -> OutcomeResolution {
    let open = |outcome: Outcome, hit_target: HitTarget| OutcomeResolution {
        outcome,
        hit_target,
        exit_price: None,
        exit_time: None,
        exit_candle_index: None,
        invalid_reason: None,
    };

    if scan.plan_invalid.unwrap_or(false) {
        return OutcomeResolution {
            invalid_reason: scan.plan_invalid_reason.clone(),
            ..open(Outcome::Invalid, HitTarget::None)
        };
    }

    if let Some(first_tp) = scan.tp_hits.first() {
        if scan.sl_touched && scan.sl_touch_index == Some(first_tp.candle_index) {
            // The resting stop filled before the same candle's target.
            return OutcomeResolution {
                exit_price: scan.sl_touch_price,
                exit_time: scan.sl_touch_time.clone(),
                exit_candle_index: scan.sl_touch_index,
                ..open(Outcome::Loss, HitTarget::Sl)
            };
        }
        let last_tp = scan.tp_hits.last().expect("non-empty");
        // TP1 is a partial exit: blend it with the last target (or the
        // breakeven stop when the remainder exited flat), so a full-size
        // entry→last-TP move is never credited to a scaled-out position.
        let blended_exit = if scan.tp_hits.len() > 1
            && first_tp.price.is_finite()
            && last_tp.price.is_finite()
        {
            (first_tp.price + last_tp.price) / 2.0
        } else if scan.tp_hits.len() == 1
            && scan.breakeven_hit
            && scan.breakeven_price.is_some_and(f64::is_finite)
        {
            (first_tp.price + scan.breakeven_price.expect("checked")) / 2.0
        } else {
            last_tp.price
        };
        return OutcomeResolution {
            exit_price: Some(blended_exit),
            exit_time: Some(last_tp.candle_time.clone()),
            exit_candle_index: Some(last_tp.candle_index),
            ..open(Outcome::Win, hit_target_of(last_tp.level))
        };
    }

    if scan.extended_sl_exceeded {
        if let Some(index) = scan.sl_exceeded_index {
            return OutcomeResolution {
                exit_price: Some(scan.extended_sl_price),
                exit_time: scan.sl_exceeded_time.clone(),
                exit_candle_index: Some(index),
                ..open(Outcome::Loss, HitTarget::Sl)
            };
        }
    }

    if scan.sl_touched {
        if let Some(index) = scan.sl_touch_index {
            return OutcomeResolution {
                exit_price: scan.sl_touch_price,
                exit_time: scan.sl_touch_time.clone(),
                exit_candle_index: Some(index),
                ..open(Outcome::Loss, HitTarget::Sl)
            };
        }
    }

    open(Outcome::Open, HitTarget::None)
}

/// Realized excursion over the live position window, in raw price percent.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TradeExcursions {
    /// Worst move against the position while it was open; 0 = never adverse.
    pub mae_percent: f64,
    /// Best move in favor before the exit; 0 = never favorable.
    pub mfe_percent: f64,
}

/// MAE / MFE bounded to the candles the position actually occupied,
/// `[entry_index, exit_index]` inclusive, clamped to the tape.
///
/// Deliberately NOT derived from `TradeScanResult.max_drawdown`: the scan keeps
/// running past an SL touch (it must still see later TP prints and the zone
/// breach), so its drawdown accumulates movement a closed position never held.
///
/// Indices are JS numbers (`f64`) so `Number.isInteger` is modelled exactly,
/// NaN included. A malformed bar (non-finite high/low) is skipped rather than
/// poisoning the pair, and an empty window is `None`, never a clean-looking 0.
pub fn compute_trade_excursions(
    klines: &[Kline],
    entry_index: f64,
    exit_index: f64,
    entry_price: f64,
    is_long: bool,
) -> Option<TradeExcursions> {
    if !entry_price.is_finite() || entry_price <= 0.0 {
        return None;
    }
    if !js_is_integer(entry_index) || !js_is_integer(exit_index) {
        return None;
    }
    let from = entry_index.max(0.0);
    let to = (klines.len() as f64 - 1.0).min(from.max(exit_index));
    if to < from {
        return None;
    }
    // Both are integral and inside [0, len - 1] now.
    let (from, to) = (from as usize, to as usize);
    let mut mae_percent = 0.0_f64;
    let mut mfe_percent = 0.0_f64;
    for candle in &klines[from..=to] {
        if !candle.high.is_finite() || !candle.low.is_finite() {
            continue;
        }
        // Both read as positive magnitudes, exactly like the TS:
        // mae is the worst move AGAINST (always >= 0 here), mfe the best FOR.
        let (favourable, adverse) = if is_long {
            (candle.high - entry_price, entry_price - candle.low)
        } else {
            (entry_price - candle.low, candle.high - entry_price)
        };
        // Both are magnitudes and both fold with Math.max in the TS.
        extend_max(&mut mfe_percent, favourable / entry_price * 100.0);
        extend_max(&mut mae_percent, adverse / entry_price * 100.0);
    }
    Some(TradeExcursions { mae_percent, mfe_percent })
}

/// Raw price percent → leveraged percent on the trade row, one decimal.
/// `Math.round` is half toward +∞; a missing/non-finite raw value stays
/// absent; leverage is applied only when it is a positive number.
pub fn to_leveraged_excursion_pct(raw_percent: Option<f64>, leverage: Option<f64>) -> Option<f64> {
    let raw = raw_percent?;
    if !raw.is_finite() {
        return None;
    }
    let leverage = match leverage {
        Some(value) if value > 0.0 => value,
        _ => 1.0,
    };
    Some(js_round(raw * leverage * 10.0) / 10.0)
}

/// Realized R from PRICE levels only: the raw move the position made over the
/// raw entry→stop distance it risked. `None` when any input is unusable or the
/// stop distance is zero.
pub fn realized_r_from_prices(
    entry_price: f64,
    stop_price: f64,
    exit_price: f64,
    is_long: bool,
) -> Option<f64> {
    if ![entry_price, stop_price, exit_price].iter().all(|value| value.is_finite()) {
        return None;
    }
    let sl_distance = (entry_price - stop_price).abs();
    if entry_price <= 0.0 || sl_distance <= 0.0 {
        return None;
    }
    Some(signed_move(is_long, entry_price, exit_price) / sl_distance)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const FIXTURE: &str = include_str!("../tests/fixtures/outcome_engine.json");

    fn fixture() -> Value {
        serde_json::from_str(FIXTURE).expect("outcome_engine.json is valid JSON")
    }

    fn cases(fx: &Value) -> &[Value] {
        fx["cases"].as_array().expect("cases array")
    }

    fn case<'a>(fx: &'a Value, name: &str) -> &'a Value {
        cases(fx)
            .iter()
            .find(|c| c["name"] == Value::String(name.to_string()))
            .unwrap_or_else(|| panic!("fixture case {name} exists"))
    }

    /// Non-finite numbers have no JSON spelling: the fixture writes sentinel
    /// strings, and `null` reads as NaN for a raw number slot.
    fn read_num(v: &Value) -> f64 {
        match v {
            Value::Number(n) => n.as_f64().expect("number"),
            Value::String(s) => match s.as_str() {
                "NaN" => f64::NAN,
                "Infinity" => f64::INFINITY,
                "-Infinity" => f64::NEG_INFINITY,
                other => panic!("not a number sentinel: {other}"),
            },
            Value::Null => f64::NAN,
            other => panic!("not a number: {other}"),
        }
    }

    fn opt_num(v: Option<&Value>) -> Option<f64> {
        match v {
            None | Some(Value::Null) => None,
            Some(x) => Some(read_num(x)),
        }
    }

    /// Candles are read field by field: a malformed bar in the fixture carries
    /// sentinel strings (JSON cannot spell NaN), which `serde` would reject.
    fn read_kline(v: &Value) -> Kline {
        Kline {
            time: read_num(&v["time"]),
            open: read_num(&v["open"]),
            high: read_num(&v["high"]),
            low: read_num(&v["low"]),
            close: read_num(&v["close"]),
            volume: v.get("volume").map(read_num).unwrap_or(0.0),
            taker_buy_volume: v.get("takerBuyVolume").filter(|x| !x.is_null()).map(read_num),
        }
    }

    fn read_klines(v: &Value) -> Vec<Kline> {
        v.as_array().expect("klines array").iter().map(read_kline).collect()
    }

    fn assert_num(got: f64, expected: &Value, what: &str) {
        let want = read_num(expected);
        assert!(
            got == want || (got.is_nan() && want.is_nan()),
            "{what}: got {got:?}, expected {want:?}"
        );
    }

    fn assert_opt_num(got: Option<f64>, expected: Option<&Value>, what: &str) {
        match (got, expected) {
            (None, None) | (None, Some(Value::Null)) => {}
            (Some(g), Some(e)) => assert_num(g, e, what),
            (g, e) => panic!("{what}: got {g:?}, expected {e:?}"),
        }
    }

    fn assert_opt_str(got: Option<&str>, expected: Option<&Value>, what: &str) {
        assert_eq!(got, expected.and_then(Value::as_str), "{what}");
    }

    fn assert_opt_index(got: Option<usize>, expected: Option<&Value>, what: &str) {
        let want = expected.and_then(Value::as_u64).map(|v| v as usize);
        assert_eq!(got, want, "{what}");
    }

    fn level_name(level: ScanTpLevel) -> &'static str {
        match level {
            ScanTpLevel::Tp1 => "TP1",
            ScanTpLevel::Tp2 => "TP2",
            ScanTpLevel::Tp3 => "TP3",
        }
    }

    fn assert_scan(got: &TradeScanResult, e: &Value, name: &str) {
        assert_eq!(got.entry_triggered, e["entryTriggered"].as_bool().expect("entryTriggered"), "{name}.entryTriggered");
        assert_eq!(
            got.entry_triggered_at_index as f64,
            read_num(&e["entryTriggeredAtIndex"]),
            "{name}.entryTriggeredAtIndex"
        );
        assert_num(got.extended_sl_price, &e["extendedSlPrice"], &format!("{name}.extendedSlPrice"));
        assert_num(got.max_drawdown, &e["maxDrawdown"], &format!("{name}.maxDrawdown"));
        assert_eq!(got.sl_touched, e["slTouched"].as_bool().expect("slTouched"), "{name}.slTouched");
        assert_opt_index(got.sl_touch_index, e.get("slTouchIndex"), &format!("{name}.slTouchIndex"));
        assert_opt_str(got.sl_touch_time.as_deref(), e.get("slTouchTime"), &format!("{name}.slTouchTime"));
        assert_opt_num(got.sl_touch_price, e.get("slTouchPrice"), &format!("{name}.slTouchPrice"));
        assert_eq!(
            got.extended_sl_exceeded,
            e["extendedSlExceeded"].as_bool().expect("extendedSlExceeded"),
            "{name}.extendedSlExceeded"
        );
        assert_opt_index(got.sl_exceeded_index, e.get("slExceededIndex"), &format!("{name}.slExceededIndex"));
        assert_opt_str(got.sl_exceeded_time.as_deref(), e.get("slExceededTime"), &format!("{name}.slExceededTime"));

        let hits = e["tpHits"].as_array().expect("tpHits array");
        assert_eq!(got.tp_hits.len(), hits.len(), "{name}.tpHits length");
        for (i, hit) in hits.iter().enumerate() {
            let g = &got.tp_hits[i];
            let what = format!("{name}.tpHits[{i}]");
            assert_eq!(level_name(g.level), hit["level"].as_str().expect("level"), "{what}.level");
            assert_num(g.price, &hit["price"], &format!("{what}.price"));
            assert_eq!(g.candle_index as f64, read_num(&hit["candleIndex"]), "{what}.candleIndex");
            assert_eq!(Some(g.candle_time.as_str()), hit["candleTime"].as_str(), "{what}.candleTime");
            assert_eq!(Some(g.time_after_entry.as_str()), hit["timeAfterEntry"].as_str(), "{what}.timeAfterEntry");
        }

        assert_eq!(got.breakeven_active, e["breakevenActive"].as_bool().expect("breakevenActive"), "{name}.breakevenActive");
        assert_eq!(got.breakeven_hit, e["breakevenHit"].as_bool().expect("breakevenHit"), "{name}.breakevenHit");
        assert_opt_index(got.breakeven_index, e.get("breakevenIndex"), &format!("{name}.breakevenIndex"));
        assert_opt_str(got.breakeven_time.as_deref(), e.get("breakevenTime"), &format!("{name}.breakevenTime"));
        assert_opt_num(got.breakeven_price, e.get("breakevenPrice"), &format!("{name}.breakevenPrice"));
        assert_eq!(got.plan_invalid, e.get("planInvalid").and_then(Value::as_bool), "{name}.planInvalid");
        assert_opt_str(got.plan_invalid_reason.as_deref(), e.get("planInvalidReason"), &format!("{name}.planInvalidReason"));
    }

    fn assert_outcome(got: &OutcomeResolution, e: &Value, name: &str) {
        assert_eq!(serde_json::to_value(got.outcome).unwrap(), e["outcome"], "{name}.outcome");
        assert_eq!(serde_json::to_value(got.hit_target).unwrap(), e["hitTarget"], "{name}.hitTarget");
        assert_opt_num(got.exit_price, e.get("exitPrice"), &format!("{name}.exitPrice"));
        assert_opt_str(got.exit_time.as_deref(), e.get("exitTime"), &format!("{name}.exitTime"));
        assert_opt_index(got.exit_candle_index, e.get("exitCandleIndex"), &format!("{name}.exitCandleIndex"));
        assert_opt_str(got.invalid_reason.as_deref(), e.get("invalidReason"), &format!("{name}.invalidReason"));
    }

    #[test]
    fn matches_golden_outcome_engine_fixture() {
        let fx = fixture();
        assert!(!cases(&fx).is_empty());
        for c in cases(&fx) {
            let name = c["name"].as_str().expect("case name");
            let input = &c["input"];
            let expected = c.get("expected").unwrap_or(&Value::Null);

            if name.starts_with("scan-") {
                let take_profits: Vec<f64> =
                    input["takeProfits"].as_array().expect("takeProfits").iter().map(read_num).collect();
                let options = input.get("options").filter(|v| v.is_object()).map(|o| ScanOptions {
                    exclude_forming_candle: o.get("excludeFormingCandle").and_then(Value::as_bool).unwrap_or(false),
                    start_index: o.get("startIndex").and_then(Value::as_i64),
                });
                let scan = scan_trade_outcome(
                    &read_klines(&input["klines"]),
                    read_num(&input["entryPrice"]),
                    read_num(&input["stopLoss"]),
                    &take_profits,
                    input["isLong"].as_bool().expect("isLong"),
                    options,
                );
                assert_scan(&scan, &expected["scan"], name);
                assert_outcome(&resolve_outcome_from_scan(&scan), &expected["outcome"], name);
            } else if name.starts_with("excursions-") {
                let got = compute_trade_excursions(
                    &read_klines(&input["klines"]),
                    read_num(&input["entryIndex"]),
                    read_num(&input["exitIndex"]),
                    read_num(&input["entryPrice"]),
                    input["isLong"].as_bool().expect("isLong"),
                );
                if expected.is_null() {
                    assert_eq!(got, None, "{name}");
                } else {
                    let got = got.unwrap_or_else(|| panic!("{name}: expected an excursion"));
                    assert_num(got.mae_percent, &expected["maePercent"], &format!("{name}.maePercent"));
                    assert_num(got.mfe_percent, &expected["mfePercent"], &format!("{name}.mfePercent"));
                }
            } else if name.starts_with("leveraged-") {
                let values = input.as_array().expect("leveraged input");
                let got = to_leveraged_excursion_pct(opt_num(values.first()), opt_num(values.get(1)));
                assert_opt_num(got, c.get("expected").filter(|v| !v.is_null()), name);
            } else if name.starts_with("realized-") {
                let got = realized_r_from_prices(
                    read_num(&input["entryPrice"]),
                    read_num(&input["stopPrice"]),
                    read_num(&input["exitPrice"]),
                    input["isLong"].as_bool().expect("isLong"),
                );
                assert_opt_num(got, c.get("expected").filter(|v| !v.is_null()), name);
            } else if name.starts_with("duration-") {
                assert_eq!(
                    format_duration_ms(read_num(input)),
                    expected.as_str().expect("duration string"),
                    "{name}"
                );
            } else {
                panic!("unhandled fixture case {name}");
            }
        }
    }

    #[test]
    fn the_fixture_pins_every_terminal_outcome() {
        let fx = fixture();
        let outcome_of = |name: &str| {
            case(&fx, name)["expected"]["outcome"]["outcome"]
                .as_str()
                .unwrap_or_else(|| panic!("{name} has an outcome"))
                .to_owned()
        };
        assert_eq!(outcome_of("scan-tp1-then-breakeven"), "WIN");
        assert_eq!(outcome_of("scan-tp2-run"), "WIN");
        assert_eq!(outcome_of("scan-tp3-run"), "WIN");
        assert_eq!(outcome_of("scan-lost-latest-sl-touch"), "LOSS");
        assert_eq!(outcome_of("scan-never-triggered"), "OPEN");
        assert_eq!(outcome_of("scan-invalid-inverted-long"), "INVALID");
        // Same-candle ambiguity is settled conservatively: stop first.
        assert_eq!(outcome_of("scan-same-candle-sl-and-tp"), "LOSS");
        // A short's 150% zone sits above entry.
        assert_eq!(outcome_of("scan-short-zone-breach"), "LOSS");
    }

    #[test]
    fn js_max_propagates_nan_and_prefers_positive_zero() {
        assert!(js_max(f64::NAN, 1.0).is_nan());
        assert!(js_max(1.0, f64::NAN).is_nan());
        assert_eq!(js_max(0.0, -0.0), 0.0);
        assert!(js_max(0.0, -0.0).is_sign_positive());
        assert_eq!(js_max(-5.0, 3.0), 3.0);
    }

    #[test]
    fn iso_timestamp_matches_to_iso_string() {
        assert_eq!(iso_timestamp(2_000_000_000_000.0), "2033-05-18T03:33:20.000Z");
        assert_eq!(iso_timestamp(0.0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_timestamp(-1.0), "1969-12-31T23:59:59.999Z");
        assert_eq!(iso_timestamp(1.9), "1970-01-01T00:00:00.001Z");
        assert_eq!(iso_timestamp(86_400_000.0), "1970-01-02T00:00:00.000Z");
        // JS throws a RangeError here; the port reads an empty string.
        assert_eq!(iso_timestamp(f64::NAN), "");
        assert_eq!(iso_timestamp(f64::INFINITY), "");
    }

    #[test]
    fn start_index_outside_the_tape_refuses_instead_of_panicking() {
        let klines = [Kline::new(0.0, 100.0, 101.0, 99.0, 100.0, 1.0)];
        let scan = scan_trade_outcome(
            &klines,
            100.0,
            95.0,
            &[105.0],
            true,
            Some(ScanOptions { exclude_forming_candle: false, start_index: Some(5) }),
        );
        assert!(!scan.entry_triggered);
        assert_eq!(scan.entry_triggered_at_index, -1);
    }

    #[test]
    fn missing_take_profits_are_never_hits() {
        let klines = [
            Kline::new(0.0, 100.0, 101.0, 99.0, 100.0, 1.0),
            Kline::new(300_000.0, 100.0, 200.0, 99.0, 150.0, 1.0),
        ];
        let scan = scan_trade_outcome(&klines, 100.0, 95.0, &[], true, None);
        assert!(scan.entry_triggered);
        assert!(scan.tp_hits.is_empty());
        assert_eq!(resolve_outcome_from_scan(&scan).outcome, Outcome::Open);
    }
}