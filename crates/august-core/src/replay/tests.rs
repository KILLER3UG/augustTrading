use std::time::{Duration, Instant};

use serde_json::Value;

use crate::market::Kline;

use super::engine::run_setup_replay;
use super::types::{
    ExitReason, ReplayDirection, ReplayErrorKind, ReplaySetupName, SetupReplayInput,
    SetupReplayResult, TradeSide,
};

const FIXTURE: &str = include_str!("../../tests/fixtures/market_replay.json");
const BAR: f64 = 300_000.0;

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).expect("market_replay.json parses")
}

fn case<'a>(root: &'a Value, name: &str) -> &'a Value {
    root["cases"]
        .as_array()
        .expect("cases array")
        .iter()
        .find(|c| c["name"] == name)
        .unwrap_or_else(|| panic!("fixture case {name} missing"))
}

fn kline(time: f64, open: f64, high: f64, low: f64, close: f64, volume: f64) -> Kline {
    Kline::new(time, open, high, low, close, volume)
}

/// `scripts/export-rust-parity-fixtures.ts` replay tape (60 bars).
fn replay_bars() -> Vec<Kline> {
    (0..60)
        .map(|i| {
            let t = i as f64 * BAR;
            match i {
                39 => kline(t, 98.0, 99.0, 93.0, 94.0, 10.0),
                40 => kline(t, 94.0, 97.0, 93.5, 96.0, 10.0),
                41 => kline(t, 96.0, 120.0, 80.0, 115.0, 10.0),
                _ => kline(t, 100.0, 101.0, 95.0, 100.0, 10.0),
            }
        })
        .collect()
}

fn replay_input() -> SetupReplayInput {
    SetupReplayInput {
        symbol: "BTCUSDT".to_string(),
        interval: "5m".to_string(),
        setup: "trend_pullback".to_string(),
        direction: Some(ReplayDirection::Long),
        lookback_bars: None,
        stop_atr_mult: Some(1.5),
        target_r: Some(2.0),
        max_hold_bars: None,
    }
}

fn assert_replay_fixture(case_name: &str, candles: &[Kline], input: &SetupReplayInput) {
    let root = fixture();
    let exp = &case(&root, case_name)["expected"];
    match run_setup_replay(candles, input) {
        SetupReplayResult::Success(s) => {
            assert!(exp["ok"].as_bool().unwrap(), "{case_name}");
            assert_eq!(s.setup.as_str(), exp["setup"].as_str().unwrap(), "{case_name}");
            assert_eq!(s.symbol, exp["symbol"].as_str().unwrap());
            assert_eq!(s.interval, exp["interval"].as_str().unwrap());
            assert_eq!(s.direction.as_str(), exp["direction"].as_str().unwrap());
            assert_eq!(s.bars_scanned as u64, exp["barsScanned"].as_u64().unwrap());
            assert_eq!(s.sample_count as u64, exp["sampleCount"].as_u64().unwrap());
            assert_eq!(s.wins as u64, exp["wins"].as_u64().unwrap());
            assert_eq!(s.losses as u64, exp["losses"].as_u64().unwrap());
            assert_eq!(s.target_hits as u64, exp["targetHits"].as_u64().unwrap());
            assert_eq!(s.stop_hits as u64, exp["stopHits"].as_u64().unwrap());
            assert_eq!(s.timeouts as u64, exp["timeouts"].as_u64().unwrap());
            assert_eq!(s.win_rate, exp["winRate"].as_f64());
            match &s.wilson95_ci {
                None => assert!(exp["wilson95Ci"].is_null()),
                Some(ci) => {
                    assert_eq!(ci.low, exp["wilson95Ci"]["low"].as_f64().unwrap());
                    assert_eq!(ci.high, exp["wilson95Ci"]["high"].as_f64().unwrap());
                }
            }
            assert_eq!(s.gross_expectancy_r, exp["grossExpectancyR"].as_f64());
            assert_eq!(s.net_expectancy_r, exp["netExpectancyR"].as_f64());
            assert_eq!(s.round_trip_fee_rate, exp["roundTripFeeRate"].as_f64().unwrap());
            assert_eq!(s.median_mfe_r, exp["medianMfeR"].as_f64());
            assert_eq!(s.median_mae_r, exp["medianMaeR"].as_f64());
            assert_eq!(s.avg_bars_to_resolve, exp["avgBarsToResolve"].as_f64());
            assert_eq!(s.sufficient_sample, exp["sufficientSample"].as_bool().unwrap());
            assert_eq!(s.warning.as_deref(), exp["warning"].as_str());
            assert_eq!(s.recent_occurrences.len(), exp["recentOccurrences"].as_array().unwrap().len());
        }
        SetupReplayResult::Error(e) => panic!("{case_name}: unexpected error {e:?}"),
    }
}

