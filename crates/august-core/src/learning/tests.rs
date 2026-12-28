use std::collections::BTreeMap;

use super::{CaseKind, CaseQuery, CaseRegime, CaseSituation, Direction, Session, TradeCase};
use super::desk_rules::{
    desk_rule_line, desk_rules_key, grade_desk_rule, propose_desk_rule, DeskRule, DeskRuleAction,
    DeskRuleStatus, RuleProposalInput, LIVE_CAP, RULE_INCONCLUSIVE_MS, RULE_UNTESTED_MS,
};
use super::intervals::{mean_r_bounds, t_crit95, wilson};
use super::recall::{
    iso_date, recall_block, recall_hold_head, recall_hold_passes, shrunk_record_rate,
    RECALL_HOLD_MIN_CASES,
};
use super::regime::{coin_of, normalise_regime};
use super::similar::{case_similarity, similar_cases, BaseRate, RecallSummary, DEFAULT_RECALL_LIMIT};
use super::situations::{case_in_situation, case_situation_key, situation_table};
use serde_json::Value;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../tests/fixtures/learning.json"))
        .expect("learning.json parses")
}

fn query(v: &Value) -> CaseQuery {
    serde_json::from_value(v.clone()).expect("query")
}

fn case(v: &Value) -> TradeCase {
    serde_json::from_value(v.clone()).expect("case")
}

fn close(a: f64, b: f64) -> bool {
    a == b || (a - b).abs() <= 1e-12 * a.abs().max(b.abs()).max(1.0)
}

fn kind_of(name: &str) -> CaseKind {
    match name {
        "signal" => CaseKind::Signal,
        "decline" => CaseKind::Decline,
        "candidate" => CaseKind::Candidate,
        other => panic!("unknown kind {other}"),
    }
}

fn mk_case(
    id: &str,
    coin: &str,
    dir: Direction,
    situation: CaseSituation,
    r: Option<f64>,
    move_pct: Option<f64>,
    worked: Option<bool>,
) -> TradeCase {
    TradeCase {
        id: id.to_string(),
        kind: CaseKind::Signal,
        coin: coin.to_string(),
        dir,
        at: 1_700_000_000_000,
        situation,
        r,
        move_pct,
        worked,
        note: String::new(),
    }
}

