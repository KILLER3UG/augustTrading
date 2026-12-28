//! One text for equal arguments, whatever the order of their keys.

use crate::math::js_number_to_string;

use super::js_value::{utf16_cmp, JsValue};
use super::json_write::js_json_stringify;

fn normalize_for_hash(value: &JsValue) -> JsValue {
    match value {
        JsValue::Undefined | JsValue::Null => JsValue::Null,
        JsValue::Number(number) if number.is_finite() => JsValue::Number(*number),
        JsValue::Number(number) => JsValue::String(js_number_to_string(*number)),
        JsValue::Array(items) => {
            JsValue::Array(items.iter().map(normalize_for_hash).collect())
        }
        JsValue::Object(entries) => {
            let mut kept: Vec<&(String, JsValue)> = entries
                .iter()
                .filter(|(_, item)| !matches!(item, JsValue::Undefined))
                .collect();
            kept.sort_by(|a, b| utf16_cmp(&a.0, &b.0));
            JsValue::Object(
                kept.into_iter()
                    .map(|(key, item)| (key.clone(), normalize_for_hash(item)))
                    .collect(),
            )
        }
        other => other.clone(),
    }
}

/// JSON with sorted keys, so that `{a:1,b:2}` and `{b:2,a:1}` get the same hash. `1` and `"1"` stay
/// different.
pub fn canonicalize_args_for_hash(value: &JsValue) -> String {
    js_json_stringify(&normalize_for_hash(value)).unwrap_or_else(|| "undefined".to_string())
}
