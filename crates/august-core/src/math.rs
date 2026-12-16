//! Port of `src/utils/riskReward.ts`, plus the ordering gate it reads
//! (`src/utils/levelOrder.ts` › `sanitizeLevelOrdering`, kept private here).
//!
//! Planned R:R is defined once: the distance to the take-profit CLOSEST to
//! entry, over the distance to the stop. It is deliberately independent of
//! target array order. The direction-aware variant refuses a plan whose
//! levels contradict its stated direction instead of repairing it.
//!
//! `unknown` inputs (a level that may be a string, an object, `null` or NaN at
//! the JSON boundary) are modelled as `Option<f64>`: `None` is what the TS
//! `finiteOrNull` collapses every non-number / non-finite value to.

use std::cmp::Ordering;

/// The owner's approved taker fee, in basis points per side
/// (`src/utils/netRiskReward.ts` › `FEE_TAKER_BPS`). One source for the
/// market, signal, replay and paper cost models.
pub const FEE_TAKER_BPS: f64 = 5.0;

/// The direction a signed plan is stated in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlannedRiskDirection {
    Long,
    Short,
}

/// The direction-aware R:R result. `ratio` is never negative: a plan that
/// cannot be measured reads `0` ("not computable").
#[derive(Debug, Clone, PartialEq)]
pub struct SignedPlannedRiskReward {
    pub ratio: f64,
    pub risk: f64,
    pub reward: f64,
    pub inverted: bool,
    pub ordering_valid: bool,
    pub fixes: Vec<String>,
}

/// Raw price distances, as the ticket needs them.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RiskRewardDistances {
    pub risk: f64,
    pub reward: f64,
    pub ratio: f64,
}

/// Every direction the ordering gate can be asked about. `Neutral` passes
/// through untouched (there is no side to sign the levels with).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LevelOrderDirection {
    Long,
    Short,
    Neutral,
}

impl LevelOrderDirection {
    fn as_str(self) -> &'static str {
        match self {
            Self::Long => "Long",
            Self::Short => "Short",
            Self::Neutral => "Neutral",
        }
    }
}

/// The ordering gate's verdict: the input ordering was valid (`ok`), the
/// repaired stop and take-profits, and one message per repair performed.
#[derive(Debug, Clone, PartialEq)]
struct LevelOrdering {
    ok: bool,
    corrected_stop_loss: Option<f64>,
    corrected_take_profits: Vec<Option<f64>>,
    fixes: Vec<String>,
}

/// Keep a number only when it is finite, mirroring TS `finiteOrNull`.
fn finite(value: Option<f64>) -> Option<f64> {
    value.filter(|v| v.is_finite())
}

/// `Math.round`: half-way values go toward positive infinity (Rust's
/// `f64::round` goes away from zero, which differs for negative halves).
/// The one implementation: every other module imports this.
///
/// Compare the fractional part instead of flooring `x + 0.5`: the addition
/// itself rounds, and `0.49999999999999994 + 0.5` would become exactly 1.
pub(crate) fn js_round(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    let floor = x.floor();
    if x - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// `String(number)` for the ranges the fix messages can carry: plain decimal
/// inside `[1e-6, 1e21)`, JS-style exponential outside it. Shared with the
/// paper modules, whose audited lines interpolate numbers the same way.
pub(crate) fn js_number_to_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value == f64::INFINITY {
        return "Infinity".to_string();
    }
    if value == f64::NEG_INFINITY {
        return "-Infinity".to_string();
    }
    if value == 0.0 {
        return "0".to_string();
    }
    let magnitude = value.abs();
    if !(1e-6..1e21).contains(&magnitude) {
        let exp = format!("{:e}", value);
        return if exp.contains("e-") {
            exp
        } else {
            exp.replacen('e', "e+", 1)
        };
    }
    format!("{}", value)
}