#[test]
fn learning_fixture_parity() {
    for c in fixture()["cases"].as_array().expect("cases") {
        let name = c["name"].as_str().expect("name");
        let input = &c["input"];
        let expected = &c["expected"];
        match name {
            "coin-fold" => {
                for (raw, want) in input
                    .as_array()
                    .unwrap()
                    .iter()
                    .zip(expected.as_array().unwrap())
                {
                    assert_eq!(
                        coin_of(raw.as_str().unwrap()),
                        want.as_str().unwrap(),
                        "{name}"
                    );
                }
            }
            "regime-fold" => {
                for (raw, want) in input
                    .as_array()
                    .unwrap()
                    .iter()
                    .zip(expected.as_array().unwrap())
                {
                    let got = raw.as_str().and_then(normalise_regime);
                    match want {
                        Value::Null => assert_eq!(got, None, "{name}"),
                        v => assert_eq!(
                            got.map(|g| g.as_str()),
                            v.as_str(),
                            "{name} for {raw}"
                        ),
                    }
                }
            }
            "similarity-direction-filter" | "similarity-weighted" => {
                let q = query(&input["q"]);
                let c = case(&input["c"]);
                assert_eq!(
                    case_similarity(&c, &q),
                    expected.as_i64().unwrap() as i32,
                    "{name}"
                );
            }
            "recall-summary" => {
                let cases: Vec<TradeCase> =
                    serde_json::from_value(input["cases"].clone()).expect("cases");
                let q = query(&input["q"]);
                let s = similar_cases(&cases, &q, DEFAULT_RECALL_LIMIT);
                assert_eq!(s.n, expected["n"].as_u64().unwrap() as usize, "{name}");
                assert_eq!(
                    s.worked,
                    expected["worked"].as_u64().unwrap() as usize,
                    "{name}"
                );
                assert!(close(s.avg_r.unwrap(), expected["avgR"].as_f64().unwrap()));
                assert!(close(
                    s.avg_move_pct.unwrap(),
                    expected["avgMovePct"].as_f64().unwrap()
                ));
                for (k, want) in expected["byKind"].as_object().unwrap() {
                    assert_eq!(
                        s.by_kind[&kind_of(k)],
                        want.as_u64().unwrap() as usize,
                        "{name} byKind {k}"
                    );
                }
                let want_top = expected["top"].as_array().unwrap();
                assert_eq!(s.top.len(), want_top.len(), "{name} top length");
                for (got, want) in s.top.iter().zip(want_top) {
                    assert_eq!(got.case.id, want["id"].as_str().unwrap());
                    assert_eq!(
                        got.similarity as i64,
                        want["similarity"].as_i64().unwrap()
                    );
                }
                assert_eq!(
                    s.base.worked,
                    expected["base"]["worked"].as_u64().unwrap() as usize
                );
                assert_eq!(s.base.n, expected["base"]["n"].as_u64().unwrap() as usize);
            }
            "wilson-bars" => {
                for (pair, want) in input
                    .as_array()
                    .unwrap()
                    .iter()
                    .zip(expected.as_array().unwrap())
                {
                    let k = pair[0].as_u64().unwrap() as usize;
                    let n = pair[1].as_u64().unwrap() as usize;
                    let got = wilson(k, n);
                    assert!(
                        close(got.lower, want["lower"].as_f64().unwrap()),
                        "{name} lower for {k}/{n}: {}",
                        got.lower
                    );
                    assert!(
                        close(got.upper, want["upper"].as_f64().unwrap()),
                        "{name} upper for {k}/{n}: {}",
                        got.upper
                    );
                }
            }
            "t-crit" => {
                for (df, want) in input
                    .as_array()
                    .unwrap()
                    .iter()
                    .zip(expected.as_array().unwrap())
                {
                    assert!(close(
                        t_crit95(df.as_u64().unwrap() as usize),
                        want.as_f64().unwrap()
                    ));
                }
            }
            "mean-r-bounds" => {
                let rs: Vec<f64> = input
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_f64().unwrap())
                    .collect();
                let got = mean_r_bounds(&rs);
                assert!(close(got.mean, expected["mean"].as_f64().unwrap()));
                assert!(close(got.lower, expected["lower"].as_f64().unwrap()));
                assert!(close(got.upper, expected["upper"].as_f64().unwrap()));
            }
            "situation-table-drops-anecdotes" => {
                let total = input["cases"].as_u64().unwrap() as usize;
                let mut cases = Vec::new();
                for i in 0..5.min(total) {
                    cases.push(mk_case(
                        &format!("in{i}"),
                        "SOL",
                        Direction::Long,
                        CaseSituation {
                            regime: Some(CaseRegime::Range),
                            session: Some(Session::Asia),
                            ..Default::default()
                        },
                        Some(1.0),
                        Some(2.0),
                        Some(true),
                    ));
                }
                for i in 0..total.saturating_sub(5) {
                    cases.push(mk_case(
                        &format!("out{i}"),
                        "BTC",
                        Direction::Short,
                        CaseSituation {
                            regime: Some(CaseRegime::Up),
                            session: Some(Session::London),
                            ..Default::default()
                        },
                        Some(-1.0),
                        Some(-1.0),
                        Some(false),
                    ));
                }
                let rows = situation_table(&cases, 4);
                let want = expected.as_array().unwrap();
                assert_eq!(rows.len(), want.len(), "{name}");
                for (got, want) in rows.iter().zip(want) {
                    assert_eq!(got.key, want["key"].as_str().unwrap());
                    assert_eq!(got.n, want["n"].as_u64().unwrap() as usize);
                    assert_eq!(got.worked, want["worked"].as_u64().unwrap() as usize);
                    assert!(close(got.avg_r.unwrap(), want["avgR"].as_f64().unwrap()));
                    assert!(close(
                        got.avg_move_pct.unwrap(),
                        want["avgMovePct"].as_f64().unwrap()
                    ));
                }
            }
            other => panic!("unhandled fixture case {other}"),
        }
    }
}

// ── unit tests ──────────────────────────────────────────────────────────

fn q_long() -> CaseQuery {
    CaseQuery {
        coin: Some("SOLUSDT".to_string()),
        dir: Direction::Long,
        situation: CaseSituation {
            regime: Some(CaseRegime::Range),
            session: Some(Session::Asia),
            ..Default::default()
        },
    }
}

