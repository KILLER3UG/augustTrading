//! `august-mcp` — August's desk as an MCP stdio server, native (no Node.js).
//!
//!   claude mcp add august -- "<appData>/agent/august-mcp.exe"
//!
//! Each request runs on its own thread (an `august_ask` can take minutes and
//! must not block a `ping`); replies are written whole, one line each. When
//! the client closes stdin, in-flight requests are answered, then it exits.

use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use august_cli::discovery::DiscoveryEnv;
use august_cli::mcp::McpServer;
use august_cli::rpc::LiveDesk;

fn main() {
    let agent = std::env::var("AUGUST_AGENT_NAME").unwrap_or_else(|_| "mcp client".into());
    let session = format!("mcp-{}-{}", std::process::id(), std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0));
    let server = Arc::new(McpServer::new(LiveDesk::new(DiscoveryEnv::from_process(), agent), session));
    let stdout = Arc::new(Mutex::new(std::io::stdout()));
    let write = |out: &Arc<Mutex<std::io::Stdout>>, msg: &Value| {
        if let Ok(mut handle) = out.lock() {
            let _ = writeln!(handle, "{msg}");
            let _ = handle.flush();
        }
    };
    let mut workers = Vec::new();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim().to_owned();
        if line.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(&line) {
            Ok(msg) => msg,
            Err(_) => {
                write(&stdout, &json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "parse error" } }));
                continue;
            }
        };
        let server = Arc::clone(&server);
        let out = Arc::clone(&stdout);
        workers.push(std::thread::spawn(move || {
            if let Some(reply) = server.handle(&msg) {
                write(&out, &reply);
            }
        }));
        workers.retain(|worker| !worker.is_finished());
    }
    for worker in workers {
        let _ = worker.join();
    }
}
