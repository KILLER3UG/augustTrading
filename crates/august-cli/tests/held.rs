//! The live paths through a scripted desk: a HELD commit stays a hold, a
//! refusal is an error, and resources read the desk's own answers.

use std::sync::Mutex;

use serde_json::{json, Value};

use august_cli::mcp::McpServer;
use august_cli::rpc::Desk;

struct Scripted {
    seen: Mutex<Vec<(String, Value)>>,
}

impl Desk for Scripted {
    fn call(&self, method: &str, params: Value, _timeout_ms: u64) -> Result<Value, String> {
        self.seen.lock().unwrap().push((method.into(), params.clone()));
        match (method, params.get("name").and_then(Value::as_str)) {
            ("tools.list", _) => Ok(json!({ "scope": "read", "tools": [ { "name": "get_key_levels", "kind": "read", "description": "Levels.", "parameters": { "type": "object", "properties": { "symbol": { "type": "string" } } } } ] })),
            ("tools.call", Some("emit_signal")) => Ok(json!({ "ok": false, "held": true, "content": "The trader's standing rule: no longs into funding." })),
            ("tools.call", Some("memory_write")) => Ok(json!({ "ok": false, "content": "refused: read-only access" })),
            ("tools.call", Some("setup_base_rate")) => Ok(json!({
                "ok": true,
                "content": json!({
                    "data_quality": { "available": true },
                    "values": { "sample": 9, "win_rate": 55.6 }
                }).to_string()
            })),
            ("tools.call", Some("setup_replay")) => Ok(json!({
                "ok": true,
                "content": json!({ "ok": true, "sampleCount": 3 }).to_string()
            })),
            ("tools.call", Some("inspect_chart_image")) => Ok(json!({ "ok": true, "content": "captured", "image": { "mimeType": "image/png", "data": "QUJD" } })),
            ("tools.call", _) => Ok(json!({ "ok": true, "content": "levels: 100 / 95" })),
            ("status", _) => Ok(json!({ "scope": "read", "user": "trader" })),
            _ => Err("unexpected".into()),
        }
    }
}

fn server() -> McpServer<Scripted> {
    McpServer::new(Scripted { seen: Mutex::new(Vec::new()) }, "mcp-test")
}

fn text(result: &Value) -> &str {
    result["content"][0]["text"].as_str().unwrap()
}

#[test]
fn a_held_commit_is_never_reported_as_done() {
    let s = server();
    let held = s.call_tool("emit_signal", &json!({ "symbol": "BTCUSDT" }));
    assert!(text(&held).starts_with("HELD — emit_signal was NOT committed yet."));
    assert!(text(&held).contains("no longs into funding"));
    let refused = s.call_tool("memory_write", &json!({}));
    assert_eq!(refused["isError"], true);
    let ok = s.call_tool("get_key_levels", &json!({ "symbol": "BTCUSDT" }));
    assert_eq!(ok["isError"], false);
    let seen = s.desk().seen.lock().unwrap();
    assert_eq!(seen[0].1["session"], "mcp-test", "every live call carries the MCP session");
}

#[test]
fn a_chart_picture_arrives_as_mcp_image_content() {
    let seen = server().call_tool("inspect_chart_image", &json!({}));
    assert_eq!(text(&seen), "captured");
    assert_eq!(seen["content"][1], json!({ "type": "image", "data": "QUJD", "mimeType": "image/png" }));
}

#[test]
fn live_tools_are_listed_after_the_helpers_and_resources_read_the_desk() {
    let s = server();
    let reply = s.handle(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })).unwrap();
    let names: Vec<&str> = reply["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names.last(), Some(&"get_key_levels"));
    assert!(reply["result"]["tools"].as_array().unwrap().last().unwrap()["description"].as_str().unwrap().ends_with("[read]"));
    let status = s.handle(&json!({ "jsonrpc": "2.0", "id": 2, "method": "resources/read", "params": { "uri": "august://desk/status" } })).unwrap();
    assert!(status["result"]["contents"][0]["text"].as_str().unwrap().contains("\"scope\": \"read\""));
}

#[test]
fn august_analyze_and_signals_gather_concurrently_with_evidence_summary() {
    let s = server();
    let analyzed = s.call_tool("august_analyze", &json!({ "symbol": "btcusdt", "interval": "4h" }));
    assert_eq!(analyzed["isError"], false);
    let body: Value = serde_json::from_str(text(&analyzed)).unwrap();
    assert_eq!(body["symbol"], "BTCUSDT");
    assert_eq!(body["interval"], "4h");
    assert_eq!(body["summary"]["stepsOk"], 5);
    assert_eq!(body["summary"]["baseRateSamples"], 9);
    assert_eq!(body["summary"]["readyForTradeMath"], true);
    assert_eq!(body["steps"].as_array().unwrap().len(), 5);

    // Several timeframes: structure and zones each, everything else once.
    let several = s.call_tool("august_analyze", &json!({ "symbol": "BTCUSDT", "timeframes": ["15m", "4h", "1h"] }));
    let body: Value = serde_json::from_str(text(&several)).unwrap();
    assert_eq!(body["interval"], "4h,1h,15m");
    assert_eq!(body["summary"]["stepsOk"], 9);
    let read: Vec<&str> = body["steps"].as_array().unwrap().iter().filter(|s| s["name"] == "swing_structure").map(|s| s["interval"].as_str().unwrap()).collect();
    assert_eq!(read, ["4h", "1h", "15m"]);
    assert_eq!(body["structure"]["timeframes"].as_array().unwrap().len(), 3);
    assert_eq!(s.call_tool("august_analyze", &json!({ "symbol": "BTCUSDT", "timeframes": ["7h"] }))["isError"], true);

    // Passing `setup` routes step 5 to `setup_replay` and warns when sample < 5.
    let thin = s.call_tool("august_analyze", &json!({ "symbol": "ETHUSDT", "interval": "1h", "setup": "trend_pullback" }));
    assert_eq!(thin["isError"], false);
    let thin_body: Value = serde_json::from_str(text(&thin)).unwrap();
    assert_eq!(thin_body["summary"]["baseRateTool"], "setup_replay");
    assert_eq!(thin_body["summary"]["baseRateSamples"], 3);
    assert_eq!(thin_body["summary"]["readyForTradeMath"], false);
    assert!(!thin_body["summary"]["warnings"].as_array().unwrap().is_empty());

    let sigs = s.call_tool("august_signals", &json!({}));
    assert_eq!(sigs["isError"], false);
    let sig_body: Value = serde_json::from_str(text(&sigs)).unwrap();
    assert_eq!(sig_body["signals"].as_array().unwrap().len(), 2);
}
