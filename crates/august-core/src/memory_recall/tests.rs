use std::cmp::Ordering;

use super::failures::select_failure_episodes;
use super::js_text::{
    collapse_js_whitespace, iso_from_epoch_ms, js_to_fixed, js_trim, utf16_cmp, utf16_len,
    utf16_slice_lossy,
};
use super::matching::{contains_word_or_token, has_autopsy_cue};
use super::memories::select_pre_turn_memories;
use super::memory_md::{parse_bullet, parse_entry_head};
use super::types::{
    FailureEpisodeRecallInput, FailureEpisodeRecallResult, PreTurnMemoryRecallInput,
    PreTurnMemoryRecallResult,
};
use serde_json::Value;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../tests/fixtures/memory_recall.json"))
        .expect("memory_recall.json parses")
}

fn cases<'a>(fx: &'a Value, prefix: &'a str) -> impl Iterator<Item = &'a Value> + 'a {
    fx["cases"]
        .as_array()
        .expect("cases array")
        .iter()
        .filter(move |c| {
            c["name"]
                .as_str()
                .is_some_and(|name| name.starts_with(prefix))
        })
}

#[test]
fn pre_turn_memory_recall_matches_every_fixture_case() {
    let fx = fixture();
    let mut seen = 0;
    for c in cases(&fx, "preturn-") {
        seen += 1;
        let input: PreTurnMemoryRecallInput =
            serde_json::from_value(c["input"].clone()).expect("preturn input");
        let expected: PreTurnMemoryRecallResult =
            serde_json::from_value(c["expected"].clone()).expect("preturn expected");
        assert_eq!(select_pre_turn_memories(&input), expected, "{}", c["name"]);
    }
    assert_eq!(seen, 29, "every pre-turn fixture case ran");
}

#[test]
fn failure_episode_recall_matches_every_fixture_case() {
    let fx = fixture();
    let mut seen = 0;
    for c in cases(&fx, "failure-") {
        seen += 1;
        let input: FailureEpisodeRecallInput =
            serde_json::from_value(c["input"].clone()).expect("failure input");
        let expected: FailureEpisodeRecallResult =
            serde_json::from_value(c["expected"].clone()).expect("failure expected");
        assert_eq!(select_failure_episodes(&input), expected, "{}", c["name"]);
    }
    assert_eq!(seen, 25, "every failure fixture case ran");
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
    // TimeClip truncates toward zero.
    assert_eq!(iso_from_epoch_ms(1.5), "1970-01-01T00:00:00.001Z");
    // Beyond TimeClip the TS throws; the port refuses quietly.
    assert_eq!(iso_from_epoch_ms(8.64e15 + 1.0), "");
}

#[test]
fn token_and_cue_matching_uses_js_boundaries() {
    assert!(contains_word_or_token("btc-usdt", "btc"));
    assert!(!contains_word_or_token("btcxusdt", "btc"));
    assert!(!contains_word_or_token("xbtc", "btc"));
    assert!(!contains_word_or_token("anything", ""));
    assert!(has_autopsy_cue("never chase"));
    assert!(has_autopsy_cue("stop-out review"));
    assert!(!has_autopsy_cue("rules"));
}

#[test]
fn entry_heads_and_bullets_follow_the_js_regexes() {
    assert_eq!(
        parse_entry_head("## [2026-10-01]"),
        Some("2026-10-01".to_string())
    );
    assert_eq!(
        parse_entry_head("  ##\t[2026-10-01]  "),
        Some("2026-10-01".to_string())
    );
    assert_eq!(parse_entry_head("##[2026-10-01]"), None);
    assert_eq!(parse_entry_head("## [2026-1-1]"), None);
    assert_eq!(parse_entry_head("### [2026-10-01]"), None);
    assert_eq!(parse_bullet("- hello"), Some("hello"));
    assert_eq!(parse_bullet("*  hello "), Some("hello "));
    assert_eq!(parse_bullet("-hello"), None);
    assert_eq!(parse_bullet("- "), None);
    assert_eq!(parse_bullet("- x\r"), None);
}
