//! JavaScript's own rules for numbers, texts and dates. Many files here have a TypeScript twin, and
//! both must give the same result.

use serde_json::Value;

#[cfg(test)]
mod tests;

// ── numbers ─────────────────────────────────────────────────────────────────

/// `Math.round`: halves go up, while Rust's `f64::round` sends them away from zero.
///
/// It compares the fraction instead of adding 0.5, because that sum rounds too:
/// `0.49999999999999994 + 0.5` is exactly 1.
pub fn js_round(x: f64) -> f64 {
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

/// `Math.max`: NaN if either side is NaN, and `0` is above `-0`.
pub fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a == b && a.is_sign_negative() {
        b
    } else if a >= b {
        a
    } else {
        b
    }
}

/// `String(number)`: plain digits in `[1e-6, 1e21)`, JavaScript's exponent form outside it.
pub fn js_number_to_string(value: f64) -> String {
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

/// `toFixed` as V8 does it: the exact binary value, halves away from zero. `format!` rounds halves
/// to even, so this works on all digits of the number.
pub fn js_to_fixed(value: f64, digits: usize) -> String {
    if !value.is_finite() || value.abs() >= 1e21 {
        return js_number_to_string(value);
    }
    let negative = value < 0.0;
    let exact = format!("{:.*}", 1100, value.abs());
    let (int_part, frac_part) = exact.split_once('.').unwrap_or((exact.as_str(), ""));
    let mut kept: Vec<u8> = int_part
        .bytes()
        .chain(frac_part.bytes().take(digits))
        .collect();
    let mut tail = frac_part.bytes().skip(digits);
    let round_up = match tail.next() {
        Some(b'5') => true,
        Some(d) => d > b'5',
        None => false,
    };
    if round_up {
        let mut i = kept.len();
        loop {
            if i == 0 {
                kept.insert(0, b'1');
                break;
            }
            i -= 1;
            if kept[i] == b'9' {
                kept[i] = b'0';
            } else {
                kept[i] += 1;
                break;
            }
        }
    }
    let split = kept.len() - digits;
    let int_str = String::from_utf8(kept[..split].to_vec()).expect("ascii digits");
    let frac_str = String::from_utf8(kept[split..].to_vec()).expect("ascii digits");
    let sign = if negative { "-" } else { "" };
    if digits == 0 {
        format!("{sign}{int_str}")
    } else {
        format!("{sign}{int_str}.{frac_str}")
    }
}

// ── texts ───────────────────────────────────────────────────────────────────

/// `s.slice(0, end)` in UTF-16 units. A cut inside a character gives U+FFFD, because a Rust
/// `String` cannot hold half of one.
pub fn utf16_slice_lossy(s: &str, end: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(end).collect();
    String::from_utf16_lossy(&units)
}

// ── dates ───────────────────────────────────────────────────────────────────

/// The year, month and day that many days after 1970-01-01, by Howard Hinnant's method.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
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

/// `new Date(ms).toISOString()`. Fractions are cut toward zero. For a time beyond 8.64e15 ms
/// JavaScript throws, and this returns an empty text.
pub fn iso_from_epoch_ms(ms: f64) -> String {
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return String::new();
    }
    let ms = ms.trunc() as i64;
    let (year, month, day) = civil_from_days(ms.div_euclid(86_400_000));
    let rest = ms.rem_euclid(86_400_000);
    let (hour, minute) = (rest / 3_600_000, rest / 60_000 % 60);
    let (second, milli) = (rest / 1_000 % 60, rest % 1_000);
    // A year outside 0-9999 is written with a sign and six digits.
    let year = if (0..=9999).contains(&year) { format!("{year:04}") } else { format!("{year:+07}") };
    format!("{year}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{milli:03}Z")
}

// ── JSON values ─────────────────────────────────────────────────────────────

/// JavaScript truthiness for a JSON value.
pub fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// JavaScript `String(value)` for a JSON value.
pub fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    js_string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}
