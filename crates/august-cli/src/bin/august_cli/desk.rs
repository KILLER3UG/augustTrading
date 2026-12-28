//! The commands that ask the running app.

use std::time::Instant;

use serde_json::{json, Value};

use august_cli::discovery::{find_bridge, find_store_root};
use august_cli::rpc::{call_bridge, Desk, DEFAULT_TIMEOUT_MS};
use august_cli::workflows::{self, tool_exit, StepOutcome};
use august_cli::{par_map, DESK_WORKERS};

use super::args::{parse_tool_args, read_json, timeframes};
use super::{print, text, Cli};

/// For calls that only read what the app already knows.
const QUICK_TIMEOUT_MS: u64 = 20_000;

impl Cli {
    pub fn find(&self) -> Result<u8, String> {
        match find_bridge(&self.env) {
            Ok(bridge) => println!("{}  (from {})", bridge.url, bridge.source),
            Err(error) => println!("{error}"),
        }
        if let Some(root) = find_store_root(&self.env) {
            println!("store: {}", root.display());
        }
        Ok(0)
    }

    pub fn status(&self) -> Result<u8, String> {
        print(&self.desk.call("status", self.with_profile(json!({})), QUICK_TIMEOUT_MS)?);
        Ok(0)
    }

    fn with_profile(&self, mut params: Value) -> Value {
        if let Some(profile) = self.args.profile() {
            params["profile"] = json!(profile);
        }
        params
    }

    /// Checks each step between here and the app, and says which one fails.
    pub fn doctor(&self) -> Result<u8, String> {
        let bridge = find_bridge(&self.env);
        let started = Instant::now();
        let status = match &bridge {
            Ok(bridge) => call_bridge(bridge, "status", json!({}), &self.agent, 10_000).map_err(Some),
            Err(_) => Err(None),
        };
        let latency = started.elapsed().as_millis() as u64;
        let (config, url) = match &bridge {
            Ok(bridge) => (json!(bridge.source), json!(bridge.url)),
            Err(error) => (json!({ "error": error }), Value::Null),
        };
        let report = json!({
            "config": config,
            "url": url,
            "reachable": status.is_ok(),
            "latencyMs": status.is_ok().then_some(latency),
            "scope": status.as_ref().map(|s| s["scope"].clone()).unwrap_or(Value::Null),
            "error": status.as_ref().err(),
            "storeRoot": find_store_root(&self.env).map(|path| path.display().to_string()),
        });
        if self.as_json {
            print(&report);
        } else {
            print_doctor(&report);
        }
        Ok(if status.is_ok() { 0 } else { 1 })
    }

    pub fn tools(&self) -> Result<u8, String> {
        let listed = self.desk.call("tools.list", json!({}), QUICK_TIMEOUT_MS)?;
        let tools = listed["tools"].as_array().cloned().unwrap_or_default();
        let scope = listed["scope"].as_str().unwrap_or("?");
        if let Some(name) = self.args.word(1) {
            let found = tools.iter().find(|tool| tool["name"].as_str() == Some(name));
            print(found.ok_or_else(|| format!("no tool \"{name}\" under \"{scope}\" access"))?);
        } else if self.as_json {
            print(&listed);
        } else {
            println!("{} desk tools under \"{scope}\" access:", tools.len());
            for tool in &tools {
                let sentence = text(tool, "description").split(". ").next().unwrap_or("");
                let short: String = sentence.chars().take(110).collect();
                println!("  {:<28} {:<8} {short}", text(tool, "name"), text(tool, "kind"));
            }
        }
        Ok(0)
    }

    pub fn tool_params(&self, name: &str, arguments: &Value) -> Value {
        self.with_profile(json!({ "name": name, "arguments": arguments, "session": self.session }))
    }