#[test]
fn direction_is_a_hard_filter_not_a_score() {
    let q = q_long();
    let mut c = mk_case(
        "c",
        "SOL",
        Direction::Short,
        q.situation.clone(),
        Some(1.0),
        Some(2.0),
        Some(true),
    );
    assert_eq!(case_similarity(&c, &q), -1);
    c.dir = Direction::Long;
    assert_eq!(case_similarity(&c, &q), 6);
    // A playbook the query does not carry earns nothing.
    c.situation.playbook = Some("breakout".to_string());
    assert_eq!(case_similarity(&c, &q), 6);
    // …and it earns its weight once the query names it too.
    let mut q2 = q.clone();
    q2.situation.playbook = Some("breakout".to_string());
    assert_eq!(case_similarity(&c, &q2), 9);
}

#[test]
fn t_critical_table_spans_one_to_thirty() {
    assert_eq!(t_crit95(0), 1.96);
    assert_eq!(t_crit95(1), 12.71);
    assert_eq!(t_crit95(7), 2.365);
    assert_eq!(t_crit95(30), 2.042);
    assert_eq!(t_crit95(31), 1.96);
    assert_eq!(t_crit95(100), 1.96);
}

#[test]
fn mean_r_bounds_of_a_single_value_is_unbounded() {
    let b = mean_r_bounds(&[0.5]);
    assert_eq!(b.mean, 0.5);
    assert_eq!(b.lower, f64::NEG_INFINITY);
    assert_eq!(b.upper, f64::INFINITY);
}

fn rule(
    status: DeskRuleStatus,
    action: DeskRuleAction,
    created_at: i64,
    adopted_at: Option<i64>,
) -> DeskRule {
    DeskRule {
        id: "dr-test".to_string(),
        situation: "long · range · Asia".to_string(),
        action,
        why: "test".to_string(),
        created_at,
        status,
        adopted_at,
        retired_at: None,
        retired_reason: None,
        n: 0,
        worked: 0,
        post_n: None,
        post_worked: None,
        avg_r: None,
    }
}

fn graded(at: i64, r: Option<f64>, worked: Option<bool>) -> TradeCase {
    mk_case(
        &format!("g{at}"),
        "SOL",
        Direction::Long,
        CaseSituation {
            regime: Some(CaseRegime::Range),
            session: Some(Session::Asia),
            ..Default::default()
        },
        r,
        None,
        worked,
    )
    .with_at(at)
}

impl TradeCase {
    fn with_at(mut self, at: i64) -> TradeCase {
        self.at = at;
        self
    }
}

#[test]
fn shadow_adopts_on_expectancy_when_the_upper_bound_is_below_zero() {
    let r = rule(DeskRuleStatus::Shadow, DeskRuleAction::Skip, 0, None);
    let cases: Vec<TradeCase> = (1..=8)
        .map(|i| graded(i, Some(-1.0), Some(false)))
        .collect();
    let (out, tr) = grade_desk_rule(&r, &cases, 1_000);
    assert_eq!(out.status, DeskRuleStatus::Adopted);
    assert_eq!(out.n, 8);
    assert_eq!(out.worked, 0);
    assert_eq!(out.avg_r, Some(-1.0));
    assert_eq!(out.adopted_at, Some(1_000));
    assert_eq!(out.post_n, Some(0));
    let tr = tr.unwrap();
    assert_eq!(tr.from, DeskRuleStatus::Shadow);
    assert_eq!(tr.to, DeskRuleStatus::Adopted);
    assert!(tr.reason.starts_with("shadow test passed:"));
}

#[test]
fn shadow_refutes_on_the_opposite_bound() {
    let r = rule(DeskRuleStatus::Shadow, DeskRuleAction::Skip, 0, None);
    let cases: Vec<TradeCase> = (1..=8)
        .map(|i| graded(i, Some(1.0), Some(true)))
        .collect();
    let (out, tr) = grade_desk_rule(&r, &cases, 1_000);
    assert_eq!(out.status, DeskRuleStatus::Retired);
    let tr = tr.unwrap();
    assert_eq!(tr.to, DeskRuleStatus::Retired);
    assert!(tr.reason.starts_with("refuted in shadow:"));
}

#[test]
fn shadow_falls_back_to_the_hit_rate_when_no_case_carries_an_r() {
    let r = rule(DeskRuleStatus::Shadow, DeskRuleAction::Skip, 0, None);
    let cases: Vec<TradeCase> = (1..=8).map(|i| graded(i, None, Some(false))).collect();
    let (out, _) = grade_desk_rule(&r, &cases, 1_000);
    assert_eq!(out.status, DeskRuleStatus::Adopted);
}