/// `Number.prototype.toFixed`, for finite values and digits under 21. JS
/// rounds the exact binary value, ties toward the larger magnitude.
fn to_fixed(value: f64, digits: usize) -> String {
    if !value.is_finite() || value.abs() >= 1e21 {
        return js_number_to_string(value);
    }
    let negative = value < 0.0;
    let factor = 10f64.powi(digits as i32);
    let scaled = js_round(value.abs() * factor);
    let body = format!("{:.*}", digits, scaled / factor);
    if negative {
        format!("-{body}")
    } else {
        body
    }
}

/// Nearest-to-entry target distance, or `None` when no target is usable.
pub fn first_target_distance(entry: f64, take_profits: &[Option<f64>]) -> Option<f64> {
    let mut best: Option<f64> = None;
    for raw in take_profits {
        let Some(tp) = finite(*raw) else { continue };
        if tp <= 0.0 {
            continue;
        }
        let distance = (tp - entry).abs();
        if distance > 0.0 {
            best = Some(match best {
                Some(current) => current.min(distance),
                None => distance,
            });
        }
    }
    best
}

/// The take-profit NEAREST the entry, or `None` when none is usable. A target
/// sitting exactly on the entry is zero reward, so it is not a target. On a
/// distance tie the first listed target wins.
pub fn nearest_target_price(entry: f64, take_profits: &[Option<f64>]) -> Option<f64> {
    let mut best: Option<f64> = None;
    let mut best_distance = f64::INFINITY;
    for raw in take_profits {
        let Some(tp) = finite(*raw) else { continue };
        if tp <= 0.0 {
            continue;
        }
        let distance = (tp - entry).abs();
        if distance <= 0.0 || distance >= best_distance {
            continue;
        }
        best_distance = distance;
        best = Some(tp);
    }
    best
}

/// Targets in the order a trader would take them: nearest first, with
/// missing, zero-distance and duplicate levels dropped.
pub fn targets_by_distance(entry: Option<f64>, take_profits: &[Option<f64>]) -> Vec<f64> {
    let Some(entry) = finite(entry) else {
        return Vec::new();
    };
    let mut seen: Vec<f64> = Vec::new();
    let mut out: Vec<f64> = Vec::new();
    for raw in take_profits {
        let Some(tp) = finite(*raw) else { continue };
        if (tp - entry).abs() <= 0.0 {
            continue;
        }
        if seen.contains(&tp) {
            continue;
        }
        seen.push(tp);
        out.push(tp);
    }
    out.sort_by(|a, b| {
        (a - entry)
            .abs()
            .partial_cmp(&(b - entry).abs())
            .unwrap_or(Ordering::Equal)
    });
    out
}

/// Planned reward:risk, rounded to 2 decimals. `0` — never NaN, never
/// negative — when the levels are missing, equal, or have no usable target.
pub fn planned_risk_reward(
    entry: Option<f64>,
    stop_loss: Option<f64>,
    take_profits: &[Option<f64>],
) -> f64 {
    let (Some(entry), Some(stop)) = (finite(entry), finite(stop_loss)) else {
        return 0.0;
    };
    let risk = (entry - stop).abs();
    if risk <= 0.0 {
        return 0.0;
    }
    let Some(reward) = first_target_distance(entry, take_profits) else {
        return 0.0;
    };
    js_round((reward / risk) * 100.0) / 100.0
}