    pub fn call(&self) -> Result<u8, String> {
        let name = self.args.word(1).ok_or("call needs a tool name")?;
        // With no arguments given this is an empty object.
        let mut arguments = parse_tool_args(&self.args.positional[2..])?;
        if let (Some(symbol), Some(map)) = (self.args.flag("symbol"), arguments.as_object_mut()) {
            map.entry("symbol").or_insert_with(|| json!(symbol));
        }
        let read = self.desk.call("tools.call", self.tool_params(name, &arguments), DEFAULT_TIMEOUT_MS)?;
        let code = tool_exit(&read);
        let content = text(&read, "content");
        if self.as_json {
            print(&read);
        } else if code == 2 {
            println!("HELD — not committed yet. Read this, then call again to commit.\n\n{content}");
        } else {
            println!("{content}");
        }
        Ok(code)
    }

    /// Several calls from a file. One that fails does not stop the others. The exit code is the worst.
    pub fn batch(&self) -> Result<u8, String> {
        let calls = read_json(self.args.word(1).ok_or("batch needs a file (or - for stdin)")?)?;
        let calls = calls.as_array().ok_or("batch: expected a JSON array of {\"name\", \"arguments\"}")?;
        let calls: Vec<(&str, Value)> = calls
            .iter()
            .enumerate()
            .map(|(index, entry)| {
                let name = entry.get("name").or_else(|| entry.get("tool")).and_then(Value::as_str);
                let arguments = entry.get("arguments").or_else(|| entry.get("args")).cloned();
                let name = name.ok_or_else(|| format!("batch[{index}]: missing \"name\""))?;
                Ok((name, arguments.unwrap_or_else(|| json!({}))))
            })
            .collect::<Result<_, String>>()?;
        let workers = if self.args.has("parallel") && calls.len() > 1 {
            // One clear error now, and not the same one from every call.
            find_bridge(&self.env)?;
            DESK_WORKERS
        } else {
            1
        };
        let results = par_map(&calls, workers, |(name, arguments)| {
            let read = self
                .desk
                .call("tools.call", self.tool_params(name, arguments), DEFAULT_TIMEOUT_MS)
                .unwrap_or_else(|error| json!({ "ok": false, "content": error }));
            let code = tool_exit(&read);
            (code, json!({ "name": name, "ok": code == 0, "held": code == 2, "result": read }))
        });
        let crashed = || {
            let result = json!({ "ok": false, "content": "worker panicked" });
            (1, json!({ "ok": false, "held": false, "result": result }))
        };
        let (codes, answers): (Vec<u8>, Vec<Value>) =
            results.into_iter().map(|result| result.unwrap_or_else(crashed)).unzip();
        print(&Value::Array(answers));
        Ok(codes.into_iter().max().unwrap_or(0))
    }

    pub fn analyze(&self) -> Result<u8, String> {
        let symbol = self.args.symbol();
        let symbol = symbol.ok_or("analyze needs a symbol (e.g. august-cli analyze BTCUSDT --interval 4h)")?;
        let symbol = symbol.trim().to_ascii_uppercase();
        let tfs = timeframes(&self.args, "1h")?;
        let interval = tfs.join(",");
        // One clear error now, and not the same one from every step.
        find_bridge(&self.env)?;
        let setup = self.args.flag("setup");
        let (steps, summary, worst) =
            workflows::run_analyze(&self.desk, &symbol, &tfs, setup, &self.session, DEFAULT_TIMEOUT_MS);
        if self.as_json {
            let mut out = json!({
                "symbol": symbol,
                "interval": interval,
                "session": self.session,
                "summary": summary.to_json(),
                "steps": steps.iter().map(StepOutcome::to_json).collect::<Vec<_>>(),
            });
            if tfs.len() > 1 {
                out["structure"] = workflows::timeframe_reads(&steps);
            }
            print(&out);
        } else {
            println!("{}", summary.format_header(&symbol, &interval, &self.session));
            for line in workflows::timeframe_lines(&steps) {
                println!("{line}");
            }
            for step in &steps {
                println!("\n{}", step_block(&step.label(), step));
            }
        }
        Ok(worst)
    }

