//! `august-cli` end to end: offline quant commands, the store guard, and the
//! closed-desk path — all with the desktop app absent.

mod common;

use std::fs;

use common::{run, stdout_json, tape};

const CLI: &str = env!("CARGO_BIN_EXE_august-cli");

#[test]
fn quant_replay_runs_offline_and_reports_a_sample() {
    let dir = tempfile::tempdir().unwrap();
    let candles = dir.path().join("candles.json");
    fs::write(&candles, tape(400).to_string()).unwrap();
    let out = run(CLI, &["quant", "replay", "--candles", candles.to_str().unwrap(), "--setup", "turtle_soup", "--json"], dir.path(), &[], None);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let read = stdout_json(&out);
    assert_eq!(read["ok"], true);
    assert_eq!(read["setup"], "turtle_soup");
    assert!(read["barsScanned"].as_u64().unwrap() > 0);
    assert!(read.get("sampleCount").is_some());
}

#[test]
fn quant_replay_names_an_unknown_setup_and_exits_1() {
    let dir = tempfile::tempdir().unwrap();
    let candles = dir.path().join("candles.json");
    fs::write(&candles, tape(400).to_string()).unwrap();
    let out = run(CLI, &["quant", "replay", "--candles", candles.to_str().unwrap(), "--setup", "astrology"], dir.path(), &[], None);
    assert_eq!(out.status.code(), Some(1));
    let read = stdout_json(&out);
    assert_eq!(read["error"], "unknown_setup");
    assert!(read["supportedSetups"].as_array().unwrap().len() >= 7);
}

#[test]
fn quant_indicators_returns_the_latest_reads() {
    let dir = tempfile::tempdir().unwrap();
    let candles = dir.path().join("candles.json");
    fs::write(&candles, tape(120).to_string()).unwrap();
    let out = run(CLI, &["quant", "indicators", "--candles", candles.to_str().unwrap()], dir.path(), &[], None);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let read = stdout_json(&out);
    assert_eq!(read["bars"], 120);
    for key in ["sma20", "ema20", "ema50", "rsi14", "atr14", "vwap"] {
        assert!(read[key].is_number(), "{key}: {}", read[key]);
    }
    let rsi = read["rsi14"].as_f64().unwrap();
    assert!((0.0..=100.0).contains(&rsi));
}

#[test]
fn quant_csv_import_is_a_dry_run_parse() {
    let dir = tempfile::tempdir().unwrap();
    let csv = dir.path().join("fills.csv");
    fs::write(&csv, "Time(UTC),Symbol,Side,Price,Quantity,Realized Profit,Fee\n2026-01-02 10:00:00,BTCUSDT,SELL,43000,0.01,12.5,0.2\n2026-01-03 11:00:00,ETHUSDT,BUY,2300,0.5,-4.1,0.1\n").unwrap();
    let out = run(CLI, &["quant", "csv-import", csv.to_str().unwrap()], dir.path(), &[], None);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let read = stdout_json(&out);
    assert!(read["rows"].is_array(), "{read}");
    assert!(read.get("duplicateCount").is_some());
}

