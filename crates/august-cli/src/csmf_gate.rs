//! The `--csmf-gate` check for `august-cli` and `august-mcp`. Twin of
//! `src/services/trade/csmfGateCore.ts`: change both. It refuses or holds a commit for one of these
//! reasons:
//!
//! - `csmf_neutral_gate`: a trade is presented while the signal is not LONG_ENTRY or SHORT_ENTRY.
//! - `csmf_direction_mismatch`: the trade goes against the signal.
//! - `csmf_missing_hedge`: no opposing `hedgeLeg` on `recommendedHedgeSymbol`, and the rationale
//!   does not name that symbol.
//! - `csmf_positive_ev_hold`: the first decline of a signal with a positive expected value is held.
//!   The second one passes with a hard-catalyst reason or `heldOnce`.

use serde_json::{json, Value};

pub const ALLOWED_VETO_CATEGORIES: [&str; 6] = [
    "EXPLOIT_HACK",
    "DELISTING_NOTICE",
    "REGULATORY_ACTION",
    "CHAIN_HALT",
    "COLLATERAL_OR_MARGIN_CUT",
    "TOKEN_MIGRATION_HALT",
];

fn norm_upper(raw: &Value) -> String {
    raw.as_str().unwrap_or("").trim().to_uppercase()
}

fn norm_direction(raw: &Value) -> Option<&'static str> {
    match raw.as_str()?.trim().to_ascii_lowercase().as_str() {
        "long" | "buy" => Some("Long"),
        "short" | "sell" => Some("Short"),
        _ => None,
    }
}

/// A direction as the agent wrote it, for an error text.
fn shown_direction(raw: &Value) -> &str {
    raw.as_str().map(str::trim).filter(|text| !text.is_empty()).unwrap_or("unset")
}

fn null_if_empty(text: &str) -> Value {
    if text.is_empty() { Value::Null } else { json!(text) }
}

/// Whether `text` has `symbol` as a whole word, so `OPUSDT` does not match `POPUSDT`. It moves by
/// whole characters, so non-ASCII text cannot panic.
fn contains_symbol_token(text: &str, symbol_upper: &str) -> bool {
    let upper = text.to_uppercase();
    let is_edge = |c: Option<char>| c.is_none_or(|c| !c.is_ascii_alphanumeric());
    upper.char_indices().any(|(at, _)| {
        upper[at..].strip_prefix(symbol_upper).is_some_and(|after| {
            is_edge(upper[..at].chars().next_back()) && is_edge(after.chars().next())
        })
    })
}

/// The parts of the CSMF signal that the rules use.
struct Csmf {
    signal: String,
    /// The direction of an entry signal, `None` for any other signal.
    direction: Option<&'static str>,
    /// The coin to hedge with, empty when the signal names none.
    hedge: String,
    rank: Option<u64>,
}

impl Csmf {
    fn read(csmf: &Value) -> Self {
        let mut signal = norm_upper(&csmf["signal"]);
        if signal.is_empty() {
            signal = "DECLINE_NEUTRAL".into();
        }
        let hedge = match &csmf["recommendedHedgeSymbol"] {
            symbol @ Value::String(_) => symbol,
            _ => &csmf["recommended_hedge"]["symbol"],
        };
        Csmf {
            direction: match signal.as_str() {
                "LONG_ENTRY" => Some("Long"),
                "SHORT_ENTRY" => Some("Short"),
                _ => None,
            },
            hedge: norm_upper(hedge),
            rank: csmf["rankInTop30"].as_u64().or_else(|| csmf["rank_in_top30"].as_u64()),
            signal,
        }
    }
}

/// Checks a trade, or a refusal of one, against the signal.
pub fn evaluate_csmf_gate(input: &Value) -> Value {
    let csmf = Csmf::read(&input["csmf"]);
    match input["action"].as_str().unwrap_or("").trim() {
        "present_trade" => check_trade(input, &csmf),
        "decline_trade" => check_decline(input, &csmf),
        other => json!({
            "ok": false,
            "held": false,
            "errorCode": "invalid_action",
            "signal": csmf.signal,
            "repairHint": format!("Unknown action \"{other}\" (expected \"present_trade\" or \"decline_trade\")."),
        }),
    }
}

