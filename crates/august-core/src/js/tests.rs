use std::cmp::Ordering;

use super::*;

#[test]
fn js_round_sends_halves_up() {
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
fn min_and_max_pass_nan_on_and_max_prefers_positive_zero() {
    for (a, b) in [(f64::NAN, 1.0), (1.0, f64::NAN)] {
        assert!(js_max(a, b).is_nan());
        assert!(js_min(a, b).is_nan());
    }
    assert!(js_max(0.0, -0.0).is_sign_positive());
    assert!(js_max(-0.0, 0.0).is_sign_positive());
    assert_eq!(js_max(-5.0, 3.0), 3.0);
    assert_eq!(js_min(-5.0, 3.0), -5.0);
    assert_eq!(js_max(0.0, f64::INFINITY), f64::INFINITY);
}

#[test]
fn numbers_are_written_as_javascript_writes_them() {
    assert_eq!(js_number_to_string(-0.0), "0");
    assert_eq!(js_number_to_string(0.000001), "0.000001");
    assert_eq!(js_number_to_string(0.00000012), "1.2e-7");
    assert_eq!(js_number_to_string(1.5e21), "1.5e+21");
    assert_eq!(js_number_to_string(f64::NEG_INFINITY), "-Infinity");
}

#[test]
fn js_whitespace_is_the_ecmascript_set() {
    // U+0085 NEL is Rust whitespace but not JS whitespace.
    assert_eq!(js_trim("\u{0085}x\u{0085}"), "\u{0085}x\u{0085}");
    // U+FEFF is JS whitespace but not Rust whitespace.
    assert_eq!(js_trim("\u{FEFF}x\u{FEFF}"), "x");
    assert_eq!(collapse_js_whitespace("a \t\n b"), "a b");
    assert_eq!(collapse_js_whitespace("a  "), "a ");
}

#[test]
fn utf16_helpers_match_javascript() {
    assert_eq!(utf16_len("abc"), 3);
    assert_eq!(utf16_len("😀"), 2);
    assert_eq!(utf16_slice_lossy("a😀b", 2), "a\u{FFFD}");
    assert_eq!(utf16_slice_lossy("a😀b", 3), "a😀");
    // JS code-unit order puts a surrogate pair before U+E000; Rust's
    // byte order (code points) puts it after.
    assert_eq!(utf16_cmp("\u{1F600}", "\u{E000}"), Ordering::Less);
    assert_eq!("\u{1F600}".cmp("\u{E000}"), Ordering::Greater);
}

#[test]
fn to_fixed_matches_v8() {
    assert_eq!(js_to_fixed(1.125, 2), "1.13");
    assert_eq!(js_to_fixed(-1.125, 2), "-1.13");
    assert_eq!(js_to_fixed(0.125, 2), "0.13");
    assert_eq!(js_to_fixed(-0.125, 2), "-0.13");
    // Binary values just below the decimal tie round down.
    assert_eq!(js_to_fixed(2.675, 2), "2.67");
    assert_eq!(js_to_fixed(1.005, 2), "1.00");
    assert_eq!(js_to_fixed(-0.001, 2), "-0.00");
    assert_eq!(js_to_fixed(-0.0, 2), "0.00");
    assert_eq!(js_to_fixed(1e21, 2), "1e+21");
    assert_eq!(js_to_fixed(f64::NAN, 2), "NaN");
}

#[test]
fn iso_dates_match_javascript() {
    assert_eq!(iso_from_epoch_ms(0.0), "1970-01-01T00:00:00.000Z");
    assert_eq!(iso_from_epoch_ms(-1.0), "1969-12-31T23:59:59.999Z");
    assert_eq!(
        iso_from_epoch_ms(2_000_000_000_000.0),
        "2033-05-18T03:33:20.000Z"
    );
    // Fractions are cut toward zero.
    assert_eq!(iso_from_epoch_ms(1.5), "1970-01-01T00:00:00.001Z");
    // JavaScript throws beyond this time.
    assert_eq!(iso_from_epoch_ms(8.64e15 + 1.0), "");
    assert_eq!(iso_from_epoch_ms(f64::NAN), "");
    assert_eq!(iso_day(1_700_000_000_000.0), "2023-11-14");
}
