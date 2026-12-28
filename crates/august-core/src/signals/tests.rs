use serde_json::Value;

use super::baseline::{
    base_rate_for, momentum_baseline_for, momentum_entry_indices, resolve_long_lane,
};
use super::BASELINE_RULE;
use super::compare::{compare_to_rule, t_crit_95, wilson_interval_95};
use super::resolve::resolve_signal;
use super::types::{
    ConfidenceInterval, ResolvePath, ResolvedStatus, RuleVerdict, SignalBaseRate, SignalBracket,
    SignalCandle, SignalDirection, SignalRow, SignalRowResolution, SignalStatus,
};

const FIXTURE: &str = include_str!("../../tests/fixtures/signals.json");
const T0: i64 = 2_000_000_000_000;
const BAR: i64 = 300_000;

fn candle(time: i64, open: f64, high: f64, low: f64, close: f64) -> SignalCandle {
    SignalCandle { time, open, high, low, close, volume: None }
}

fn tape_from(rows: &[[f64; 4]]) -> Vec<SignalCandle> {
    rows.iter()
        .enumerate()
        .map(|(i, [o, h, l, c])| candle(T0 + i as i64 * BAR, *o, *h, *l, *c))
        .collect()
}

fn default_bracket() -> SignalBracket {
    // The fixture has "Long". Only lowercase "long" counts as a long, so this reads as `Other`.
    SignalBracket {
        direction: SignalDirection::Other,
        entry: 100.0,
        stop: 99.0,
        target: 101.0,
        emitted_at: T0,
        expires_at: T0 + 2 * BAR,
    }
}

fn tape600() -> Vec<SignalCandle> {
    (0..600)
        .map(|i| {
            let i = i as f64;
            let close =
                100.0 * (1.0 + 0.02 * (i / 9.0).sin() + 0.012 * (i / 2.3).sin() + 0.0002 * i);
            candle(T0 + i as i64 * BAR, close, close * 1.001, close * 0.999, close)
        })
        .collect()
}

fn assert_close(actual: &Value, expected: &Value, path: &str) {
    match (actual, expected) {
        (Value::Null, Value::Null) => {}
        (Value::Number(a), Value::Number(e)) => {
            let a = a.as_f64().expect("number");
            let e = e.as_f64().expect("number");
            let tol = 1e-9 * e.abs().max(1.0);
            assert!((a - e).abs() <= tol, "{path}: {a} != {e}");
        }
        (Value::String(a), Value::String(e)) => assert_eq!(a, e, "{path}"),
        (Value::Bool(a), Value::Bool(e)) => assert_eq!(a, e, "{path}"),
        (Value::Array(a), Value::Array(e)) => {
            assert_eq!(a.len(), e.len(), "{path}: array length");
            for (i, (av, ev)) in a.iter().zip(e).enumerate() {
                assert_close(av, ev, &format!("{path}[{i}]"));
            }
        }
        (Value::Object(a), Value::Object(e)) => {
            let mut ak: Vec<&String> = a.keys().collect();
            let mut ek: Vec<&String> = e.keys().collect();
            ak.sort();
            ek.sort();
            assert_eq!(ak, ek, "{path}: object keys");
            for (k, ev) in e {
                assert_close(&a[k], ev, &format!("{path}.{k}"));
            }
        }
        _ => panic!("{path}: {actual} != {expected}"),
    }
}

