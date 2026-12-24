//! `august-mcp` over real stdio with August CLOSED: the handshake, the
//! catalogue (tools, resources, prompts) and an offline tool that answers
//! anyway.

mod common;

use serde_json::{json, Value};

use common::{run, tape};

const MCP: &str = env!("CARGO_BIN_EXE_august-mcp");

fn session(requests: &[Value]) -> Vec<Value> {
    let dir = tempfile::tempdir().unwrap();
    let input: String = requests.iter().map(|r| format!("{r}\n")).collect();
    let out = run(MCP, &[], dir.path(), &[], Some(&input));
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let mut replies: Vec<Value> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|line| serde_json::from_str(line).expect("one JSON object per line"))
        .collect();
    replies.sort_by_key(|r| r["id"].as_i64().unwrap_or(-1));
    replies
}

#[test]
fn the_catalogue_answers_with_the_desk_closed() {
    let replies = session(&[
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26", "clientInfo": { "name": "test" } } }),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        json!({ "jsonrpc": "2.0", "id": 3, "method": "resources/list" }),
        json!({ "jsonrpc": "2.0", "id": 4, "method": "prompts/list" }),
        json!({ "jsonrpc": "2.0", "id": 5, "method": "prompts/get", "params": { "name": "analyze_symbol", "arguments": { "symbol": "ETHUSDT", "interval": "4h" } } }),
        json!({ "jsonrpc": "2.0", "id": 6, "method": "nope" }),
    ]);
    assert_eq!(replies.len(), 6, "the notification gets no reply: {replies:?}");
    assert_eq!(replies[0]["result"]["protocolVersion"], "2025-03-26");
    assert!(replies[0]["result"]["capabilities"]["resources"].is_object());

    let tools: Vec<&str> = replies[1]["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    for name in [
        "august_status",
        "august_ask",
        "august_read",
        "august_analyze",
        "august_signals",
        "august_offline_replay",
        "august_offline_csv_import",
        "august_offline_indicators",
        "august_offline_trade_math",
        "august_offline_resolve_signal",
        "august_offline_market",
        "august_offline_derivatives",
        "august_offline_structure",
        "august_offline_scan",
        "august_offline_csmf_gate",
        "august_offline_amt_snapshot",
    ] {
        assert!(tools.contains(&name), "{name} in {tools:?}");
    }
    let uris: Vec<&str> = replies[2]["result"]["resources"].as_array().unwrap().iter().map(|r| r["uri"].as_str().unwrap()).collect();
    assert_eq!(uris, ["august://desk/status", "august://desk/active-thread", "august://desk/tools"]);
    let prompts: Vec<&str> = replies[3]["result"]["prompts"].as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap()).collect();
    assert_eq!(prompts, ["signal_procedure", "analyze_symbol", "review_open_signals", "post_mortem_recent_losses"]);
    let text = replies[4]["result"]["messages"][0]["content"]["text"].as_str().unwrap();
    assert!(text.contains("ETHUSDT") && text.contains("4h"));
    assert_eq!(replies[5]["error"]["code"], -32601);
}

#[test]
fn an_unknown_protocol_falls_back_to_the_newest() {
    let replies = session(&[json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "1999-01-01" } })]);
    assert_eq!(replies[0]["result"]["protocolVersion"], "2025-06-18");
}

