//! The live AMT detector must follow the rule the backtest measured.
//!
//! `fixtures/quant/amt_parity.json` has real 30m candles (2020-2024) and the signal that
//! `amt_full_2step_signals` in `quant/amt_backtest.py` gives on the last bar. With `tf_trigger =
//! 30m` the last bar confirms and the one before it is the anomaly bar, as in the backtest. The
//! coin is BTC, so the BTC filter for alts does not apply.

use august_core::amt::{detect, AmtInput};
use august_core::market::Kline;
use serde_json::Value;

fn cases() -> Vec<Value> {
    serde_json::from_str(include_str!("fixtures/quant/amt_parity.json")).expect("parity fixture")
}

fn bars(case: &Value) -> Vec<Kline> {
    case["bars"]
        .as_array()
        .expect("bars")
        .iter()
        .map(|row| {
            let n = |i: usize| row[i].as_f64().expect("number");
            Kline { time: n(0), open: n(1), high: n(2), low: n(3), close: n(4), volume: n(5), taker_buy_volume: Some(n(6)) }
        })
        .collect()
}

#[test]
fn actions_match_the_backtest_signal_on_every_window() {
    let cases = cases();
    let count = |sig: i64| cases.iter().filter(|c| c["sig"].as_i64() == Some(sig)).count();
    assert!(count(1) >= 10 && count(-1) >= 10 && count(0) >= 10, "the fixture must exercise all three outcomes");
    let mut wrong = Vec::new();
    for (i, case) in cases.iter().enumerate() {
        let series = bars(case);
        let mut input = AmtInput::new("BTCUSDT", series.clone(), series, Vec::new());
        input.tf_trigger = "30m".to_string();
        let snap = detect(&input).expect("snapshot");
        let got = match snap.action.as_str() {
            "LONG_SETUP" => 1,
            "SHORT_SETUP" => -1,
            _ => 0,
        };
        if Some(got) != case["sig"].as_i64() {
            wrong.push(format!("#{i} {} {}: want {} got {} (event {}, zone {})", case["coin"], case["kind"], case["sig"], snap.action, snap.event, snap.zone));
        }
    }
    assert!(wrong.is_empty(), "{} of {} windows differ:\n{}", wrong.len(), cases.len(), wrong.join("\n"));
}