    pub fn signals(&self) -> Result<u8, String> {
        find_bridge(&self.env)?;
        let profile = self.args.profile();
        let (steps, worst) = workflows::run_signals_for_profile(
            &self.desk,
            &self.session,
            DEFAULT_TIMEOUT_MS,
            profile.as_deref(),
        );
        if self.as_json {
            let signals: Vec<Value> = steps.iter().map(StepOutcome::to_json).collect();
            print(&json!({ "session": self.session, "signals": signals }));
        } else {
            for step in &steps {
                println!("{}\n", step_block(&step.name, step));
            }
        }
        Ok(worst)
    }

    /// One message to August's own model.
    pub fn ask(&self) -> Result<u8, String> {
        let message = self.args.positional[1..].join(" ").trim().to_owned();
        if message.is_empty() {
            return Err("ask needs a message".into());
        }
        let mut params = json!({ "message": message });
        for key in ["chat", "bot"] {
            if let Some(value) = self.args.flag(key) {
                params[key] = json!(value);
            }
        }
        for (flag, key) in [("new-chat", "newChat"), ("full-analysis", "fullAnalysis")] {
            if self.args.has(flag) {
                params[key] = json!(true);
            }
        }
        let timeout = self.args.flag("timeout-ms").and_then(|t| t.parse::<u64>().ok());
        if let Some(ms) = timeout {
            params["timeoutMs"] = json!(ms);
        }
        // Longer than the app's own limit, so that the app can still answer "pending".
        let read = self.desk.call("desk.ask", params, timeout.map_or(DEFAULT_TIMEOUT_MS, |ms| ms + 30_000))?;
        if self.as_json {
            print(&read);
        } else if read["pending"] == json!(true) {
            let thread = read["sessionId"].as_str().unwrap_or("?");
            println!("August is still working (thread {thread}). Run: august-cli read");
        } else {
            println!("{}", text(&read, "reply"));
        }
        Ok(if read["error"].is_null() { 0 } else { 1 })
    }

    /// The last messages of a chat.
    pub fn read(&self) -> Result<u8, String> {
        let last = self.args.word(1).and_then(|n| n.parse::<u64>().ok()).unwrap_or(10);
        let mut params = json!({ "last": last });
        if let Some(id) = self.args.flag("session-id") {
            params["sessionId"] = json!(id);
        }
        let read = self.desk.call("desk.read", params, QUICK_TIMEOUT_MS)?;
        if self.as_json {
            print(&read);
            return Ok(0);
        }
        for entry in read["entries"].as_array().into_iter().flatten() {
            let notice = if entry["notice"] == json!(true) { " (notice)" } else { "" };
            println!("── {}{notice}\n{}\n", entry["role"].as_str().unwrap_or("?"), text(entry, "text"));
        }
        Ok(0)
    }
}

fn step_block(label: &str, step: &StepOutcome) -> String {
    let tag = if step.code == 0 { "OK" } else { "ERR" };
    format!("=== {label} [{tag}] ===\n{}", text(&step.result, "content"))
}

fn print_doctor(report: &Value) {
    let line = |ok: bool, name: &str, detail: &str| {
        println!("{} {name:<10} {detail}", if ok { "OK  " } else { "FAIL" });
    };
    let config = &report["config"];
    line(config.is_string(), "config", config.as_str().unwrap_or(text(config, "error")));

    let detail = match (&report["latencyMs"], report["error"].as_str()) {
        (Value::Null, None) => String::new(),
        (Value::Null, Some(error)) => format!(" · {error}"),
        (latency, _) => format!(" · {latency} ms"),
    };
    let url = report["url"].as_str().unwrap_or("-");
    line(report["reachable"] == json!(true), "bridge", &format!("{url}{detail}"));

    line(report["scope"].is_string(), "scope", report["scope"].as_str().unwrap_or("unknown"));

    let store = report["storeRoot"].as_str();
    line(store.is_some(), "store", store.unwrap_or("not found (offline store reads need AUGUST_STORE_DIR)"));
}