fn klines_from(value: &Value) -> Vec<Kline> {
    value
        .as_array()
        .expect("candles array")
        .iter()
        .map(|c| Kline {
            time: c["time"].as_f64().unwrap(),
            open: c["open"].as_f64().unwrap(),
            high: c["high"].as_f64().unwrap(),
            low: c["low"].as_f64().unwrap(),
            close: c["close"].as_f64().unwrap(),
            volume: c["volume"].as_f64().unwrap_or(0.0),
            taker_buy_volume: c["takerBuyVolume"].as_f64(),
        })
        .collect()
}

fn input_from(value: &Value) -> SetupReplayInput {
    SetupReplayInput {
        symbol: value["symbol"].as_str().unwrap().to_owned(),
        interval: value["interval"].as_str().unwrap().to_owned(),
        setup: value["setup"].as_str().unwrap().to_owned(),
        direction: match value["direction"].as_str() {
            Some("Long") => Some(ReplayDirection::Long),
            Some("Short") => Some(ReplayDirection::Short),
            Some(_) => Some(ReplayDirection::Both),
            None => None,
        },
        lookback_bars: value["lookbackBars"].as_f64(),
        stop_atr_mult: value["stopAtrMult"].as_f64(),
        target_r: value["targetR"].as_f64(),
        max_hold_bars: value["maxHoldBars"].as_f64(),
    }
}

/// On a fixed 500-bar tape with wins and losses, the result equals the TypeScript's.
#[test]
fn replay_sample_cases_have_real_wins_and_losses() {
    let root = fixture();
    for setup in ["trend_pullback", "sweep_structure_shift", "absorption_reversal"] {
        let name = format!("replay-sample-{setup}");
        let case = case(&root, &name);
        let candles = klines_from(&case["input"]["candles"]);
        assert_eq!(candles.len(), 500);
        let input = input_from(&case["input"]["replay"]);
        assert_replay_fixture(&name, &candles, &input);
        let exp = &case["expected"];
        assert!(exp["sampleCount"].as_u64().unwrap() >= 5, "{name}: {}", exp["sampleCount"]);
        assert!(exp["wins"].as_u64().unwrap() > 0, "{name} has no win");
        assert!(exp["losses"].as_u64().unwrap() > 0, "{name} has no loss");

        let started = std::time::Instant::now();
        let _ = run_setup_replay(&candles, &input);
        let elapsed = started.elapsed();
        println!("{name}: 500-bar replay in {:.3} ms", elapsed.as_secs_f64() * 1000.0);
        assert!(elapsed.as_millis() < 250, "{name}: {elapsed:?}");
    }
}