#[test]
fn shadow_retires_untested_after_thirty_days_then_inconclusive_after_sixty() {
    let r = rule(DeskRuleStatus::Shadow, DeskRuleAction::Skip, 0, None);
    let (out, tr) = grade_desk_rule(&r, &[], RULE_UNTESTED_MS);
    assert_eq!(out.status, DeskRuleStatus::Retired);
    assert!(tr.unwrap().reason.starts_with("untested: only 0 case(s)"));

    // Eight mixed cases: the hit rate is inconclusive, so only the 60-day
    // clock can retire it.
    let cases: Vec<TradeCase> = (1..=8)
        .map(|i| graded(i, None, Some(i <= 4)))
        .collect();
    let (out, tr) = grade_desk_rule(&r, &cases, RULE_INCONCLUSIVE_MS);
    assert_eq!(out.status, DeskRuleStatus::Retired);
    assert!(tr.unwrap().reason.starts_with("inconclusive after 60 days"));
}

#[test]
fn adopted_retires_when_the_post_adoption_evidence_flips() {
    let r = rule(DeskRuleStatus::Adopted, DeskRuleAction::Skip, 0, Some(0));
    let cases: Vec<TradeCase> = (1..=8)
        .map(|i| graded(i, Some(1.0), Some(true)))
        .collect();
    let (out, tr) = grade_desk_rule(&r, &cases, 1_000);
    assert_eq!(out.status, DeskRuleStatus::Retired);
    assert_eq!(out.post_n, Some(8));
    assert!(tr
        .unwrap()
        .reason
        .starts_with("evidence flipped after adoption:"));
}

#[test]
fn a_retired_rule_is_never_regraded() {
    let mut r = rule(DeskRuleStatus::Retired, DeskRuleAction::Skip, 0, None);
    r.retired_at = Some(5);
    let cases: Vec<TradeCase> = (1..=8)
        .map(|i| graded(i, Some(-1.0), Some(false)))
        .collect();
    let (out, tr) = grade_desk_rule(&r, &cases, 1_000);
    assert_eq!(out, r);
    assert_eq!(tr, None);
}

#[test]
fn propose_refuses_a_clash_and_caps_the_live_set() {
    let input = RuleProposalInput {
        situation: " long · range · Asia ".to_string(),
        action: DeskRuleAction::Skip,
        why: "the tape loses here".to_string(),
    };
    let live = rule(DeskRuleStatus::Adopted, DeskRuleAction::Skip, 0, Some(0));
    let err = propose_desk_rule(&input, std::slice::from_ref(&live), "dr-new", 10).unwrap_err();
    assert_eq!(err, "already adopted: dr-test");

    let opposite = rule(DeskRuleStatus::Shadow, DeskRuleAction::Take, 0, None);
    let err = propose_desk_rule(&input, &[opposite], "dr-new", 10).unwrap_err();
    assert_eq!(err, "conflicts with shadow take rule dr-test");

    let many: Vec<DeskRule> = (0..LIVE_CAP)
        .map(|i| DeskRule {
            id: format!("dr-{i}"),
            situation: format!("long · range · Asia · p{i}"),
            ..rule(DeskRuleStatus::Shadow, DeskRuleAction::Skip, 0, None)
        })
        .collect();
    let err = propose_desk_rule(&input, &many, "dr-new", 10).unwrap_err();
    assert_eq!(err, format!("{LIVE_CAP} rules already live — retire one first"));

    let ok = propose_desk_rule(&input, &[], "dr-new", 10).unwrap();
    assert_eq!(ok.id, "dr-new");
    assert_eq!(ok.situation, "long · range · Asia");
    assert_eq!(ok.created_at, 10);
    assert_eq!(ok.status, DeskRuleStatus::Shadow);
}