#[test]
fn offline_tools_run_while_live_ones_explain_the_closed_desk() {
    let replies = session(&[
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "august_offline_indicators", "arguments": { "candles": tape(80) } } }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "august_offline_replay", "arguments": { "candles": tape(400), "setup": "trend_pullback" } } }),
        json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "august_status", "arguments": {} } }),
        json!({ "jsonrpc": "2.0", "id": 4, "method": "resources/read", "params": { "uri": "august://desk/status" } }),
        json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": { "name": "august_offline_csmf_gate", "arguments": { "action": "present_trade", "direction": "Long", "hedgeLeg": { "symbol": "ETHUSDT", "direction": "Short" }, "csmf": { "signal": "LONG_ENTRY", "recommendedHedgeSymbol": "ETHUSDT" } } } }),
        json!({ "jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": { "name": "august_offline_csmf_gate", "arguments": { "action": "present_trade", "direction": "Long", "rationale": "Watching POPUSDT", "csmf": { "signal": "LONG_ENTRY", "recommendedHedgeSymbol": "OPUSDT" } } } }),
    ]);
    assert_eq!(replies[0]["result"]["isError"], false);
    let indicators: Value = serde_json::from_str(replies[0]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(indicators["bars"], 80);
    assert_eq!(replies[1]["result"]["isError"], false);
    let replay: Value = serde_json::from_str(replies[1]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(replay["setup"], "trend_pullback");
    assert_eq!(replies[2]["result"]["isError"], true);
    assert!(replies[2]["result"]["content"][0]["text"].as_str().unwrap().contains("not found"));
    assert_eq!(replies[3]["error"]["code"], -32002);
    assert_eq!(replies[4]["result"]["isError"], false);
    let gate: Value = serde_json::from_str(replies[4]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(gate["ok"], true);
    assert_eq!(gate["gateStatus"], "ALIGNED");
    assert_eq!(replies[5]["result"]["isError"], true);
    let blocked: Value = serde_json::from_str(replies[5]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(blocked["held"], true);
    assert_eq!(blocked["errorCode"], "csmf_missing_hedge");
}

#[test]
fn offline_trade_math_and_market_validation_work_with_desk_closed() {
    let replies = session(&[
        json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {
                "name": "august_offline_trade_math",
                "arguments": {
                    "direction": "Long",
                    "entry": 100.0,
                    "stopLoss": 95.0,
                    "takeProfits": [115.0, 125.0],
                    "equityUsd": 10000.0,
                    "riskAmountUsd": 75.0,
                    "leverage": 10.0
                }
            }
        }),
        json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": {
                "name": "august_offline_market",
                "arguments": { "symbol": "BAD/SYM", "interval": "1h" }
            }
        }),
    ]);
    assert_eq!(replies[0]["result"]["isError"], false);
    let math: Value = serde_json::from_str(replies[0]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(math["ok"], true);
    assert_eq!(math["gross"]["ratio"], 3.0);
    assert_eq!(math["sizing"]["riskUsd"], 75.0);
    assert_eq!(math["sizing"]["qty"], 15.0);
    assert_eq!(replies[1]["result"]["isError"], true);
    assert!(replies[1]["result"]["content"][0]["text"].as_str().unwrap().contains("invalid symbol"));
}

/// The prompts the Node server (`agentClient/august-mcp.cjs`) answers with,
/// pinned by `tests/mcpSignalProcedure.test.ts` to the same file.
const GOLDEN: &str = include_str!("../../../tests/fixtures/mcpPrompts.golden.json");

/// `tape`, moved so its last 30m bar opened `open_for_ms` ago.
fn tape_ending_now(bars: usize, open_for_ms: i64) -> Value {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    let mut candles = tape(bars);
    for (i, candle) in candles.as_array_mut().unwrap().iter_mut().enumerate() {
        candle["time"] = json!(now - open_for_ms - (bars - 1 - i) as i64 * 1_800_000);
    }
    candles
}