/// The DIRECTION-AWARE form of the planned R:R: the same nearest-target
/// selection and the same rounding as [`planned_risk_reward`], plus the sign
/// checks the validation gate needs. `inverted` is true when the stop or the
/// nearest target sits on the wrong side of the entry; such a plan is
/// refused (`ratio` 0), not repaired.
pub fn planned_risk_reward_signed(
    entry: f64,
    stop_loss: f64,
    take_profits: &[Option<f64>],
    direction: PlannedRiskDirection,
) -> SignedPlannedRiskReward {
    let blank = SignedPlannedRiskReward {
        ratio: 0.0,
        risk: 0.0,
        reward: 0.0,
        inverted: false,
        ordering_valid: true,
        fixes: Vec::new(),
    };
    let (Some(entry), Some(stop)) = (finite(Some(entry)), finite(Some(stop_loss))) else {
        return blank;
    };

    let usable: Vec<f64> = take_profits
        .iter()
        .filter_map(|tp| finite(*tp))
        .filter(|tp| *tp > 0.0)
        .collect();
    let target = nearest_target_price(entry, &usable.iter().copied().map(Some).collect::<Vec<_>>());
    let is_long = direction == PlannedRiskDirection::Long;

    // Signed distances: a negative risk means the STOP is on the wrong side
    // of the entry; a negative reward means the nearest TARGET is.
    let risk = if is_long { entry - stop } else { stop - entry };
    let reward = match target {
        None => 0.0,
        Some(target) => {
            if is_long {
                target - entry
            } else {
                entry - target
            }
        }
    };
    let risk_magnitude = risk.abs();
    let reward_magnitude = reward.abs();

    let order_direction = if is_long {
        LevelOrderDirection::Long
    } else {
        LevelOrderDirection::Short
    };
    let order_targets: Vec<Option<f64>> = match target {
        Some(target) => vec![Some(target)],
        None => usable.iter().copied().map(Some).collect(),
    };
    let order = sanitize_level_ordering(order_direction, Some(entry), Some(stop), &order_targets);
    let inverted = !order.ok;

    let ratio = if !inverted && risk_magnitude > 0.0 && reward_magnitude > 0.0 {
        js_round((reward_magnitude / risk_magnitude) * 100.0) / 100.0
    } else {
        0.0
    };

    SignedPlannedRiskReward {
        ratio,
        risk: risk_magnitude,
        reward: reward_magnitude,
        inverted,
        ordering_valid: order.ok,
        fixes: order.fixes,
    }
}

/// Same plan, expressed as the raw price distances the ticket needs.
pub fn risk_reward_distances(
    entry: f64,
    stop_loss: f64,
    take_profits: &[Option<f64>],
) -> RiskRewardDistances {
    let risk = (entry - stop_loss).abs();
    let reward = first_target_distance(entry, take_profits).unwrap_or(0.0);
    let ratio = if risk > 0.0 && reward > 0.0 {
        js_round((reward / risk) * 100.0) / 100.0
    } else {
        0.0
    };
    RiskRewardDistances {
        risk,
        reward,
        ratio,
    }
}

/// The one display shape for a planned ratio: `2.4:1`, reward first, always
/// over one unit of risk. `digits` belongs to the surface.
pub fn fmt_risk_reward(ratio: f64, digits: usize) -> String {
    if ratio.is_finite() {
        format!("{}:1", to_fixed(ratio, digits))
    } else {
        "—".to_string()
    }
}

/// The realized multiple (`1.80`) — deliberately no `:1` suffix, because a
/// multiple of risk is not a ratio of two prices.
pub fn fmt_r_multiple(r: f64) -> String {
    if r.is_finite() {
        to_fixed(r, 2)
    } else {
        "—".to_string()
    }
}

/// Round away float mirror noise (`2*95000 - 94500.1` → `95499.9`), the port
/// of `parseFloat(value.toFixed(10))`.
fn round_level(value: f64) -> f64 {
    format!("{:.10}", value).parse::<f64>().unwrap_or(value)
}