fn check_trade(input: &Value, csmf: &Csmf) -> Value {
    let Csmf { signal, hedge, .. } = csmf;
    let Some(expected) = csmf.direction else {
        return json!({
            "ok": false,
            "held": true,
            "errorCode": "csmf_neutral_gate",
            "signal": signal,
            "repairHint": format!("Blocked: causal K2-CSMF signal is {signal} (no positive-EV entry edge). Call decline_trade instead."),
        });
    };

    let direction = norm_direction(&input["direction"]);
    if direction != Some(expected) {
        let shown = direction.unwrap_or_else(|| shown_direction(&input["direction"]));
        let mut out = json!({
            "ok": false,
            "held": true,
            "errorCode": "csmf_direction_mismatch",
            "signal": signal,
            "expectedDirection": expected,
            "repairHint": format!("Blocked: causal K2-CSMF signal is {signal} ({expected}), not {shown}. Align direction and re-run trade_math."),
        });
        if let Some(direction) = direction {
            out["direction"] = json!(direction);
        }
        return out;
    }

    let opposite = if expected == "Long" { "Short" } else { "Long" };
    let missing_hedge = |hint: String| {
        json!({
            "ok": false,
            "held": true,
            "errorCode": "csmf_missing_hedge",
            "signal": signal,
            "direction": expected,
            "expectedDirection": expected,
            "requiredHedgeSymbol": null_if_empty(hedge),
            "repairHint": hint,
        })
    };
    let leg = &input["hedgeLeg"];
    let leg_symbol = norm_upper(&leg["symbol"]);
    let has_leg = !leg_symbol.is_empty() || leg.get("direction").is_some();
    if has_leg && norm_direction(&leg["direction"]) != Some(opposite) {
        let shown = shown_direction(&leg["direction"]);
        return missing_hedge(format!(
            "Invalid hedgeLeg direction \"{shown}\": a {expected} trade requires an opposing {opposite} hedge leg."
        ));
    }
    let is_structured = if hedge.is_empty() { !leg_symbol.is_empty() } else { leg_symbol == *hedge };
    let rationale = input["rationale"].as_str().unwrap_or("");
    if !hedge.is_empty() && !is_structured && !contains_symbol_token(rationale, hedge) {
        return missing_hedge(format!(
            "Market-neutral pair hedge required: attach opposing {opposite} hedgeLeg.symbol=\"{hedge}\" (or cite {hedge} in rationale)."
        ));
    }

    json!({
        "ok": true,
        "held": false,
        "gateStatus": "ALIGNED",
        "signal": signal,
        "direction": expected,
        "expectedDirection": expected,
        "requiredHedgeSymbol": null_if_empty(hedge),
        "hedgeSymbol": null_if_empty(if is_structured { &leg_symbol } else { hedge }),
        "hedgeStructured": is_structured,
    })
}

fn check_decline(input: &Value, csmf: &Csmf) -> Value {
    let Csmf { signal, hedge, .. } = csmf;
    let Some(expected) = csmf.direction else {
        return json!({
            "ok": true,
            "held": false,
            "gateStatus": "NEUTRAL_DECLINED",
            "signal": signal,
        });
    };

    let veto = norm_upper(&input["vetoCategory"]);
    let reason = input["catalystReason"].as_str().unwrap_or("").trim();
    let has_hard_catalyst =
        ALLOWED_VETO_CATEGORIES.contains(&veto.as_str()) && reason.chars().count() >= 12;
    if !has_hard_catalyst && input["heldOnce"] != json!(true) {
        let hedge_note = if hedge.is_empty() {
            "with a market-neutral hedge".to_owned()
        } else {
            format!("citing {hedge}")
        };
        return json!({
            "ok": false,
            "held": true,
            "errorCode": "csmf_positive_ev_hold",
            "signal": signal,
            "expectedDirection": expected,
            "rankInTop30": csmf.rank,
            "requiredHedgeSymbol": null_if_empty(hedge),
            "allowedVetoCategories": ALLOWED_VETO_CATEGORIES,
            "repairHint": format!(
                "Look-Before-You-Leap hold: causal K2-CSMF signal is {signal} ({expected}). Present the paired trade {hedge_note} unless a verified hard catalyst invalidates it."
            ),
        });
    }

    json!({
        "ok": true,
        "held": false,
        "gateStatus": if has_hard_catalyst { "HARD_CATALYST_VETO" } else { "DECLINE_AFTER_HOLD" },
        "signal": signal,
        "expectedDirection": expected,
        "vetoCategory": null_if_empty(&veto),
    })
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
        }));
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
        }));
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
        }));
        assert_eq!(same_dir["ok"], false);
        assert_eq!(same_dir["errorCode"], "csmf_missing_hedge");

        let omitted_dir = evaluate_csmf_gate(&json!({
            "action": "present_trade",
            "direction": "Long",
            "hedgeLeg": { "symbol": "ETHUSDT" },
            "csmf": { "signal": "LONG_ENTRY", "recommendedHedgeSymbol": "ETHUSDT" }
        }));
        assert_eq!(omitted_dir["ok"], false);
        assert_eq!(omitted_dir["errorCode"], "csmf_missing_hedge");

        let substr = evaluate_csmf_gate(&json!({
            "action": "present_trade",
            "direction": "Long",
            "rationale": "Watching POPUSDT momentum",
            "csmf": { "signal": "LONG_ENTRY", "recommendedHedgeSymbol": "OPUSDT" }
        }));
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
        }));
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
        }));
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
            let actual = evaluate_csmf_gate(&case["input"]);
            assert_eq!(actual, case["expected"], "parity mismatch on case: {name}");
        }
    }
}