#[test]
fn offline_amt_snapshot_ignores_a_bar_that_is_still_open_and_refuses_an_old_series() {
    let call = |id: u64, setup: Value| {
        json!({
            "jsonrpc": "2.0", "id": id, "method": "tools/call",
            "params": { "name": "august_offline_amt_snapshot", "arguments": { "symbol": "SOLUSDT", "candles": { "setup": setup } } }
        })
    };
    // The last bar opened 3 minutes ago; a wild price in it must not be read.
    let mut open_bar = tape_ending_now(80, 180_000);
    let closed_price = open_bar[78]["close"].as_f64().unwrap();
    open_bar[79]["close"] = json!(closed_price * 5.0);
    open_bar[79]["high"] = json!(closed_price * 5.0);
    let replies = session(&[call(1, open_bar), call(2, tape(80))]);
    let snap: Value = serde_json::from_str(replies[0]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(snap["price"].as_f64(), Some(closed_price), "the open bar is not a close");
    assert_eq!(replies[1]["result"]["isError"], true);
    assert!(replies[1]["result"]["content"][0]["text"].as_str().unwrap().contains("stale"));
}

#[test]
fn offline_amt_snapshot_runs_on_caller_candles_and_names_missing_feeds() {
    let replies = session(&[
        json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "august_offline_amt_snapshot", "arguments": { "symbol": "SOLUSDT", "candles": { "setup": tape_ending_now(80, 1_860_000) } } }
        }),
        json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": { "name": "august_offline_amt_snapshot", "arguments": { "symbol": "SOLUSDT", "consecutive_losses": 3, "candles": { "setup": tape_ending_now(80, 1_860_000) } } }
        }),
        json!({
            "jsonrpc": "2.0", "id": 3, "method": "tools/call",
            "params": { "name": "august_offline_amt_snapshot", "arguments": { "candles": { "setup": tape_ending_now(80, 1_860_000) } } }
        }),
    ]);
    assert_eq!(replies[0]["result"]["isError"], false);
    let snap: Value = serde_json::from_str(replies[0]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(snap["ok"], true);
    assert_eq!(snap["asset"], "SOLUSDT");
    assert_eq!(snap["market_cap_tier"], "large_cap");
    assert_eq!(snap["timeframe_pair"], "30m_setup_15m_trigger");
    for key in [
        "session", "htf_structure", "prior_trend", "va_overlap_pct", "price", "levels", "zone",
        "next_lvn_zone", "next_hvn_level", "event", "vsa_tier", "delta_sign", "effort_result",
        "move_classification", "entry_gate_step1_anomaly", "entry_gate_step2_confirm",
        "distance_from_val_atr", "btc_state", "coin_vs_btc_rs", "btc_dominance_pct",
        "btc_dominance_trend", "total_mcap_trend", "liquidation_imbalance", "streak_state",
        "action", "bias", "missing_feeds", "asof_ms",
    ] {
        assert!(snap.get(key).is_some(), "snapshot lacks {key}: {snap}");
    }
    assert!(snap["btc_dominance_pct"].is_null());
    assert!(snap["btc_dominance_trend"].is_null());
    assert!(snap["total_mcap_trend"].is_null());
    assert!(snap["liquidation_imbalance"].is_null());
    let feeds: Vec<&str> = snap["missing_feeds"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
    for feed in ["btc_dominance_pct", "btc_dominance_trend", "total_mcap_trend", "liquidation_imbalance"] {
        assert!(feeds.contains(&feed), "{feed} in {feeds:?}");
    }

    assert_eq!(replies[1]["result"]["isError"], false);
    let paused: Value = serde_json::from_str(replies[1]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(paused["action"], "PAUSE_TRADING");
    assert_eq!(paused["streak_state"]["consecutive_losses"], 3);

    assert_eq!(replies[2]["result"]["isError"], true, "a symbol is required");
}

#[test]
fn the_prompts_match_the_node_server_word_for_word() {
    let golden: Value = serde_json::from_str(GOLDEN).unwrap();
    let gets = golden["gets"].as_array().unwrap();
    let mut requests = vec![
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18" } }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "prompts/list" }),
    ];
    for (i, g) in gets.iter().enumerate() {
        requests.push(json!({ "jsonrpc": "2.0", "id": 10 + i, "method": "prompts/get", "params": { "name": g["name"], "arguments": g["arguments"] } }));
    }
    let replies = session(&requests);
    assert_eq!(replies.len(), requests.len());

    let instructions: Vec<&str> = replies[0]["result"]["instructions"].as_str().unwrap().lines().collect();
    for line in golden["instructions"].as_array().unwrap() {
        let line = line.as_str().unwrap();
        assert!(instructions.contains(&line), "instructions lack: {line}");
    }
    assert_eq!(replies[1]["result"]["prompts"], golden["prompts"]);
    for (i, g) in gets.iter().enumerate() {
        let reply = &replies[2 + i];
        match g.get("error") {
            Some(error) => {
                assert_eq!(reply["error"]["code"], -32602, "{g}");
                assert_eq!(&reply["error"]["message"], error, "{g}");
            }
            None => assert_eq!(reply["result"]["messages"][0]["content"]["text"], g["text"], "{g}"),
        }
    }
}