fn run_case(name: &str, input: &Value) -> Value {
    match name {
        "drill-waits-for-entry-minute" => {
            let signal: SignalBracket = serde_json::from_value(input["signal"].clone()).unwrap();
            let coarse: Vec<SignalCandle> =
                serde_json::from_value(input["coarse"].clone()).unwrap();
            let drill: Vec<SignalCandle> =
                serde_json::from_value(input["drill"].clone()).unwrap();
            // The recorded null came from a wall clock earlier than the
            // tape; the emission instant is the deterministic equivalent.
            serde_json::to_value(resolve_signal(&signal, &coarse, &drill, T0)).unwrap()
        }
        "won-long-excursion" | "ambiguous-stop-first" | "gap-stop" | "never-triggered" => {
            let rows: Vec<[f64; 4]> = serde_json::from_value(input["bars"].clone()).unwrap();
            let now = if name == "never-triggered" { T0 + 4 * BAR } else { T0 + 10 * BAR };
            let mut signal = default_bracket();
            signal.stop = 95.0;
            signal.target = 110.0;
            serde_json::to_value(resolve_signal(&signal, &tape_from(&rows), &[], now)).unwrap()
        }
        "empty-tape-before-expiry" | "empty-tape-after-expiry" => {
            let now = if name == "empty-tape-before-expiry" { T0 + BAR } else { T0 + 4 * BAR };
            serde_json::to_value(resolve_signal(&default_bracket(), &[], &[], now)).unwrap()
        }
        "wilson" => {
            let values: Vec<usize> = serde_json::from_value(input.clone()).unwrap();
            serde_json::to_value(wilson_interval_95(values[0], values[1])).unwrap()
        }
        "wilson-empty" => {
            let values: Vec<usize> = serde_json::from_value(input.clone()).unwrap();
            serde_json::to_value(wilson_interval_95(values[0], values[1])).unwrap()
        }
        "compare-thin" | "compare-beats" => {
            // The exporter passed rows with no status and no resolution
            // object at all, so the TS filter drops every row.
            let count = input
                .get("pairs")
                .or_else(|| input.get("n"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let rows: Vec<SignalRow> = (0..count).map(|_| SignalRow::default()).collect();
            serde_json::to_value(compare_to_rule(&rows)).unwrap()
        }
        "base-rate-next-open" => {
            let candles: Vec<SignalCandle> =
                serde_json::from_value(input["candles"].clone()).unwrap();
            serde_json::to_value(base_rate_for(&default_bracket(), &candles)).unwrap()
        }
        "momentum-lane" => {
            let tape = tape600();
            let entries = momentum_entry_indices(&tape);
            let lane = momentum_baseline_for(&tape);
            let outcomes = resolve_long_lane(BASELINE_RULE, &tape, &entries).outcome_rs;
            serde_json::json!({
                "entries": entries,
                "lane": lane,
                "outcomeRs": outcomes,
            })
        }
        "momentum-thin-tape" => {
            let tape = tape600();
            serde_json::to_value(momentum_baseline_for(&tape[..30])).unwrap()
        }
        // Self-contained resolution cases: the input is the whole call.
        name if name.starts_with("resolve-") || name.starts_with("drill-entry-") => {
            let signal: SignalBracket = serde_json::from_value(input["signal"].clone()).unwrap();
            let coarse: Vec<SignalCandle> = serde_json::from_value(input["coarse"].clone()).unwrap();
            let drill: Vec<SignalCandle> = serde_json::from_value(input["drill"].clone()).unwrap();
            let now = input["now"].as_i64().unwrap();
            serde_json::to_value(resolve_signal(&signal, &coarse, &drill, now)).unwrap()
        }
        other => panic!("unhandled fixture case {other}"),
    }
}

#[test]
fn the_fixture_pins_every_terminal_status_and_the_minute_drill() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    let status = |name: &str| {
        let case = cases.iter().find(|c| c["name"] == name).unwrap_or_else(|| panic!("{name}"));
        (case["expected"]["status"].as_str().unwrap().to_owned(), case["expected"]["path"].as_str().unwrap().to_owned())
    };
    assert_eq!(status("resolve-won").0, "won");
    assert_eq!(status("resolve-lost").0, "lost");
    assert_eq!(status("resolve-expired").0, "expired");
    assert_eq!(status("resolve-never-triggered").0, "never_triggered");
    // One coarse bar spans entry, stop AND target; the 1m drill orders it.
    assert_eq!(status("drill-entry-before-target"), ("won".to_owned(), "1m".to_owned()));
    assert_eq!(status("drill-entry-before-stop"), ("lost".to_owned(), "1m".to_owned()));
}

#[test]
fn matches_golden_signals_fixture() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let input = case.get("input").cloned().unwrap_or(Value::Null);
        let expected = &case["expected"];
        let actual = run_case(name, &input);
        assert_close(&actual, expected, name);
    }
}

#[test]
fn wilson_interval_matches_the_score_interval() {
    let ci = wilson_interval_95(5, 10).unwrap();
    assert!((ci.low - 0.236_593_090_512_564).abs() < 1e-12);
    assert!((ci.high - 0.763_406_909_487_436_1).abs() < 1e-12);
    assert!(wilson_interval_95(0, 0).is_none());
    assert!(wilson_interval_95(11, 10).is_none());
    let none = wilson_interval_95(0, 8).unwrap();
    assert_eq!(none.low, 0.0);
    assert!(none.high > 0.0 && none.high < 1.0);
}

#[test]
fn t_critical_uses_the_exact_small_df_table() {
    assert_eq!(t_crit_95(1), 2.093);
    assert_eq!(t_crit_95(19), 2.093);
    assert_eq!(t_crit_95(20), 2.064);
    assert_eq!(t_crit_95(24), 2.064);
    assert_eq!(t_crit_95(29), 2.045);
    assert_eq!(t_crit_95(30), 2.023);
    assert_eq!(t_crit_95(119), 1.98);
    assert_eq!(t_crit_95(120), 1.96);
}

