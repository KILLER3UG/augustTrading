//! Deterministic `--csmf-gate` enforcement for `august-cli` and `august-mcp`.
//!
//! Single Rust source of truth matching the verified K2-CSMF-v2 causal gate
//! (kept in exact parity with `src/services/trade/csmfGateCore.ts`):
//!   1. `csmf_neutral_gate`        : blocks `present_trade` when causal signal is not LONG_ENTRY / SHORT_ENTRY.
//!   2. `csmf_direction_mismatch`  : blocks `present_trade` when direction opposes causal signal.
//!   3. `csmf_missing_hedge`       : blocks `present_trade` unless a structured opposing `hedgeLeg` matches
//!                                   `recommendedHedgeSymbol` OR the hedge symbol is cited as a standalone token in `rationale`.
//!   4. `csmf_positive_ev_hold`    : Look-Before-You-Leap hold on the first `decline_trade` against a positive-EV
//!                                   signal; allows a second decline only with an explicit hard-catalyst reason or `heldOnce`.

use serde_json::{json, Value};

pub const ALLOWED_VETO_CATEGORIES: [&str; 6] = [
    "EXPLOIT_HACK",
    "DELISTING_NOTICE",
    "REGULATORY_ACTION",
    "CHAIN_HALT",
    "COLLATERAL_OR_MARGIN_CUT",
    "TOKEN_MIGRATION_HALT",
];

fn norm_upper(raw: Option<&str>) -> String {
    raw.unwrap_or("").trim().to_uppercase()
}

fn expected_direction(signal: &str) -> Option<&'static str> {
    match signal {
        "LONG_ENTRY" => Some("Long"),
        "SHORT_ENTRY" => Some("Short"),
        _ => None,
    }
}

fn opposing_direction(dir: &str) -> &'static str {
    if dir == "Long" { "Short" } else { "Long" }
}

fn norm_direction(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "long" | "buy" => Some("Long"),
        "short" | "sell" => Some("Short"),
        _ => None,
    }
}

/// Match `symbol` on alphanumeric word boundaries so e.g. `OPUSDT` never matches `POPUSDT`.
/// Always advances on UTF-8 char boundaries so non-ASCII input can never panic.
fn contains_symbol_token(text: &str, symbol_upper: &str) -> bool {
    if symbol_upper.is_empty() {
        return false;
    }
    let upper = text.to_uppercase();
    let needle_len = symbol_upper.len();
    let mut start = 0;
    while let Some(pos) = upper[start..].find(symbol_upper) {
        let abs_start = start + pos;
        let abs_end = abs_start + needle_len;
        let left_ok = upper[..abs_start]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_ascii_alphanumeric());
        let right_ok = upper[abs_end..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_ascii_alphanumeric());
        if left_ok && right_ok {
            return true;
        }
        let step = upper[abs_start..].chars().next().map_or(1, char::len_utf8);
        start = abs_start + step;
    }
    false
}