#[test]
fn replay_fixture_cases() {
    assert_replay_fixture("replay-stop-first", &replay_bars(), &replay_input());

    // The lookahead variant: every bar from 42 on is replaced.
    let replaced: Vec<Kline> = replay_bars()
        .iter()
        .enumerate()
        .map(|(i, b)| if i >= 42 { kline(i as f64 * BAR, 500.0, 900.0, 10.0, 800.0, 10.0) } else { *b })
        .collect();
    assert_replay_fixture("replay-lookahead", &replaced, &replay_input());

    // Unknown setup.
    let root = fixture();
    let exp = &case(&root, "replay-unknown-setup")["expected"];
    let input = SetupReplayInput { setup: "magic_unicorn".to_string(), ..replay_input() };
    match run_setup_replay(&replay_bars(), &input) {
        SetupReplayResult::Error(e) => {
            assert_eq!(e.error, ReplayErrorKind::UnknownSetup);
            assert!(!exp["ok"].as_bool().unwrap());
            assert_eq!(e.message, exp["message"].as_str().unwrap());
            let supported: Vec<&str> = exp["supportedSetups"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
            assert_eq!(e.supported_setups.as_deref(), Some(supported.as_slice()));
        }
        SetupReplayResult::Success(_) => panic!("magic_unicorn must be refused"),
    }

    // Insufficient candles (39).
    let root = fixture();
    let exp = &case(&root, "replay-insufficient")["expected"];
    match run_setup_replay(&replay_bars()[..39], &replay_input()) {
        SetupReplayResult::Error(e) => {
            assert_eq!(e.error, ReplayErrorKind::InsufficientCandles);
            assert_eq!(e.message, exp["message"].as_str().unwrap());
            assert!(e.supported_setups.is_none());
        }
        SetupReplayResult::Success(_) => panic!("39 candles must be refused"),
    }
}

/// A tape with one short trigger at bar 25, where the entry bar touches both stop and target.
fn stop_first_tape() -> Vec<Kline> {
    (0..40)
        .map(|i| {
            let t = i as f64 * BAR;
            match i {
                24 => kline(t, 100.0, 111.0, 99.5, 110.0, 10.0),
                25 => kline(t, 110.0, 111.0, 98.0, 99.0, 10.0),
                26 => kline(t, 100.0, 105.0, 90.0, 95.0, 10.0),
                _ => kline(t, 100.0, 100.5, 99.5, 100.0, 10.0),
            }
        })
        .collect()
}

#[test]
fn stop_wins_the_intrabar_tie() {
    let input = SetupReplayInput {
        setup: "turtle_soup".to_string(),
        direction: Some(ReplayDirection::Both),
        ..replay_input()
    };
    let result = run_setup_replay(&stop_first_tape(), &input);
    let s = result.success().expect("the turtle soup triggers");
    assert!(s.sample_count >= 1);
    let o = &s.recent_occurrences[0];
    assert_eq!(o.direction, TradeSide::Short);
    assert_eq!(o.exit_reason, ExitReason::Stop);
    assert_eq!(o.gross_r, -1.0);
    assert_eq!(o.mae_r, 1.0);
    assert_eq!(o.bars_held, 1);
}

/// Deterministic wavy tape with taker-buy volume on every candle.
fn wavy(n: usize) -> Vec<Kline> {
    (0..n)
        .map(|i| {
            let i = i as f64;
            let close = 100.0 + (i / 7.0).sin() * 3.0 + (i / 2.3).sin() * 0.8;
            let open = 100.0 + ((i - 1.0) / 7.0).sin() * 3.0 + ((i - 1.0) / 2.3).sin() * 0.8;
            let volume = 10.0 + (i % 5.0);
            let mut c = kline(i * BAR, open, open.max(close) + 0.6, open.min(close) - 0.6, close, volume);
            c.taker_buy_volume = Some(volume * 0.55);
            c
        })
        .collect()
}

#[test]
fn every_setup_runs_and_trades_never_overlap() {
    let candles = wavy(400);
    for setup in ReplaySetupName::ALL {
        let input = SetupReplayInput {
            setup: setup.as_str().to_string(),
            direction: Some(ReplayDirection::Both),
            ..replay_input()
        };
        let result = run_setup_replay(&candles, &input);
        let s = result.success().unwrap_or_else(|| panic!("{setup:?} must return a success read"));
        assert_eq!(s.setup, setup);
        assert_eq!(s.bars_scanned, 400);
        for pair in s.recent_occurrences.windows(2) {
            let previous_exit = pair[0].entry_time + (pair[0].bars_held as f64 - 1.0) * BAR;
            assert!(
                pair[1].trigger_time > previous_exit,
                "{setup:?}: trades overlap ({} then {})",
                pair[0].trigger_time,
                pair[1].trigger_time
            );
        }
        for o in &s.recent_occurrences {
            assert_eq!(o.entry_time, o.trigger_time + BAR);
            assert!(o.entry > 0.0 && o.stop > 0.0 && o.target > 0.0);
            assert!(o.bars_held >= 1);
        }
        assert_eq!(s.wins + s.losses, s.sample_count);
        assert_eq!(s.target_hits + s.stop_hits + s.timeouts, s.sample_count);
    }
}

#[test]
fn later_bars_cannot_rewrite_a_closed_trade() {
    let candles = stop_first_tape();
    let input = SetupReplayInput {
        setup: "turtle_soup".to_string(),
        direction: Some(ReplayDirection::Both),
        ..replay_input()
    };
    let first = match run_setup_replay(&candles, &input) {
        SetupReplayResult::Success(s) => s,
        SetupReplayResult::Error(e) => panic!("{e:?}"),
    };
    let o = first.recent_occurrences.first().expect("the tape triggers at least one trade");
    let entry_idx = ((o.entry_time - candles[0].time) / BAR).round() as usize;
    let exit_idx = entry_idx + o.bars_held - 1;

    // Replace every bar after the exit with a violent one.
    let mut mutated = candles.clone();
    for (i, c) in mutated.iter_mut().enumerate().skip(exit_idx + 1) {
        *c = kline(i as f64 * BAR, 500.0, 900.0, 10.0, 800.0, 10.0);
    }
    let second = match run_setup_replay(&mutated, &input) {
        SetupReplayResult::Success(s) => s,
        SetupReplayResult::Error(e) => panic!("{e:?}"),
    };
    assert_eq!(first.recent_occurrences[0], second.recent_occurrences[0]);
}

/// 500 bars must take under 5 ms in a release build. This catches a replay that rereads all
/// bars for every bar. A debug build is far slower and gets a wider limit.
#[test]
fn benchmark_500_bars() {
    let candles = wavy(500);
    let input = SetupReplayInput { setup: "trend_pullback".to_string(), ..replay_input() };
    // Best of five: a shared machine can deschedule any single run.
    let mut best = Duration::MAX;
    for _ in 0..5 {
        let start = Instant::now();
        let result = run_setup_replay(&candles, &input);
        let elapsed = start.elapsed();
        assert!(result.is_ok());
        if elapsed < best {
            best = elapsed;
        }
    }
    let budget = if cfg!(debug_assertions) {
        Duration::from_millis(1000)
    } else {
        Duration::from_millis(5)
    };
    assert!(best < budget, "500-bar replay took {best:?} (budget {budget:?})");
}
