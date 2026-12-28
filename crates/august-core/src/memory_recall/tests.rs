use serde_json::Value;

use super::failures::select_failure_episodes;
use super::matching::{contains_word_or_token, has_autopsy_cue};
use super::memories::select_pre_turn_memories;
use super::memory_md::{parse_bullet, parse_entry_head};
use super::types::{
    FailureEpisodeRecallInput, FailureEpisodeRecallResult, PreTurnMemoryRecallInput,
    PreTurnMemoryRecallResult,
};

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