/// Evaluate a trade proposal or decline against a strictly causal CSMF signal.
pub fn evaluate_csmf_gate(input: &Value) -> Result<Value, String> {
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");

    let csmf = input.get("csmf").and_then(Value::as_object);
    let raw_signal = norm_upper(csmf.and_then(|c| c.get("signal")).and_then(Value::as_str));
    let signal = if raw_signal.is_empty() {
        "DECLINE_NEUTRAL".to_owned()
    } else {
        raw_signal
    };
    let hedge_sym = norm_upper(
        csmf.and_then(|c| {
            c.get("recommendedHedgeSymbol")
                .and_then(Value::as_str)
                .or_else(|| {
                    c.get("recommended_hedge")
                        .and_then(|h| h.get("symbol"))
                        .and_then(Value::as_str)
                })
        }),
    );
    let rank = csmf.and_then(|c| {
        c.get("rankInTop30")
            .and_then(Value::as_u64)
            .or_else(|| c.get("rank_in_top30").and_then(Value::as_u64))
    });

    match action {
        "present_trade" => {
            let Some(exp_dir) = expected_direction(&signal) else {
                return Ok(json!({
                    "ok": false,
                    "held": true,
                    "errorCode": "csmf_neutral_gate",
                    "signal": signal,
                    "repairHint": format!("Blocked: causal K2-CSMF signal is {signal} (no positive-EV entry edge). Call decline_trade instead."),
                }));
            };

            let raw_dir = input.get("direction").and_then(Value::as_str);
            let dir = raw_dir.and_then(norm_direction);
            if dir != Some(exp_dir) {
                let shown = dir.unwrap_or_else(|| {
                    raw_dir
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("unset")
                });
                let mut out = json!({
                    "ok": false,
                    "held": true,
                    "errorCode": "csmf_direction_mismatch",
                    "signal": signal,
                    "expectedDirection": exp_dir,
                    "repairHint": format!("Blocked: causal K2-CSMF signal is {signal} ({exp_dir}), not {shown}. Align direction and re-run trade_math."),
                });
                if let Some(d) = dir {
                    out["direction"] = json!(d);
                }
                return Ok(out);
            }
            let dir = exp_dir;

            let exp_hedge_dir = opposing_direction(dir);
            let hedge_obj = input.get("hedgeLeg").and_then(Value::as_object);
            let structured_sym = norm_upper(
                hedge_obj
                    .and_then(|h| h.get("symbol"))
                    .and_then(Value::as_str),
            );
            let has_direction_key = hedge_obj.is_some_and(|h| h.contains_key("direction"));
            if let Some(h) = hedge_obj {
                if !structured_sym.is_empty() || has_direction_key {
                    let hd_raw = h.get("direction").and_then(Value::as_str);
                    let hd = hd_raw.and_then(norm_direction);
                    if hd != Some(exp_hedge_dir) {
                        let shown = hd_raw
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("unset");
                        return Ok(json!({
                            "ok": false,
                            "held": true,
                            "errorCode": "csmf_missing_hedge",
                            "signal": signal,
                            "direction": dir,
                            "expectedDirection": exp_dir,
                            "requiredHedgeSymbol": if hedge_sym.is_empty() { Value::Null } else { json!(hedge_sym) },
                            "repairHint": format!("Invalid hedgeLeg direction \"{shown}\": a {dir} trade requires an opposing {exp_hedge_dir} hedge leg."),
                        }));
                    }
                }
            }

            let structured_match = if !hedge_sym.is_empty() {
                !structured_sym.is_empty() && structured_sym == hedge_sym
            } else {
                !structured_sym.is_empty()
            };

            if !hedge_sym.is_empty() {
                let rationale = input.get("rationale").and_then(Value::as_str).unwrap_or("");
                let rationale_has_hedge = contains_symbol_token(rationale, &hedge_sym);
                if !structured_match && !rationale_has_hedge {
                    return Ok(json!({
                        "ok": false,
                        "held": true,
                        "errorCode": "csmf_missing_hedge",
                        "signal": signal,
                        "direction": dir,
                        "expectedDirection": exp_dir,
                        "requiredHedgeSymbol": hedge_sym,
                        "repairHint": format!("Market-neutral pair hedge required: attach opposing {exp_hedge_dir} hedgeLeg.symbol=\"{hedge_sym}\" (or cite {hedge_sym} in rationale)."),
                    }));
                }
            }

            let resolved_hedge = if structured_match {
                json!(structured_sym)
            } else if !hedge_sym.is_empty() {
                json!(hedge_sym)
            } else {
                Value::Null
            };

            Ok(json!({
                "ok": true,
                "held": false,
                "gateStatus": "ALIGNED",
                "signal": signal,
                "direction": dir,
                "expectedDirection": exp_dir,
                "requiredHedgeSymbol": if hedge_sym.is_empty() { Value::Null } else { json!(hedge_sym) },
                "hedgeSymbol": resolved_hedge,
                "hedgeStructured": structured_match,
            }))
        }
        "decline_trade" => {
            if let Some(exp_dir) = expected_direction(&signal) {
                let held_once = input.get("heldOnce").and_then(Value::as_bool).unwrap_or(false);
                let veto_cat = norm_upper(input.get("vetoCategory").and_then(Value::as_str));
                let catalyst_reason = input
                    .get("catalystReason")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let has_hard_catalyst = ALLOWED_VETO_CATEGORIES.contains(&veto_cat.as_str())
                    && catalyst_reason.chars().count() >= 12;

                if !held_once && !has_hard_catalyst {
                    let hedge_note = if hedge_sym.is_empty() {
                        "with a market-neutral hedge".to_owned()
                    } else {
                        format!("citing {hedge_sym}")
                    };
                    return Ok(json!({
                        "ok": false,
                        "held": true,
                        "errorCode": "csmf_positive_ev_hold",
                        "signal": signal,
                        "expectedDirection": exp_dir,
                        "rankInTop30": rank,
                        "requiredHedgeSymbol": if hedge_sym.is_empty() { Value::Null } else { json!(hedge_sym) },
                        "allowedVetoCategories": ALLOWED_VETO_CATEGORIES,
                        "repairHint": format!(
                            "Look-Before-You-Leap hold: causal K2-CSMF signal is {signal} ({exp_dir}). Present the paired trade {hedge_note} unless a verified hard catalyst invalidates it."
                        ),
                    }));
                }

                return Ok(json!({
                    "ok": true,
                    "held": false,
                    "gateStatus": if has_hard_catalyst { "HARD_CATALYST_VETO" } else { "DECLINE_AFTER_HOLD" },
                    "signal": signal,
                    "expectedDirection": exp_dir,
                    "vetoCategory": if veto_cat.is_empty() { Value::Null } else { json!(veto_cat) },
                }));
            }

            Ok(json!({
                "ok": true,
                "held": false,
                "gateStatus": "NEUTRAL_DECLINED",
                "signal": signal,
            }))
        }
        other => Ok(json!({
            "ok": false,
            "held": false,
            "errorCode": "invalid_action",
            "signal": signal,
            "repairHint": format!("Unknown action \"{other}\" (expected \"present_trade\" or \"decline_trade\")."),
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::evaluate_csmf_gate;
    use serde_json::{json, Value};

    #[test]
    fn blocks_present_on_neutral_signal() {
        let out = evaluate_csmf_gate(&json!({
            "action": "present_trade",
            "direction": "Long",
            "rationale": "looks bullish",
            "csmf": { "signal": "DECLINE_NEUTRAL" }
        }))
        .unwrap();
        assert_eq!(out["ok"], false);
        assert_eq!(out["held"], true);
        assert_eq!(out["errorCode"], "csmf_neutral_gate");
    }

    #[test]
    fn blocks_direction_mismatch() {
        let out = evaluate_csmf_gate(&json!({
            "action": "present_trade",
            "direction": "Short",
            "rationale": "hedge BTCUSDT",
            "csmf": { "signal": "LONG_ENTRY", "recommendedHedgeSymbol": "BTCUSDT" }
        }))
        .unwrap();
        assert_eq!(out["ok"], false);
        assert_eq!(out["errorCode"], "csmf_direction_mismatch");
    }

    #[test]
    fn blocks_same_direction_missing_direction_and_substring_false_positive() {
        let same_dir = evaluate_csmf_gate(&json!({
            "action": "present_trade",
            "direction": "Long",
            "hedgeLeg": { "symbol": "ETHUSDT", "direction": "Long" },
            "csmf": { "signal": "LONG_ENTRY", "recommendedHedgeSymbol": "ETHUSDT" }
        }))
        .unwrap();
        assert_eq!(same_dir["ok"], false);
        assert_eq!(same_dir["errorCode"], "csmf_missing_hedge");

        let omitted_dir = evaluate_csmf_gate(&json!({
            "action": "present_trade",
            "direction": "Long",
            "hedgeLeg": { "symbol": "ETHUSDT" },
            "csmf": { "signal": "LONG_ENTRY", "recommendedHedgeSymbol": "ETHUSDT" }
        }))
        .unwrap();
        assert_eq!(omitted_dir["ok"], false);
        assert_eq!(omitted_dir["errorCode"], "csmf_missing_hedge");

        let substr = evaluate_csmf_gate(&json!({
            "action": "present_trade",
            "direction": "Long",
            "rationale": "Watching POPUSDT momentum",
            "csmf": { "signal": "LONG_ENTRY", "recommendedHedgeSymbol": "OPUSDT" }
        }))
        .unwrap();
        assert_eq!(substr["ok"], false);
        assert_eq!(substr["errorCode"], "csmf_missing_hedge");
    }

    #[test]
    fn non_ascii_symbol_token_never_panics() {
        let out = evaluate_csmf_gate(&json!({
            "action": "present_trade",
            "direction": "Long",
            "rationale": "A\u{00e9}USDT1 vs \u{00e9}USDT",
            "csmf": { "signal": "LONG_ENTRY", "recommendedHedgeSymbol": "\u{00e9}USDT" }
        }))
        .unwrap();
        assert_eq!(out["ok"], true);
        assert_eq!(out["gateStatus"], "ALIGNED");
    }

    #[test]
    fn null_primary_keys_fall_back_to_snake_case_and_mismatched_hedge_symbol_is_not_reported() {
        let out = evaluate_csmf_gate(&json!({
            "action": "present_trade",
            "direction": "Long",
            "rationale": "Paired with ETHUSDT short hedge",
            "hedgeLeg": { "symbol": "DOGEUSDT", "direction": "Short" },
            "csmf": {
                "signal": "LONG_ENTRY",
                "recommendedHedgeSymbol": null,
                "recommended_hedge": { "symbol": "ETHUSDT" },
                "rankInTop30": null,
                "rank_in_top30": 3
            }
        }))
        .unwrap();
        assert_eq!(out["ok"], true);
        assert_eq!(out["hedgeStructured"], false);
        assert_eq!(out["hedgeSymbol"], "ETHUSDT");
    }

    #[test]
    fn replays_shared_ts_rust_parity_fixture_identically() {
        let raw = include_str!("../../../tests/fixtures/csmfGate.parity.json");
        let cases: Vec<Value> = serde_json::from_str(raw).unwrap();
        assert!(cases.len() >= 10);
        for case in cases {
            let name = case["name"].as_str().unwrap_or("unnamed");
            let actual = evaluate_csmf_gate(&case["input"]).unwrap();
            assert_eq!(actual, case["expected"], "parity mismatch on case: {name}");
        }
    }
}