#[test]
fn recall_block_says_when_the_record_is_within_noise_of_the_base_rate() {
    let q = q_long();
    let mut cases = Vec::new();
    // Six similar long/range/Asia cases, half of them winners.
    for i in 0..6 {
        cases.push(mk_case(
            &format!("s{i}"),
            "SOL",
            Direction::Long,
            q.situation.clone(),
            Some(if i < 3 { 1.0 } else { -1.0 }),
            None,
            Some(i < 3),
        ));
    }
    // Four other long cases so the direction base rate is 3/10.
    for i in 0..4 {
        cases.push(mk_case(
            &format!("o{i}"),
            "BTC",
            Direction::Long,
            CaseSituation {
                regime: Some(CaseRegime::Up),
                session: Some(Session::London),
                ..Default::default()
            },
            None,
            None,
            Some(false),
        ));
    }
    let s = similar_cases(&cases, &q, DEFAULT_RECALL_LIMIT);
    let block = recall_block(&q, &s);
    assert!(block.contains("Base rate: 3/10 (30%)"), "{block}");
    assert!(block.contains("within noise"), "{block}");
}

#[test]
fn shrink_prior_pulls_a_small_bucket_toward_the_base_rate() {
    let base = BaseRate { worked: 5, n: 10 };
    let small = BaseRate { worked: 2, n: 2 };
    let large = BaseRate { worked: 20, n: 20 };
    let p = 6.0 / 12.0;
    assert!(close(shrunk_record_rate(small, base), (2.0 + 10.0 * p) / 12.0));
    assert!(close(
        shrunk_record_rate(large, base),
        (20.0 + 10.0 * p) / 30.0
    ));
    assert!((shrunk_record_rate(small, base) - 0.5).abs()
        < (shrunk_record_rate(large, base) - 0.5).abs());
}

#[test]
fn hold_requires_the_floor_and_a_record_outside_the_base_rate() {
    let base = BaseRate { worked: 5, n: 10 };
    let thin = RecallSummary {
        n: RECALL_HOLD_MIN_CASES - 1,
        worked: 5,
        avg_r: None,
        avg_move_pct: None,
        by_kind: BTreeMap::new(),
        top: Vec::new(),
        base,
    };
    assert!(!recall_hold_passes(&thin));
    let noisy = RecallSummary {
        n: 6,
        worked: 3,
        ..thin.clone()
    };
    assert!(!recall_hold_passes(&noisy));
    let clear = RecallSummary {
        n: 6,
        worked: 6,
        ..thin
    };
    assert!(recall_hold_passes(&clear));
    assert_eq!(
        recall_hold_head("BUY"),
        "HELD — BUY was NOT executed yet. Read your graded record for this situation first:"
    );
}

#[test]
fn situation_keys_match_their_playbook_prefix() {
    let c = mk_case(
        "c",
        "SOL",
        Direction::Long,
        CaseSituation {
            regime: Some(CaseRegime::Range),
            session: Some(Session::Asia),
            playbook: Some("breakout".to_string()),
            ..Default::default()
        },
        None,
        None,
        None,
    );
    assert_eq!(case_situation_key(&c), "long · range · Asia · breakout");
    assert!(case_in_situation(&c, "long · range · Asia"));
    assert!(case_in_situation(&c, "long · range · Asia · breakout"));
    assert!(!case_in_situation(&c, "long · range · London"));
}

#[test]
fn coin_fold_keeps_the_fallback_of_the_original_symbol() {
    assert_eq!(coin_of("btcusdt"), "BTC");
    assert_eq!(coin_of("ETH-USDT-SWAP"), "ETH");
    assert_eq!(coin_of("SOL/USDT"), "SOL");
    assert_eq!(coin_of(""), "");
    assert_eq!(coin_of("USDT"), "USDT");
}

#[test]
fn desk_rules_key_defaults_blank_users() {
    assert_eq!(desk_rules_key(""), "desk_rules_v1:default");
    assert_eq!(desk_rules_key("  "), "desk_rules_v1:default");
    assert_eq!(desk_rules_key(" rober "), "desk_rules_v1:rober");
}

#[test]
fn iso_date_matches_to_iso_string_for_a_known_epoch() {
    assert_eq!(iso_date(1_700_000_000_000), "2023-11-14");
    assert_eq!(iso_date(0), "1970-01-01");
}

#[test]
fn desk_rule_line_names_status_action_and_evidence() {
    let mut r = rule(DeskRuleStatus::Adopted, DeskRuleAction::Take, 0, Some(0));
    r.n = 8;
    r.worked = 5;
    r.avg_r = Some(0.5);
    r.post_n = Some(2);
    r.post_worked = Some(1);
    assert_eq!(
        desk_rule_line(&r),
        "dr-test [adopted] TAKE long · range · Asia — test (5/8 worked in shadow, avg +0.50R, 1/2 since adoption)"
    );
}