fn row(status: SignalStatus, outcome: f64, rule: f64) -> SignalRow {
    SignalRow {
        status: Some(status),
        resolution: Some(SignalRowResolution {
            outcome_r: Some(outcome),
            base: Some(SignalBaseRate { rule_expectancy_r: Some(rule), ..Default::default() }),
        }),
    }
}

#[test]
fn compare_to_rule_reads_the_paired_interval() {
    let rows: Vec<SignalRow> = (0..20).map(|_| row(SignalStatus::Won, 1.0, 0.0)).collect();
    let beats = compare_to_rule(&rows);
    assert_eq!(beats.n, 20);
    assert_eq!(beats.verdict, RuleVerdict::BeatsRule);
    assert_eq!(beats.ci, Some(ConfidenceInterval { low: 1.0, high: 1.0 }));

    let rows: Vec<SignalRow> = (0..20)
        .map(|i| row(SignalStatus::Lost, if i % 2 == 0 { 1.0 } else { -0.5 }, 0.0))
        .collect();
    assert_eq!(compare_to_rule(&rows).verdict, RuleVerdict::CannotTell);

    let rows: Vec<SignalRow> = (0..20).map(|_| row(SignalStatus::Lost, -1.0, 0.0)).collect();
    assert_eq!(compare_to_rule(&rows).verdict, RuleVerdict::LosesToRule);

    let rows: Vec<SignalRow> = (0..19).map(|_| row(SignalStatus::Won, 1.0, 0.0)).collect();
    let thin = compare_to_rule(&rows);
    assert_eq!(thin.verdict, RuleVerdict::Thin);
    assert!(thin.ci.is_none());

    // An open row and a row without a rule baseline are not pairs.
    let mut rows: Vec<SignalRow> = (0..20).map(|_| row(SignalStatus::Won, 1.0, 0.0)).collect();
    rows.push(SignalRow {
        status: Some(SignalStatus::Open),
        resolution: Some(SignalRowResolution {
            outcome_r: Some(5.0),
            base: Some(SignalBaseRate { rule_expectancy_r: Some(0.0), ..Default::default() }),
        }),
    });
    rows.push(SignalRow {
        status: Some(SignalStatus::Won),
        resolution: Some(SignalRowResolution { outcome_r: Some(5.0), base: None }),
    });
    assert_eq!(compare_to_rule(&rows).n, 20);
}

#[test]
fn drill_waits_for_the_entry_minute_before_a_target_can_win() {
    // The entry bar touches both levels. Its first minute prints the target before the entry is
    // touched, so that target does not count.
    let signal = SignalBracket {
        direction: SignalDirection::Long,
        entry: 100.0,
        stop: 99.0,
        target: 101.0,
        emitted_at: T0,
        expires_at: T0 + 2 * BAR,
    };
    let coarse = vec![candle(T0, 100.0, 105.0, 98.5, 100.0)];
    let drill = vec![
        candle(T0, 100.0, 105.0, 100.2, 101.0), // target only, no entry
        candle(T0 + 60_000, 100.0, 100.5, 99.8, 100.0), // entry minute
        candle(T0 + 120_000, 100.0, 101.2, 99.9, 101.0), // target after entry
        candle(T0 + 180_000, 100.0, 100.2, 99.9, 100.0),
        candle(T0 + 240_000, 100.0, 100.1, 99.9, 100.0),
    ];
    let draft = resolve_signal(&signal, &coarse, &drill, T0 + 10 * BAR).unwrap();
    assert_eq!(draft.status, ResolvedStatus::Won);
    assert_eq!(draft.path, ResolvePath::OneMinute);
    assert_eq!(draft.exit_price, Some(101.0));
    assert_eq!(draft.gross_r, 1.0);
    // The minute before the entry counts for the best move only, so its 105 high gives the full
    // 5R.
    assert_eq!(draft.mfe_r, Some(5.0));
    assert_eq!(draft.mae_r, Some(-0.2));
}

