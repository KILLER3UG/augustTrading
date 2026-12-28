use std::cmp::Ordering;

use super::audit::{coercion_audit_log, record_coercion_audit, reset_coercion_audit_for_tests};
use super::coerce::coerce_tool_arguments;
use super::hash::canonicalize_args_for_hash;
use super::js_value::{js_math_max, js_trim, utf16_cmp, JsValue};
use super::json_read::parse_js_json;
use super::json_write::{array_index, js_json_stringify, write_json_string};
use super::numbers::{is_comma_num, is_strict_num};
use super::rejection::{
    format_typed_repair_rejection, stamp_auto_repair_budget_on_rejection, TypedRepairRejectionInput,
};
use super::tolerant::{parse_tolerant_json_object, strip_json_markdown_fences};
use serde_json::Value;

const FIXTURE: &str = include_str!("../../tests/fixtures/tool_arg_coercion.json");

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).expect("tool_arg_coercion.json is valid JSON")
}

fn cases<'a>(fixture: &'a Value, prefix: &'a str) -> impl Iterator<Item = &'a Value> + 'a {
    fixture["cases"]
        .as_array()
        .expect("cases array")
        .iter()
        .filter(move |case| {
            case["name"]
                .as_str()
                .is_some_and(|name| name.starts_with(prefix))
        })
}

/// Decode the fixture's JS-only value tags (`$number`, `$undefined`).
fn decode(value: &Value) -> JsValue {
    match value {
        Value::Null => JsValue::Null,
        Value::Bool(flag) => JsValue::Bool(*flag),
        Value::Number(number) => JsValue::Number(number.as_f64().expect("fixture number")),
        Value::String(text) => JsValue::String(text.clone()),
        Value::Array(items) => JsValue::Array(items.iter().map(decode).collect()),
        Value::Object(map) => {
            if map.len() == 1 {
                if let Some(Value::String(tag)) = map.get("$number") {
                    return JsValue::Number(match tag.as_str() {
                        "NaN" => f64::NAN,
                        "Infinity" => f64::INFINITY,
                        "-Infinity" => f64::NEG_INFINITY,
                        "-0" => -0.0,
                        other => panic!("unknown $number tag {other}"),
                    });
                }
                if map.get("$undefined") == Some(&Value::Bool(true)) {
                    return JsValue::Undefined;
                }
            }
            JsValue::Object(
                map.iter()
                    .map(|(key, item)| (key.clone(), decode(item)))
                    .collect(),
            )
        }
    }
}

fn case_name(case: &Value) -> &str {
    case["name"].as_str().expect("case name")
}

fn expect_string(value: &JsValue) -> &str {
    value.as_str().expect("string value")
}

fn expect_number(value: &JsValue) -> f64 {
    value.as_f64().expect("number value")
}

fn expect_object(value: &JsValue) -> &Vec<(String, JsValue)> {
    match value {
        JsValue::Object(entries) => entries,
        _ => panic!("object value"),
    }
}

fn field<'a>(entries: &'a [(String, JsValue)], key: &str) -> Option<&'a JsValue> {
    entries
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, value)| value)
}

/// Equality for the tests: key order does not matter, NaN equals NaN, and -0 differs from 0.
fn js_eq(a: &JsValue, b: &JsValue) -> bool {
    match (a, b) {
        (JsValue::Undefined, JsValue::Undefined) | (JsValue::Null, JsValue::Null) => true,
        (JsValue::Bool(x), JsValue::Bool(y)) => x == y,
        (JsValue::Number(x), JsValue::Number(y)) => {
            (x.is_nan() && y.is_nan()) || x.to_bits() == y.to_bits()
        }
        (JsValue::String(x), JsValue::String(y)) => x == y,
        (JsValue::Array(x), JsValue::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(a, b)| js_eq(a, b))
        }
        (JsValue::Object(x), JsValue::Object(y)) => {
            x.len() == y.len()
                && x.iter().all(|(key, value)| {
                    y.iter()
                        .find(|(other, _)| other == key)
                        .is_some_and(|(_, other)| js_eq(value, other))
                })
        }
        _ => false,
    }
}

#[test]
fn strip_json_markdown_fences_matches_every_fixture_case() {
    let fixture = fixture();
    let mut seen = 0;
    for case in cases(&fixture, "strip-") {
        seen += 1;
        let input = decode(&case["input"]);
        let expected = decode(&case["expected"]);
        assert_eq!(
            strip_json_markdown_fences(expect_string(&input)),
            expect_string(&expected),
            "{}",
            case_name(case)
        );
    }
    assert_eq!(seen, 21, "every strip fixture case ran");
}

