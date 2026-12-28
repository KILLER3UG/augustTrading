//! A JavaScript value, with the text, number and whitespace rules that go with it.

use std::cmp::Ordering;

/// A JavaScript value: JSON plus `undefined` and non-finite numbers. Objects keep the order of
/// their keys and have no repeats.
#[derive(Debug, Clone, PartialEq)]
pub enum JsValue {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsValue>),
    Object(Vec<(String, JsValue)>),
}

impl JsValue {
    /// The value stored under `key` when this is an object.
    pub fn get(&self, key: &str) -> Option<&JsValue> {
        match self {
            JsValue::Object(entries) => entries
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, value)| value),
            _ => None,
        }
    }

    /// The text of a string value.
    pub fn as_str(&self) -> Option<&str> {
        match self {
            JsValue::String(text) => Some(text),
            _ => None,
        }
    }

    /// The numeric value of a number value.
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            JsValue::Number(number) => Some(*number),
            _ => None,
        }
    }
}

impl From<serde_json::Value> for JsValue {
    fn from(value: serde_json::Value) -> Self {
        match value {
            serde_json::Value::Null => JsValue::Null,
            serde_json::Value::Bool(flag) => JsValue::Bool(flag),
            serde_json::Value::Number(number) => {
                JsValue::Number(number.as_f64().unwrap_or(f64::NAN))
            }
            serde_json::Value::String(text) => JsValue::String(text),
            serde_json::Value::Array(items) => {
                JsValue::Array(items.into_iter().map(JsValue::from).collect())
            }
            serde_json::Value::Object(map) => JsValue::Object(
                map.into_iter()
                    .map(|(key, value)| (key, JsValue::from(value)))
                    .collect(),
            ),
        }
    }
}

/// JavaScript's whitespace: what `\s` and `trim` match. Unlike `char::is_whitespace` it has U+FEFF
/// and lacks U+0085.
pub(super) fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

pub(super) fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

pub(super) fn js_trim_end(text: &str) -> &str {
    text.trim_end_matches(is_js_whitespace)
}

/// Order by UTF-16 unit, which differs from Rust's order above U+FFFF. Used in place of
/// `localeCompare`; see the top of this file.
pub(super) fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `Math.max(a, b)`: NaN wins over every other operand, unlike `f64::max`.
pub(super) fn js_math_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a >= b {
        a
    } else {
        b
    }
}

pub(super) fn entry_get<'a>(entries: &'a [(String, JsValue)], key: &str) -> Option<&'a JsValue> {
    entries
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, value)| value)
}

/// JS assignment: replace in place when the key exists, else append.
pub(super) fn entry_set(entries: &mut Vec<(String, JsValue)>, key: &str, value: JsValue) {
    if let Some(slot) = entries.iter_mut().find(|(k, _)| k == key) {
        slot.1 = value;
    } else {
        entries.push((key.to_string(), value));
    }
}

pub(super) fn entry_remove(entries: &mut Vec<(String, JsValue)>, key: &str) {
    if let Some(index) = entries.iter().position(|(k, _)| k == key) {
        entries.remove(index);
    }
}