#[test]
fn same_bar_stop_and_target_is_stop_first_and_ambiguous() {
    let signal = SignalBracket {
        direction: SignalDirection::Long,
        entry: 100.0,
        stop: 95.0,
        target: 105.0,
        emitted_at: T0,
        expires_at: T0 + 2 * BAR,
    };
    let coarse = vec![candle(T0, 100.0, 106.0, 94.0, 100.0)];
    let draft = resolve_signal(&signal, &coarse, &[], T0 + 10 * BAR).unwrap();
    assert_eq!(draft.status, ResolvedStatus::Lost);
    assert!(draft.ambiguous);
    assert_eq!(draft.gross_r, -1.0);
    assert_eq!(draft.exit_price, Some(95.0));
    assert_eq!(draft.outcome_r, -1.0 - draft.fee_r);
    assert_eq!(draft.mae_r, Some(-1.0));

    // A single 1m bar containing both levels is still unknowable.
    let drill = vec![
        candle(T0, 100.0, 106.0, 94.0, 100.0),
        candle(T0 + 60_000, 100.0, 100.1, 99.9, 100.0),
        candle(T0 + 120_000, 100.0, 100.1, 99.9, 100.0),
        candle(T0 + 180_000, 100.0, 100.1, 99.9, 100.0),
        candle(T0 + 240_000, 100.0, 100.1, 99.9, 100.0),
    ];
    let drafted = resolve_signal(&signal, &coarse, &drill, T0 + 10 * BAR).unwrap();
    assert!(drafted.ambiguous);
    assert_eq!(drafted.path, ResolvePath::OneMinute);
    assert_eq!(drafted.status, ResolvedStatus::Lost);
}

#[test]
fn gap_rule_applies_only_after_the_trigger_bar() {
    let signal = SignalBracket {
        direction: SignalDirection::Long,
        entry: 100.0,
        stop: 95.0,
        target: 110.0,
        emitted_at: T0,
        expires_at: T0 + 4 * BAR,
    };
    // Trigger bar opens below the stop, but the birth-tick convention
    // fills at the stop: exactly -1R, no gap adjustment.
    let birth = vec![candle(T0, 94.0, 100.0, 93.0, 96.0)];
    let draft = resolve_signal(&signal, &birth, &[], T0 + 10 * BAR).unwrap();
    assert_eq!(draft.status, ResolvedStatus::Lost);
    assert_eq!(draft.gross_r, -1.0);
    assert_eq!(draft.exit_price, Some(95.0));
    assert_eq!(draft.gap_adjusted, None);

    // A later bar that opens beyond the stop fills at the open.
    let gapped = vec![
        candle(T0, 100.0, 101.0, 99.5, 100.0),
        candle(T0 + BAR, 90.0, 95.0, 89.0, 91.0),
    ];
    let draft = resolve_signal(&signal, &gapped, &[], T0 + 10 * BAR).unwrap();
    assert_eq!(draft.status, ResolvedStatus::Lost);
    assert_eq!(draft.exit_price, Some(90.0));
    assert_eq!(draft.gross_r, -2.0);
    assert_eq!(draft.gap_adjusted, Some(true));
    assert_eq!(draft.mae_r, Some(-2.0));
}

#[test]
fn fee_is_charged_only_on_a_filled_outcome() {
    let signal = SignalBracket {
        direction: SignalDirection::Long,
        entry: 100.0,
        stop: 99.0,
        target: 101.0,
        emitted_at: T0,
        expires_at: T0 + 2 * BAR,
    };
    // Never triggered: no fill, no fee.
    let missed = vec![candle(T0, 105.0, 106.0, 104.0, 105.0)];
    let draft = resolve_signal(&signal, &missed, &[], T0 + 10 * BAR).unwrap();
    assert_eq!(draft.status, ResolvedStatus::NeverTriggered);
    assert_eq!(draft.fee_r, 0.0);
    assert_eq!(draft.outcome_r, 0.0);

    // A filled target pays the round trip.
    let won = vec![candle(T0, 100.0, 101.5, 99.5, 101.0)];
    let draft = resolve_signal(&signal, &won, &[], T0 + 10 * BAR).unwrap();
    assert_eq!(draft.status, ResolvedStatus::Won);
    assert!((draft.fee_r - 0.1).abs() < 1e-12);
    assert!((draft.outcome_r - (draft.gross_r - 0.1)).abs() < 1e-12);
}

#[test]
fn base_rate_enters_at_the_next_bar_open() {
    let candles = tape_from(&[
        [100.0, 200.0, 99.5, 100.0],
        [100.0, 100.1, 99.9, 100.0],
        [100.0, 100.1, 99.9, 100.0],
        [100.0, 100.1, 99.9, 100.0],
    ]);
    let base = base_rate_for(&default_bracket(), &candles).unwrap();
    assert_eq!(base.samples, Some(3));
    assert_eq!(base.hit_rate, Some(0.0));
    assert_eq!(base.horizon_bars, Some(2));
    // The first bar's 200 high is never graded: its sample enters at the
    // NEXT bar's open, not at its own range.
    assert_eq!(base.risk_pct, Some(0.01));
    assert_eq!(base.reward_pct, Some(0.01));
}