#[test]
fn parse_tolerant_json_object_matches_every_fixture_case() {
    let fixture = fixture();
    let mut seen = 0;
    for case in cases(&fixture, "parse-") {
        seen += 1;
        let input = decode(&case["input"]);
        let expected = decode(&case["expected"]);
        let actual =
            parse_tolerant_json_object(expect_string(&input)).unwrap_or(JsValue::Null);
        assert!(
            js_eq(&actual, &expected),
            "{}: {actual:?} != {expected:?}",
            case_name(case)
        );
    }
    assert_eq!(seen, 29, "every parse fixture case ran");
}

#[test]
fn canonicalize_args_for_hash_matches_every_fixture_case() {
    let fixture = fixture();
    let mut seen = 0;
    for case in cases(&fixture, "canonical-") {
        seen += 1;
        let input = decode(&case["input"]);
        let expected = decode(&case["expected"]);
        assert_eq!(
            canonicalize_args_for_hash(&input),
            expect_string(&expected),
            "{}",
            case_name(case)
        );
    }
    assert_eq!(seen, 27, "every canonical fixture case ran");
}

#[test]
fn coerce_tool_arguments_matches_every_fixture_case() {
    let fixture = fixture();
    let mut seen = 0;
    for case in cases(&fixture, "coerce-") {
        seen += 1;
        let input = decode(&case["input"]);
        let expected = decode(&case["expected"]);
        let input_entries = expect_object(&input);
        let tool = expect_string(field(input_entries, "tool").expect("tool"));
        let args = field(input_entries, "args").expect("args");
        let actual = coerce_tool_arguments(tool, Some(args));
        let expected_entries = expect_object(&expected);
        let expected_args = field(expected_entries, "args").expect("expected args");
        assert!(
            js_eq(&actual.args, expected_args),
            "{}: args {:?} != {expected_args:?}",
            case_name(case),
            actual.args
        );
        let expected_coercions: Vec<String> =
            match field(expected_entries, "coercions").expect("coercions") {
                JsValue::Array(items) => items
                    .iter()
                    .map(|item| expect_string(item).to_string())
                    .collect(),
                _ => panic!("coercions array"),
            };
        assert_eq!(actual.coercions, expected_coercions, "{}", case_name(case));
    }
    assert_eq!(seen, 36, "every coerce fixture case ran");
}

#[test]
fn format_typed_repair_rejection_matches_every_fixture_case() {
    let fixture = fixture();
    let mut seen = 0;
    for case in cases(&fixture, "format-") {
        seen += 1;
        let input = decode(&case["input"]);
        let entries = expect_object(&input);
        let typed = TypedRepairRejectionInput {
            tool: expect_string(field(entries, "tool").expect("tool")).to_string(),
            error_code: expect_string(field(entries, "errorCode").expect("errorCode"))
                .to_string(),
            field: field(entries, "field")
                .and_then(|value| value.as_str())
                .map(str::to_string),
            expected_constraint: expect_string(
                field(entries, "expectedConstraint").expect("expectedConstraint"),
            )
            .to_string(),
            repair_hint: expect_string(field(entries, "repairHint").expect("repairHint"))
                .to_string(),
            auto_repair_remaining: expect_number(
                field(entries, "autoRepairRemaining").expect("autoRepairRemaining"),
            ),
            message: field(entries, "message")
                .and_then(|value| value.as_str())
                .map(str::to_string),
        };
        let expected = decode(&case["expected"]);
        assert_eq!(
            format_typed_repair_rejection(&typed),
            expect_string(&expected),
            "{}",
            case_name(case)
        );
    }
    assert_eq!(seen, 13, "every format fixture case ran");
}

#[test]
fn stamp_auto_repair_budget_matches_every_fixture_case() {
    let fixture = fixture();
    let mut seen = 0;
    for case in cases(&fixture, "stamp-") {
        seen += 1;
        let input = decode(&case["input"]);
        let entries = expect_object(&input);
        let content = expect_string(field(entries, "content").expect("content"));
        let remaining =
            expect_number(field(entries, "autoRepairRemaining").expect("remaining"));
        let actual = stamp_auto_repair_budget_on_rejection(content, remaining);
        let expected = decode(&case["expected"]);
        let expected_entries = expect_object(&expected);
        assert_eq!(
            actual.content,
            expect_string(field(expected_entries, "content").expect("expected content")),
            "{}",
            case_name(case)
        );
        let expected_typed = matches!(
            field(expected_entries, "isTypedRepair"),
            Some(JsValue::Bool(true))
        );
        assert_eq!(actual.is_typed_repair, expected_typed, "{}", case_name(case));
    }
    assert_eq!(seen, 17, "every stamp fixture case ran");
}