/// The ordering gate (`src/utils/levelOrder.ts` › `sanitizeLevelOrdering`):
/// validate and, where repairable, mirror SL/TPs across the entry and re-sort
/// the TP ladder. Never mutates the caller's levels.
fn sanitize_level_ordering(
    direction: LevelOrderDirection,
    entry: Option<f64>,
    stop_loss: Option<f64>,
    take_profit_levels: &[Option<f64>],
) -> LevelOrdering {
    let passthrough_stop = finite(stop_loss);
    let mut corrected_take_profits: Vec<Option<f64>> =
        take_profit_levels.iter().map(|tp| finite(*tp)).collect();
    let entry = finite(entry);
    let Some(entry_value) = entry else {
        return LevelOrdering {
            ok: true,
            corrected_stop_loss: passthrough_stop,
            corrected_take_profits,
            fixes: Vec::new(),
        };
    };
    if direction == LevelOrderDirection::Neutral || entry_value <= 0.0 {
        return LevelOrdering {
            ok: true,
            corrected_stop_loss: passthrough_stop,
            corrected_take_profits,
            fixes: Vec::new(),
        };
    }

    let mut fixes: Vec<String> = Vec::new();
    let is_long = direction == LevelOrderDirection::Long;
    let entry_text = js_number_to_string(entry_value);

    // Stop loss: must sit on the risk side of the entry.
    let mut corrected_stop_loss = passthrough_stop;
    if let Some(stop) = corrected_stop_loss {
        let stop_on_risk_side = if is_long { stop < entry_value } else { stop > entry_value };
        if !stop_on_risk_side {
            if stop == entry_value {
                fixes.push(format!(
                    "{} stop loss sits exactly on the {} entry — zero risk distance; cannot be mirrored, plan left as-is and flagged.",
                    direction.as_str(),
                    entry_text
                ));
            } else {
                let mirrored = round_level(2.0 * entry_value - stop);
                fixes.push(format!(
                    "{} stop loss {} is on the wrong side of the {} entry (a {} stop must sit {} it) — mirrored to {}.",
                    direction.as_str(),
                    js_number_to_string(stop),
                    entry_text,
                    if is_long { "long" } else { "short" },
                    if is_long { "below" } else { "above" },
                    js_number_to_string(mirrored)
                ));
                corrected_stop_loss = Some(mirrored);
            }
        }
    }

    // Take profits: must sit STRICTLY beyond the entry on the reward side.
    for tp in corrected_take_profits.iter_mut() {
        let Some(value) = *tp else { continue };
        let tp_on_reward_side = if is_long {
            value > entry_value
        } else {
            value < entry_value
        };
        if tp_on_reward_side {
            continue;
        }
        if value == entry_value {
            fixes.push(format!(
                "{} take-profit sits exactly on the {} entry — zero reward distance; cannot be mirrored, plan left as-is and flagged.",
                direction.as_str(),
                entry_text
            ));
            continue;
        }
        let mirrored = round_level(2.0 * entry_value - value);
        fixes.push(format!(
            "{} take-profit {} is on the wrong side of the {} entry (a {} target must sit {} it) — mirrored to {}.",
            direction.as_str(),
            js_number_to_string(value),
            entry_text,
            if is_long { "long" } else { "short" },
            if is_long { "above" } else { "below" },
            js_number_to_string(mirrored)
        ));
        *tp = Some(mirrored);
    }

    // TP ladder: TP1..TP3 must move progressively into profit.
    let present: Vec<(usize, f64)> = corrected_take_profits
        .iter()
        .enumerate()
        .filter_map(|(index, tp)| tp.map(|value| (index, value)))
        .collect();
    let ladder_broken = present.iter().enumerate().any(|(i, item)| {
        i > 0 && {
            let previous = present[i - 1].1;
            if is_long {
                item.1 < previous
            } else {
                item.1 > previous
            }
        }
    });
    if ladder_broken {
        let mut sorted: Vec<f64> = present.iter().map(|(_, tp)| *tp).collect();
        sorted.sort_by(|a, b| {
            if is_long {
                a.partial_cmp(b).unwrap_or(Ordering::Equal)
            } else {
                b.partial_cmp(a).unwrap_or(Ordering::Equal)
            }
        });
        for (k, (index, _)) in present.iter().enumerate() {
            corrected_take_profits[*index] = Some(sorted[k]);
        }
        let ladder = present
            .iter()
            .map(|(_, tp)| js_number_to_string(*tp))
            .collect::<Vec<_>>()
            .join(" → ");
        fixes.push(format!(
            "{} take-profit ladder was not monotonic ({}) — re-sorted so TP1..TP3 {} away from entry.",
            direction.as_str(),
            ladder,
            if is_long { "ascend" } else { "descend" }
        ));
    }

    LevelOrdering {
        ok: fixes.is_empty(),
        corrected_stop_loss,
        corrected_take_profits,
        fixes,
    }
}

