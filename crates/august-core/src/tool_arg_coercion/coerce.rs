//! Repairs the arguments of one tool call: other names, numbers as text, wrong capitals.

use crate::js::js_trim;

use super::js_value::{entry_get, entry_remove, entry_set, JsValue};
use super::numbers::parse_finite_numeric_string;

/// The coerced bag plus the audit trail of every applied coercion.
#[derive(Debug, Clone, PartialEq)]
pub struct CoercedToolArgs {
    pub args: JsValue,
    pub coercions: Vec<String>,
}

fn apply_aliases(
    out: &mut Vec<(String, JsValue)>,
    aliases: &[(&str, &str)],
    coercions: &mut Vec<String>,
) {
    for (from, to) in aliases {
        let target_missing = matches!(
            entry_get(out, to),
            None | Some(JsValue::Undefined)
        );
        if !target_missing {
            continue;
        }
        let source = entry_get(out, from).cloned();
        if let Some(source) = source {
            if !matches!(source, JsValue::Undefined) {
                entry_set(out, to, source);
                entry_remove(out, from);
                coercions.push(format!("alias:{from}->{to}"));
            }
        }
    }
}

fn coerce_numeric_fields(
    out: &mut Vec<(String, JsValue)>,
    fields: &[&str],
    coercions: &mut Vec<String>,
) {
    for field in fields {
        let value = entry_get(out, field).cloned();
        if let Some(value) = value {
            if let Some(number) = parse_finite_numeric_string(&value) {
                entry_set(out, field, JsValue::Number(number));
                coercions.push(format!("string->number:{field}"));
            }
        }
    }
}

fn coerce_number_array_field(
    out: &mut Vec<(String, JsValue)>,
    field: &str,
    coercions: &mut Vec<String>,
) {
    let Some(value) = entry_get(out, field).cloned() else {
        return;
    };
    match value {
        JsValue::Undefined | JsValue::Null => {}
        JsValue::Number(number) if number.is_finite() => {
            entry_set(out, field, JsValue::Array(vec![JsValue::Number(number)]));
            coercions.push(format!("scalar->array:{field}"));
        }
        JsValue::String(_) => {
            if let Some(number) = parse_finite_numeric_string(&value) {
                entry_set(out, field, JsValue::Array(vec![JsValue::Number(number)]));
                coercions.push(format!("scalar_string->array:{field}"));
            }
        }
        JsValue::Array(items) => {
            let mut changed = false;
            let next: Vec<JsValue> = items
                .into_iter()
                .map(|item| match parse_finite_numeric_string(&item) {
                    Some(number) => {
                        changed = true;
                        JsValue::Number(number)
                    }
                    None => item,
                })
                .collect();
            if changed {
                entry_set(out, field, JsValue::Array(next));
                coercions.push(format!("string_items->numbers:{field}"));
            }
        }
        _ => {}
    }
}

/// Repair the arguments of a trading tool: other names and capitals, numbers as text, and single
/// values where a list belongs. `raw_args` is not changed.
pub fn coerce_tool_arguments(tool_name: &str, raw_args: Option<&JsValue>) -> CoercedToolArgs {
    let mut out: Vec<(String, JsValue)> = match raw_args {
        Some(JsValue::Object(entries)) => entries.clone(),
        // `{ ...rawArgs }` spreads an array into its index keys.
        Some(JsValue::Array(items)) => items
            .iter()
            .enumerate()
            .map(|(index, item)| (index.to_string(), item.clone()))
            .collect(),
        _ => Vec::new(),
    };
    let mut coercions: Vec<String> = Vec::new();

    match tool_name {
        "present_trade" => {
            apply_aliases(
                &mut out,
                &[
                    ("stop_loss", "stopLoss"),
                    ("take_profits", "takeProfits"),
                    ("risk_pct", "riskPct"),
                    ("skill_slug", "skillSlug"),
                    ("entry_price", "entry"),
                    ("entryPrice", "entry"),
                ],
                &mut coercions,
            );
            coerce_numeric_fields(&mut out, &["entry", "stopLoss", "riskPct"], &mut coercions);
            coerce_number_array_field(&mut out, "takeProfits", &mut coercions);
            if let Some(JsValue::String(direction)) = entry_get(&out, "direction").cloned() {
                let lower = js_trim(&direction).to_lowercase();
                if lower == "long" && direction != "Long" {
                    entry_set(&mut out, "direction", JsValue::String("Long".to_string()));
                    coercions.push("case:direction->Long".to_string());
                } else if lower == "short" && direction != "Short" {
                    entry_set(&mut out, "direction", JsValue::String("Short".to_string()));
                    coercions.push("case:direction->Short".to_string());
                }
            }
        }
        "paper_order" => {
            apply_aliases(
                &mut out,
                &[
                    ("entryPrice", "entry_price"),
                    ("entry", "entry_price"),
                    ("stopLoss", "stop_loss"),
                    ("takeProfits", "take_profits"),
                    ("riskPct", "risk_pct"),
                    ("notionalUsd", "notional_usd"),
                    ("positionId", "position_id"),
                    ("orderId", "order_id"),
                    ("skillSlug", "skill_slug"),
                    ("cancelIf", "cancel_if"),
                    ("closeReason", "close_reason"),
                    ("closePct", "close_pct"),
                    ("profitFade", "profit_fade"),
                    ("candleInvalidation", "candle_invalidation"),
                ],
                &mut coercions,
            );
            coerce_numeric_fields(
                &mut out,
                &[
                    "entry_price",
                    "stop_loss",
                    "risk_pct",
                    "notional_usd",
                    "leverage",
                    "close_pct",
                ],
                &mut coercions,
            );
            coerce_number_array_field(&mut out, "take_profits", &mut coercions);
            if let Some(JsValue::String(side)) = entry_get(&out, "side").cloned() {
                let lower = js_trim(&side).to_lowercase();
                if (lower == "long" || lower == "short") && side != lower {
                    entry_set(&mut out, "side", JsValue::String(lower.clone()));
                    coercions.push(format!("case:side->{lower}"));
                }
            }
        }
        "trade_math" => {
            apply_aliases(
                &mut out,
                &[
                    ("stopLoss", "stop_loss"),
                    ("takeProfits", "take_profits"),
                    ("entryPrice", "entry"),
                    ("entry_price", "entry"),
                    ("tpWeights", "tp_weights"),
                    ("equityUsd", "equity_usd"),
                    ("riskPercent", "risk_percent"),
                    ("expectedHoldHours", "expected_hold_hours"),
                ],
                &mut coercions,
            );
            coerce_numeric_fields(
                &mut out,
                &[
                    "entry",
                    "stop_loss",
                    "equity_usd",
                    "risk_percent",
                    "leverage",
                    "expected_hold_hours",
                ],
                &mut coercions,
            );
            coerce_number_array_field(&mut out, "take_profits", &mut coercions);
            coerce_number_array_field(&mut out, "tp_weights", &mut coercions);
        }
        _ => {}
    }

    CoercedToolArgs {
        args: JsValue::Object(out),
        coercions,
    }
}
