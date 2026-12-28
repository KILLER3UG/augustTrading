//! Text, numbers and dates the way JavaScript handles them.

use std::cmp::Ordering;

use crate::math::js_number_to_string;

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

pub(super) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

pub(super) fn js_trim_end(s: &str) -> &str {
    s.trim_end_matches(is_js_whitespace)
}

pub(super) fn is_js_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `s.replace(/\s+/g, ' ')`.
pub(super) fn collapse_js_whitespace(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut pending_space = false;
    for c in s.chars() {
        if is_js_whitespace(c) {
            pending_space = true;
        } else {
            if pending_space {
                out.push(' ');
                pending_space = false;
            }
            out.push(c);
        }
    }
    if pending_space {
        out.push(' ');
    }
    out
}

/// `s.length`: UTF-16 code units, so a supplementary character counts 2.
pub(super) fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, end)` in UTF-16 units. A cut inside a character gives U+FFFD, because a Rust
/// `String` cannot hold half of one.
pub(super) fn utf16_slice_lossy(s: &str, end: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(end).collect();
    String::from_utf16_lossy(&units)
}

/// JavaScript's `<` on strings: by UTF-16 unit, which differs from Rust's order above U+FFFF.
pub(super) fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `toFixed` as V8 does it: the exact binary value, halves away from zero. `format!` rounds halves
/// to even, so this works on all digits of the number.
pub(super) fn js_to_fixed(value: f64, digits: usize) -> String {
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

/// Days since 1970-01-01 to a date (Howard Hinnant's `civil_from_days`). Year 0 exists.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m as u32, d as u32)
}

/// `new Date(ms).toISOString()`. Fractions are cut toward zero. Beyond 8.64e15 ms JavaScript
/// throws, and this returns `""`.
pub(super) fn iso_from_epoch_ms(ms: f64) -> String {
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return String::new();
    }
    let ms = ms.trunc() as i64;
    let days = ms.div_euclid(86_400_000);
    let mut rest = ms.rem_euclid(86_400_000);
    let hour = rest / 3_600_000;
    rest %= 3_600_000;
    let minute = rest / 60_000;
    rest %= 60_000;
    let second = rest / 1_000;
    let milli = rest % 1_000;
    let (year, month, day) = civil_from_days(days);
    let year_text = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", -year)
    } else {
        format!("+{year:06}")
    };
    format!("{year_text}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{milli:03}Z")
}

/// `Math.min` / `Math.max` PROPAGATE NaN; Rust's `f64::min`/`max` return the
/// other operand instead.
pub(super) fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

pub(super) fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

/// `slice`'s conversion of the budget: NaN and negatives are 0, fractions are cut.
pub(super) fn to_slice_index(value: f64) -> usize {
    if value.is_nan() {
        return 0;
    }
    let v = value.trunc();
    if v <= 0.0 {
        0
    } else if v >= usize::MAX as f64 {
        usize::MAX
    } else {
        v as usize
    }
}