#[test]
fn coercion_audit_log_matches_every_fixture_case() {
    let fixture = fixture();
    let mut seen = 0;
    for case in cases(&fixture, "audit-") {
        seen += 1;
        let input = decode(&case["input"]);
        let entries = expect_object(&input);
        let records = match field(entries, "records").expect("records") {
            JsValue::Array(items) => items,
            _ => panic!("records array"),
        };
        let reset_after = field(entries, "resetAfter")
            .and_then(|value| value.as_f64())
            .map(|value| value as usize);
        reset_coercion_audit_for_tests();
        for (index, record) in records.iter().enumerate() {
            if Some(index) == reset_after {
                reset_coercion_audit_for_tests();
            }
            let record = match record {
                JsValue::Array(items) => items,
                _ => panic!("record tuple"),
            };
            let tool = expect_string(&record[0]).to_string();
            let coercions: Vec<String> = match &record[1] {
                JsValue::Array(items) => items
                    .iter()
                    .map(|item| expect_string(item).to_string())
                    .collect(),
                _ => panic!("record coercions"),
            };
            record_coercion_audit(&tool, &coercions, expect_number(&record[2]));
        }
        if reset_after == Some(records.len()) {
            reset_coercion_audit_for_tests();
        }
        let actual = coercion_audit_log();
        reset_coercion_audit_for_tests();
        let expected = decode(&case["expected"]);
        let expected = match expected {
            JsValue::Array(items) => items,
            _ => panic!("expected log array"),
        };
        assert_eq!(actual.len(), expected.len(), "{}", case_name(case));
        for (actual, expected) in actual.iter().zip(expected.iter()) {
            let expected = expect_object(expected);
            assert_eq!(
                actual.tool,
                expect_string(field(expected, "tool").expect("tool")),
                "{}",
                case_name(case)
            );
            let expected_coercions: Vec<String> =
                match field(expected, "coercions").expect("coercions") {
                    JsValue::Array(items) => items
                        .iter()
                        .map(|item| expect_string(item).to_string())
                        .collect(),
                    _ => panic!("coercions array"),
                };
            assert_eq!(actual.coercions, expected_coercions, "{}", case_name(case));
            assert_eq!(
                actual.at.to_bits(),
                expect_number(field(expected, "at").expect("at")).to_bits(),
                "{}",
                case_name(case)
            );
        }
    }
    assert_eq!(seen, 5, "every audit fixture case ran");
}

#[test]
fn every_fixture_case_has_a_replay() {
    let fixture = fixture();
    let prefixes = [
        "strip-",
        "parse-",
        "canonical-",
        "coerce-",
        "format-",
        "stamp-",
        "audit-",
    ];
    for case in fixture["cases"].as_array().expect("cases") {
        let name = case_name(case);
        assert!(
            prefixes.iter().any(|prefix| name.starts_with(prefix)),
            "{name} has no replay"
        );
    }
}

#[test]
fn js_whitespace_is_the_ecmascript_set() {
    // U+0085 NEL is Rust whitespace but not JS whitespace.
    assert_eq!(js_trim("\u{0085}x\u{0085}"), "\u{0085}x\u{0085}");
    // U+FEFF is JS whitespace but not Rust whitespace.
    assert_eq!(js_trim("\u{FEFF}x\u{FEFF}"), "x");
    assert_eq!(js_trim("\u{00A0}x\u{2028}"), "x");
}

#[test]
fn utf16_order_differs_from_rust_byte_order() {
    assert_eq!(utf16_cmp("\u{1F600}", "\u{E000}"), Ordering::Less);
    assert_eq!("\u{1F600}".cmp("\u{E000}"), Ordering::Greater);
}

#[test]
fn array_index_boundaries_follow_js() {
    assert_eq!(array_index("0"), Some(0));
    assert_eq!(array_index("10"), Some(10));
    assert_eq!(array_index("4294967294"), Some(4_294_967_294));
    assert_eq!(array_index("4294967295"), None);
    assert_eq!(array_index("01"), None);
    assert_eq!(array_index("-1"), None);
    assert_eq!(array_index("1.5"), None);
    assert_eq!(array_index(""), None);
}

