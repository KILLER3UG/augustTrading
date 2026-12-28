//! Which texts count as a number.

use crate::js::js_trim;

use super::js_value::JsValue;
use super::json_read::parse_js_numeric_literal;

/// `^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$` (case-insensitive).
pub(super) fn is_strict_num(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = 0;
    if index < bytes.len() && (bytes[index] == b'+' || bytes[index] == b'-') {
        index += 1;
    }
    if index < bytes.len() && bytes[index].is_ascii_digit() {
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index < bytes.len() && bytes[index] == b'.' {
            index += 1;
            while index < bytes.len() && bytes[index].is_ascii_digit() {
                index += 1;
            }
        }
    } else if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        if !(index < bytes.len() && bytes[index].is_ascii_digit()) {
            return false;
        }
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
    } else {
        return false;
    }
    if index < bytes.len() && (bytes[index] == b'e' || bytes[index] == b'E') {
        index += 1;
        if index < bytes.len() && (bytes[index] == b'+' || bytes[index] == b'-') {
            index += 1;
        }
        if !(index < bytes.len() && bytes[index].is_ascii_digit()) {
            return false;
        }
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
    }
    index == bytes.len()
}

/// `^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$`.
pub(super) fn is_comma_num(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = 0;
    if index < bytes.len() && (bytes[index] == b'+' || bytes[index] == b'-') {
        index += 1;
    }
    let mut digits = 0;
    while index < bytes.len() && bytes[index].is_ascii_digit() {
        index += 1;
        digits += 1;
    }
    if !(1..=3).contains(&digits) {
        return false;
    }
    let mut groups = 0;
    while index < bytes.len() && bytes[index] == b',' {
        if index + 4 > bytes.len()
            || !bytes[index + 1..index + 4].iter().all(u8::is_ascii_digit)
        {
            return false;
        }
        index += 4;
        groups += 1;
    }
    if groups == 0 {
        return false;
    }
    if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == start {
            return false;
        }
    }
    index == bytes.len()
}

/// `Number(text)` for text that a number regex accepted.
fn js_string_to_number(text: &str) -> f64 {
    let trimmed = text.trim();
    let (sign, rest) = match trimmed.as_bytes().first() {
        Some(b'-') => ("-", &trimmed[1..]),
        Some(b'+') => ("", &trimmed[1..]),
        _ => ("", trimmed),
    };
    let (mantissa, exponent) = match rest.find(|c| c == 'e' || c == 'E') {
        Some(index) => (&rest[..index], &rest[index + 1..]),
        None => (rest, ""),
    };
    let (int_part, frac_part) = match mantissa.find('.') {
        Some(index) => (&mantissa[..index], &mantissa[index + 1..]),
        None => (mantissa, ""),
    };
    let int_part = if int_part.is_empty() { "0" } else { int_part };
    let frac_part = if frac_part.is_empty() { "0" } else { frac_part };
    let exponent = exponent.strip_prefix('+').unwrap_or(exponent);
    let normalized = if exponent.is_empty() {
        format!("{sign}{int_part}.{frac_part}")
    } else {
        format!("{sign}{int_part}.{frac_part}e{exponent}")
    };
    parse_js_numeric_literal(&normalized)
}

/// The number in a text, without spaces and thousands separators. `None` for "", "abc", "NaN",
/// "Infinity" and "1e400".
pub(super) fn parse_finite_numeric_string(value: &JsValue) -> Option<f64> {
    let JsValue::String(text) = value else {
        return None;
    };
    let trimmed = js_trim(text);
    if trimmed.is_empty() {
        return None;
    }
    let (cleaned, comma) = if is_strict_num(trimmed) {
        (trimmed.to_string(), false)
    } else if is_comma_num(trimmed) {
        (trimmed.to_string(), true)
    } else {
        return None;
    };
    let cleaned = if comma { cleaned.replace(',', "") } else { cleaned };
    let number = js_string_to_number(&cleaned);
    if number.is_finite() {
        Some(number)
    } else {
        None
    }
}