/// The ordering refusal, if any: `Some(fixes)` when a plan's SL/TP ordering
/// contradicts its direction. The outcome engine refuses to score such a plan
/// (INVALID) instead of handing out a phantom same-candle win; `fixes` is the
/// human-readable repair list the refusal carries.
pub(crate) fn level_ordering_fixes(
    direction: PlannedRiskDirection,
    entry: Option<f64>,
    stop_loss: Option<f64>,
    take_profits: &[Option<f64>],
) -> Option<Vec<String>> {
    let order = sanitize_level_ordering(
        match direction {
            PlannedRiskDirection::Long => LevelOrderDirection::Long,
            PlannedRiskDirection::Short => LevelOrderDirection::Short,
        },
        entry,
        stop_loss,
        take_profits,
    );
    (!order.ok).then_some(order.fixes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const FIXTURE: &str = include_str!("../tests/fixtures/risk_reward.json");

    fn cases() -> Vec<Value> {
        let parsed: Value = serde_json::from_str(FIXTURE).expect("risk_reward.json parses");
        parsed["cases"].as_array().expect("cases array").clone()
    }

    fn opt_num(v: &Value) -> Option<f64> {
        v.as_f64().filter(|n| n.is_finite())
    }

    fn target_list(v: &Value) -> Vec<Option<f64>> {
        v.as_array()
            .expect("targets array")
            .iter()
            .map(opt_num)
            .collect()
    }

    fn f64_list(v: &Value) -> Vec<f64> {
        v.as_array()
            .expect("number array")
            .iter()
            .map(|n| n.as_f64().expect("number"))
            .collect()
    }

    #[test]
    fn js_round_matches_math_round() {
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(js_round(-0.5), 0.0);
        // The addition `x + 0.5` would round this up to exactly 1.
        assert_eq!(js_round(0.49999999999999994), 0.0);
        assert_eq!(js_round(4_503_599_627_370_496.0), 4_503_599_627_370_496.0);
        assert!(js_round(f64::NAN).is_nan());
        assert_eq!(js_round(f64::INFINITY), f64::INFINITY);
        assert_eq!(js_round(f64::NEG_INFINITY), f64::NEG_INFINITY);
    }

    #[test]
    fn math_fixture_parity() {
        for case in cases() {
            let name = case["name"].as_str().expect("case name");
            let input = &case["input"];
            let expected = &case["expected"];
            match name {
                "nearest-target-wins" | "junk-levels" | "entry-equals-stop" => {
                    // The fixture's first case names the stop `stop`, the rest
                    // `stopLoss`; both mean the TS `stopLoss` field.
                    let stop = input
                        .get("stopLoss")
                        .or_else(|| input.get("stop"))
                        .map(opt_num)
                        .unwrap_or(None);
                    let actual = planned_risk_reward(
                        opt_num(&input["entry"]),
                        stop,
                        &target_list(&input["takeProfits"]),
                    );
                    assert_eq!(actual, expected.as_f64().unwrap(), "{name}");
                }
                "tie-keeps-first" => {
                    let actual = nearest_target_price(
                        input["entry"].as_f64().unwrap(),
                        &target_list(&input["takeProfits"]),
                    );
                    assert_eq!(actual, Some(expected.as_f64().unwrap()), "{name}");
                }
                "targets-by-distance" => {
                    let actual = targets_by_distance(
                        opt_num(&input["entry"]),
                        &target_list(&input["takeProfits"]),
                    );
                    assert_eq!(actual, f64_list(expected), "{name}");
                }
                "inverted-long-is-refused"
                | "short-with-nonpositive-target"
                | "short-valid" => {
                    let direction = match input["direction"].as_str().unwrap() {
                        "Long" => PlannedRiskDirection::Long,
                        other => {
                            assert_eq!(other, "Short");
                            PlannedRiskDirection::Short
                        }
                    };
                    let actual = planned_risk_reward_signed(
                        input["entry"].as_f64().unwrap(),
                        input["stopLoss"].as_f64().unwrap(),
                        &target_list(&input["takeProfits"]),
                        direction,
                    );
                    assert_eq!(actual.ratio, expected["ratio"].as_f64().unwrap(), "{name} ratio");
                    assert_eq!(actual.risk, expected["risk"].as_f64().unwrap(), "{name} risk");
                    assert_eq!(
                        actual.reward,
                        expected["reward"].as_f64().unwrap(),
                        "{name} reward"
                    );
                    assert_eq!(
                        actual.inverted,
                        expected["inverted"].as_bool().unwrap(),
                        "{name} inverted"
                    );
                    assert_eq!(
                        actual.ordering_valid,
                        expected["orderingValid"].as_bool().unwrap(),
                        "{name} orderingValid"
                    );
                    let fixes: Vec<String> = expected["fixes"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|f| f.as_str().unwrap().to_string())
                        .collect();
                    assert_eq!(actual.fixes, fixes, "{name} fixes");
                }
                "distances" => {
                    let actual = risk_reward_distances(
                        input["entry"].as_f64().unwrap(),
                        input["stopLoss"].as_f64().unwrap(),
                        &target_list(&input["takeProfits"]),
                    );
                    assert_eq!(actual.risk, expected["risk"].as_f64().unwrap(), "{name} risk");
                    assert_eq!(
                        actual.reward,
                        expected["reward"].as_f64().unwrap(),
                        "{name} reward"
                    );
                    assert_eq!(actual.ratio, expected["ratio"].as_f64().unwrap(), "{name} ratio");
                }
                other => panic!("unhandled fixture case {other}"),
            }
        }
    }

    #[test]
    fn non_finite_levels_are_ignored() {
        assert_eq!(
            nearest_target_price(
                100.0,
                &[Some(f64::NAN), Some(f64::INFINITY), None, Some(0.0), Some(-5.0)]
            ),
            None
        );
        assert_eq!(
            first_target_distance(100.0, &[Some(100.0), Some(f64::NAN)]),
            None
        );
        assert_eq!(
            planned_risk_reward(Some(f64::NAN), Some(95.0), &[Some(110.0)]),
            0.0
        );
        assert_eq!(
            planned_risk_reward(Some(100.0), Some(f64::NAN), &[Some(110.0)]),
            0.0
        );
        assert_eq!(
            planned_risk_reward(Some(100.0), Some(95.0), &[Some(f64::NAN)]),
            0.0
        );
    }

    #[test]
    fn zero_risk_or_no_target_is_zero() {
        assert_eq!(
            planned_risk_reward(Some(100.0), Some(100.0), &[Some(110.0)]),
            0.0
        );
        assert_eq!(planned_risk_reward(Some(100.0), Some(95.0), &[]), 0.0);
        assert_eq!(planned_risk_reward(None, None, &[Some(110.0)]), 0.0);
    }

    #[test]
    fn nearest_target_ignores_nonpositive_and_zero_distance() {
        assert_eq!(nearest_target_price(100.0, &[Some(-5.0)]), None);
        assert_eq!(nearest_target_price(100.0, &[Some(100.0)]), None);
        // A tie keeps the first listed target (`distance >= best` skips later).
        assert_eq!(
            nearest_target_price(100.0, &[Some(110.0), Some(90.0)]),
            Some(110.0)
        );
        assert_eq!(
            nearest_target_price(100.0, &[Some(120.0), Some(108.0)]),
            Some(108.0)
        );
    }

    #[test]
    fn targets_by_distance_dedupes_and_sorts() {
        assert_eq!(
            targets_by_distance(
                Some(100.0),
                &[Some(120.0), Some(90.0), Some(90.0), Some(100.0), None, Some(f64::NAN)]
            ),
            vec![90.0, 120.0]
        );
        assert!(targets_by_distance(None, &[Some(110.0)]).is_empty());
        assert!(targets_by_distance(Some(f64::NAN), &[Some(110.0)]).is_empty());
    }

    #[test]
    fn signed_refuses_inverted_target_and_reports_the_mirror() {
        let result = planned_risk_reward_signed(
            100.0,
            95.0,
            &[Some(90.0)],
            PlannedRiskDirection::Long,
        );
        assert!(result.inverted);
        assert!(!result.ordering_valid);
        assert_eq!(result.ratio, 0.0);
        assert_eq!(result.risk, 5.0);
        assert_eq!(result.reward, 10.0);
        assert_eq!(
            result.fixes,
            vec![
                "Long take-profit 90 is on the wrong side of the 100 entry (a long target must sit above it) — mirrored to 110.".to_string()
            ]
        );
    }

    #[test]
    fn signed_valid_long_matches_the_unsigned_ratio() {
        let signed = planned_risk_reward_signed(
            100.0,
            95.0,
            &[Some(120.0), Some(108.0)],
            PlannedRiskDirection::Long,
        );
        let unsigned = planned_risk_reward(Some(100.0), Some(95.0), &[Some(120.0), Some(108.0)]);
        assert_eq!(signed.ratio, unsigned);
        assert!(!signed.inverted);
        assert!(signed.ordering_valid);
        assert!(signed.fixes.is_empty());
    }

    #[test]
    fn sanitize_level_ordering_reports_every_repair() {
        // Stop exactly on entry: flagged, not mirrored.
        let degenerate = sanitize_level_ordering(
            LevelOrderDirection::Long,
            Some(100.0),
            Some(100.0),
            &[Some(110.0)],
        );
        assert!(!degenerate.ok);
        assert_eq!(
            degenerate.fixes,
            vec![
                "Long stop loss sits exactly on the 100 entry — zero risk distance; cannot be mirrored, plan left as-is and flagged.".to_string()
            ]
        );

        // Broken TP ladder: re-sorted into profit, message names the old order.
        let ladder = sanitize_level_ordering(
            LevelOrderDirection::Long,
            Some(100.0),
            Some(95.0),
            &[Some(110.0), Some(105.0)],
        );
        assert!(!ladder.ok);
        assert_eq!(ladder.corrected_take_profits, vec![Some(105.0), Some(110.0)]);
        assert_eq!(
            ladder.fixes,
            vec![
                "Long take-profit ladder was not monotonic (110 → 105) — re-sorted so TP1..TP3 ascend away from entry.".to_string()
            ]
        );

        // Neutral passes through untouched.
        let neutral = sanitize_level_ordering(
            LevelOrderDirection::Neutral,
            Some(100.0),
            Some(105.0),
            &[Some(90.0)],
        );
        assert!(neutral.ok);
        assert_eq!(neutral.corrected_stop_loss, Some(105.0));
        assert_eq!(neutral.corrected_take_profits, vec![Some(90.0)]);
    }

    #[test]
    fn formatting_is_reward_first_and_r_multiple_has_no_suffix() {
        assert_eq!(fmt_risk_reward(2.4, 1), "2.4:1");
        assert_eq!(fmt_risk_reward(1.37, 2), "1.37:1");
        assert_eq!(fmt_risk_reward(f64::NAN, 2), "—");
        // JS toFixed rounds exact ties away from zero.
        assert_eq!(fmt_risk_reward(1.25, 1), "1.3:1");
        assert_eq!(fmt_r_multiple(1.8), "1.80");
        assert_eq!(fmt_r_multiple(f64::INFINITY), "—");
    }
}