#[test]
fn store_read_refuses_credential_keys_and_redacts_fields() {
    let dir = tempfile::tempdir().unwrap();
    let store = dir.path().join("store");
    fs::create_dir_all(&store).unwrap();
    fs::write(store.join("provider_configs.json"), r#"[{"apiKey":"sk-live-123"}]"#).unwrap();
    fs::write(store.join("prefs.json"), r#"{"theme":"dark","openaiApiKey":"sk-live-456"}"#).unwrap();
    let env = [("AUGUST_STORE_DIR", store.to_str().unwrap())];

    let refused = run(CLI, &["store", "read", "provider_configs"], dir.path(), &env, None);
    assert_eq!(refused.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&refused.stderr);
    assert!(stderr.contains("refused"), "{stderr}");
    assert!(!String::from_utf8_lossy(&refused.stdout).contains("sk-live"));

    let read = run(CLI, &["store", "read", "prefs"], dir.path(), &env, None);
    assert!(read.status.success(), "{}", String::from_utf8_lossy(&read.stderr));
    let text = String::from_utf8_lossy(&read.stdout);
    assert!(!text.contains("sk-live"), "{text}");
    let value = stdout_json(&read);
    assert_eq!(value["value"]["theme"], "dark");
    assert_eq!(value["value"]["openaiApiKey"], "[redacted]");

    let listed = run(CLI, &["store", "list", "--json"], dir.path(), &env, None);
    let listed = stdout_json(&listed);
    assert_eq!(listed["keys"], serde_json::json!(["prefs"]));
    assert_eq!(listed["hidden"], 1);
}

#[test]
fn a_closed_desk_is_a_plain_error_not_a_hang() {
    let dir = tempfile::tempdir().unwrap();
    let out = run(CLI, &["status"], dir.path(), &[], None);
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("agent bridge was not found"));
    let doctor = run(CLI, &["doctor", "--json"], dir.path(), &[], None);
    assert_eq!(doctor.status.code(), Some(1));
    assert_eq!(stdout_json(&doctor)["reachable"], false);
}

#[test]
fn quant_trade_math_runs_offline_with_fixed_risk_usd_and_equity_sizing() {
    let dir = tempfile::tempdir().unwrap();
    let out = run(
        CLI,
        &[
            "quant", "trade-math",
            "--direction", "Long",
            "--entry", "100",
            "--stop", "95",
            "--tp", "115,125",
            "--equity", "10000",
            "--risk-usd", "75",
            "--leverage", "10",
        ],
        dir.path(),
        &[],
        None,
    );
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let read = stdout_json(&out);
    assert_eq!(read["ok"], true);
    assert_eq!(read["gross"]["inverted"], false);
    assert_eq!(read["gross"]["ratio"], 3.0);
    assert_eq!(read["sizing"]["available"], true);
    assert_eq!(read["sizing"]["riskUsd"], 75.0);
    assert_eq!(read["sizing"]["qty"], 15.0);
    assert_eq!(read["blendedMultiTp"]["targetsCount"], 2);
}

#[test]
fn market_and_live_quant_validate_inputs_without_network() {
    let dir = tempfile::tempdir().unwrap();
    let bad_sym = run(CLI, &["market", "BAD/PAIR"], dir.path(), &[], None);
    assert_eq!(bad_sym.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&bad_sym.stderr).contains("invalid symbol"));

    let bad_tf = run(CLI, &["market", "BTCUSDT", "--interval", "7h"], dir.path(), &[], None);
    assert_eq!(bad_tf.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&bad_tf.stderr).contains("unsupported interval"));

    let missing_sym = run(CLI, &["quant", "indicators", "--live"], dir.path(), &[], None);
    assert_eq!(missing_sym.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&missing_sym.stderr).contains("--live needs --symbol"));
}

#[test]
fn quant_csmf_gate_reads_stdin_and_returns_exit_codes_0_2_and_1() {
    let dir = tempfile::tempdir().unwrap();
    let aligned = run(
        CLI,
        &["quant", "csmf-gate", "--input", "-"],
        dir.path(),
        &[],
        Some(r#"{"action":"present_trade","direction":"Long","hedgeLeg":{"symbol":"ETHUSDT","direction":"Short"},"csmf":{"signal":"LONG_ENTRY","recommendedHedgeSymbol":"ETHUSDT"}}"#),
    );
    assert_eq!(aligned.status.code(), Some(0), "{}", String::from_utf8_lossy(&aligned.stderr));
    assert_eq!(stdout_json(&aligned)["gateStatus"], "ALIGNED");

    let held = run(
        CLI,
        &["quant", "csmf-gate", "--input", "-"],
        dir.path(),
        &[],
        Some(r#"{"action":"present_trade","direction":"Long","csmf":{"signal":"DECLINE_NEUTRAL"}}"#),
    );
    assert_eq!(held.status.code(), Some(2));
    assert_eq!(stdout_json(&held)["errorCode"], "csmf_neutral_gate");

    let bad = run(
        CLI,
        &["quant", "csmf-gate", "--input", "-"],
        dir.path(),
        &[],
        Some(r#"{"action":"bogus","csmf":{"signal":"DECLINE_NEUTRAL"}}"#),
    );
    assert_eq!(bad.status.code(), Some(1));
    assert_eq!(stdout_json(&bad)["errorCode"], "invalid_action");
}

#[test]
fn quant_amt_snapshot_validates_its_arguments_before_any_network_call() {
    let dir = tempfile::tempdir().unwrap();

    let no_symbol = run(CLI, &["quant", "amt-snapshot"], dir.path(), &[], None);
    assert_eq!(no_symbol.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&no_symbol.stderr).contains("--symbol"));

    let bad_symbol = run(CLI, &["quant", "amt-snapshot", "--symbol", "BAD/PAIR"], dir.path(), &[], None);
    assert_eq!(bad_symbol.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&bad_symbol.stderr).contains("invalid symbol"));

    let bad_tf = run(CLI, &["quant", "amt-snapshot", "--symbol", "SOLUSDT", "--tf-setup", "7x"], dir.path(), &[], None);
    assert_eq!(bad_tf.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&bad_tf.stderr).contains("unsupported interval"));

    let bad_streak = run(CLI, &["quant", "amt-snapshot", "--symbol", "SOLUSDT", "--streak-wins", "abc"], dir.path(), &[], None);
    assert_eq!(bad_streak.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&bad_streak.stderr).contains("--streak-wins expects"));

    let usage = run(CLI, &["help"], dir.path(), &[], None);
    assert!(usage.status.success(), "{}", String::from_utf8_lossy(&usage.stderr));
    assert!(String::from_utf8_lossy(&usage.stdout).contains("amt-snapshot"), "the usage names the amt-snapshot subcommand");
}
