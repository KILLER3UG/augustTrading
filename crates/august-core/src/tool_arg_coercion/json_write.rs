//! `JSON.stringify`.

use crate::math::js_number_to_string;

use super::js_value::JsValue;

/// Write a string with JSON's escapes. Only control characters become `\u00XX`.
pub(super) fn write_json_string(text: &str, out: &mut String) {
    out.push('"');
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{9}' => out.push_str("\\t"),
            '\u{A}' => out.push_str("\\n"),
            '\u{C}' => out.push_str("\\f"),
            '\u{D}' => out.push_str("\\r"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// A key JavaScript treats as an array index (`"0"` to `"4294967294"`). These come first, in number
/// order.
pub(super) fn array_index(key: &str) -> Option<u32> {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 10 {
        return None;
    }
    if bytes[0] == b'0' && bytes.len() > 1 {
        return None;
    }
    if !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let value: u64 = key.parse().ok()?;
    if value < u32::MAX as u64 {
        Some(value as u32)
    } else {
        None
    }
}

fn write_json(value: &JsValue, out: &mut String) -> Option<()> {
    match value {
        JsValue::Undefined => return None,
        JsValue::Null => out.push_str("null"),
        JsValue::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        JsValue::Number(number) => {
            if number.is_finite() {
                out.push_str(&js_number_to_string(*number));
            } else {
                out.push_str("null");
            }
        }
        JsValue::String(text) => write_json_string(text, out),
        JsValue::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                match item {
                    JsValue::Undefined => out.push_str("null"),
                    other => write_json(other, out)?,
                }
            }
            out.push(']');
        }
        JsValue::Object(entries) => {
            out.push('{');
            let mut first = true;
            for (key, item) in ordered_entries(entries) {
                if matches!(item, JsValue::Undefined) {
                    continue;
                }
                if !first {
                    out.push(',');
                }
                first = false;
                write_json_string(key, out);
                out.push(':');
                write_json(item, out)?;
            }
            out.push('}');
        }
    }
    Some(())
}

/// JS own-property order: array indices ascending, then the rest in
/// insertion order.
fn ordered_entries(entries: &[(String, JsValue)]) -> Vec<(&String, &JsValue)> {
    let mut indices: Vec<(u32, &String, &JsValue)> = entries
        .iter()
        .filter_map(|(key, value)| array_index(key).map(|index| (index, key, value)))
        .collect();
    indices.sort_by_key(|(index, _, _)| *index);
    let mut ordered: Vec<(&String, &JsValue)> = indices
        .into_iter()
        .map(|(_, key, value)| (key, value))
        .collect();
    ordered.extend(
        entries
            .iter()
            .filter(|(key, _)| array_index(key).is_none())
            .map(|(key, value)| (key, value)),
    );
    ordered
}

/// `JSON.stringify`. `None` when the value itself is `undefined`.
pub fn js_json_stringify(value: &JsValue) -> Option<String> {
    let mut out = String::new();
    write_json(value, &mut out)?;
    Some(out)
}