#[test]
fn json_parser_rejects_js_isms_and_keeps_js_numbers() {
    assert!(parse_js_json("{\"a\":1,}").is_none());
    assert!(parse_js_json("{'a':1}").is_none());
    assert!(parse_js_json("{a:1}").is_none());
    assert!(parse_js_json("{\"a\":NaN}").is_none());
    assert!(parse_js_json("{\"a\":01}").is_none());
    assert!(parse_js_json("{\"a\":+1}").is_none());
    assert!(parse_js_json("{\"a\":1} trailing").is_none());
    assert_eq!(parse_js_json("1e400"), Some(JsValue::Number(f64::INFINITY)));
    assert_eq!(
        parse_js_json("-1e400"),
        Some(JsValue::Number(f64::NEG_INFINITY))
    );
    assert!(
        matches!(parse_js_json("-0"), Some(JsValue::Number(n)) if n == 0.0 && n.is_sign_negative())
    );
    // Duplicate keys: the last value wins.
    assert!(js_eq(
        &parse_js_json("{\"a\":1,\"a\":2}").unwrap(),
        &JsValue::Object(vec![("a".to_string(), JsValue::Number(2.0))])
    ));
    // Deeper than serde_json's default 128-level limit.
    let deep = format!("{}1{}", "[".repeat(300), "]".repeat(300));
    assert!(parse_js_json(&deep).is_some());
}

#[test]
fn json_stringify_spells_numbers_like_js() {
    let value = JsValue::Object(vec![
        ("a".to_string(), JsValue::Number(1e21)),
        ("b".to_string(), JsValue::Number(1e-7)),
        ("c".to_string(), JsValue::Number(1e20)),
        ("d".to_string(), JsValue::Number(-0.0)),
        ("e".to_string(), JsValue::Number(f64::NAN)),
        ("f".to_string(), JsValue::Number(f64::INFINITY)),
        ("g".to_string(), JsValue::Undefined),
        (
            "h".to_string(),
            JsValue::Array(vec![JsValue::Undefined, JsValue::Number(1.0)]),
        ),
    ]);
    assert_eq!(
        js_json_stringify(&value).unwrap(),
        "{\"a\":1e+21,\"b\":1e-7,\"c\":100000000000000000000,\"d\":0,\"e\":null,\"f\":null,\"h\":[null,1]}"
    );
}

#[test]
fn json_string_escaping_matches_js() {
    let mut out = String::new();
    write_json_string("a\"b\\c\n\t\u{1}\u{1f} é", &mut out);
    assert_eq!(out, "\"a\\\"b\\\\c\\n\\t\\u0001\\u001f é\"");
}

#[test]
fn numeric_string_regexes_match_js() {
    for ok in ["5", "5.0", "1e3", "+.5", "5.", "-0", "1E-3"] {
        assert!(is_strict_num(ok), "{ok}");
    }
    for bad in ["", "abc", "NaN", "Infinity", "0x10", "1e", ".", "1,000"] {
        assert!(!is_strict_num(bad), "{bad}");
    }
    for ok in ["1,234", "+1,000", "1,234.5", "12,345"] {
        assert!(is_comma_num(ok), "{ok}");
    }
    for bad in ["1,23", "1,234e3", "1234", ",123", "1,234,56"] {
        assert!(!is_comma_num(bad), "{bad}");
    }
}

#[test]
fn fence_language_alternation_keeps_its_order() {
    assert_eq!(strip_json_markdown_fences("```jsonc\nX\n```"), "c\nX");
    assert_eq!(strip_json_markdown_fences("```javascript\nX\n```"), "X");
    assert_eq!(strip_json_markdown_fences("```js\nX\n```"), "X");
    assert_eq!(strip_json_markdown_fences("```\n```\n```"), "```");
}

#[test]
fn math_max_propagates_nan() {
    assert!(js_math_max(0.0, f64::NAN).is_nan());
    assert!(js_math_max(f64::NAN, 0.0).is_nan());
    assert_eq!(js_math_max(0.0, -0.0), 0.0);
    assert_eq!(js_math_max(0.0, -2.0), 0.0);
    assert_eq!(js_math_max(0.0, f64::INFINITY), f64::INFINITY);
}
