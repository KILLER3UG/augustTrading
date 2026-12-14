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
fn live_tools_are_listed_after_the_helpers_and_resources_read_the_desk() {
    let s = server();
    let reply = s.handle(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })).unwrap();
    let names: Vec<&str> = reply["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names.last(), Some(&"get_key_levels"));
    assert!(reply["result"]["tools"].as_array().unwrap().last().unwrap()["description"].as_str().unwrap().ends_with("[read]"));
    let status = s.handle(&json!({ "jsonrpc": "2.0", "id": 2, "method": "resources/read", "params": { "uri": "august://desk/status" } })).unwrap();
    assert!(status["result"]["contents"][0]["text"].as_str().unwrap().contains("\"scope\": \"read\""));
}
