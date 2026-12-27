//! `august-cli` — August's desk from a shell, native (no Node.js).
//!
//! Live (the desktop app open, Agent access on):
//!   status | where | doctor | tools [name] | call <tool> [json|k=v…]
//!   batch <file.json|-> [--parallel]
//!   analyze <SYMBOL> [--interval 1h | --tf 4h,1h,15m] [--setup <kind>]   (setup replays the shortest tf)
//!   signals | ask "<message>" | read [n]
//! Headless public market (the app may be closed, no API key):
//!   market <SYMBOL> [--interval 1h] [--bars 200] [--out file.json]
//!   derivatives <SYMBOL>                 funding, open interest, crowding, Bybit and OKX
//!   scan <SYM,SYM,…> [--interval 1h] [--setup <kind>]
//!   watch <SYMBOL> --above <p> | --below <p> [--close] [--interval 15m] [--every <s>] [--timeout-min <n>]
//!                                        waits; exit 0 met, 3 not met in time; places no order
//! Offline (the app may be closed):
//!   quant replay (--candles <f> | --live --symbol <SYM>) --setup <kind>
//!   quant indicators (--candles <f> | --live --symbol <SYM>)
//!   quant structure (--candles <f> | --live --symbol <SYM> [--interval 1h | --tf 4h,1h,15m])
//!   quant csv-import <fills.csv> | quant resolve-signal --input <f> | quant csmf-gate --input <f|->
//!   quant amt-snapshot --symbol <SYM> [--tf-setup 30m] [--tf-trigger 15m]
//!                       [--streak-wins n] [--streak-losses n] [--json]
//!   quant trade-math --entry <p> --stop <p> --tp <p[,p…]> [--direction Long|Short]
//!                    [--equity <n>] [--risk-pct <n>] [--risk-usd <n>] [--leverage <n>]
//!                    [--candles <f> | --live --symbol <SYM>]
//!   store list [prefix] | store read <key>   (credential keys are refused)
//!
//! Flags: --json, --agent <name>, --session <id>, --symbol <SYM>,
//! --session-id <id>, --timeout-ms <n>. Exit 0 ok, 1 error or refusal,
//! 2 a HELD commit, 3 a watch that ran out of time.

use std::io::Read;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use august_cli::amt_snapshot;
use august_cli::csmf_gate;
use august_cli::discovery::{find_bridge, find_store_root, DiscoveryEnv};
use august_cli::headless;
use august_cli::offline;
use august_cli::rpc::{call_bridge, LiveDesk, DEFAULT_TIMEOUT_MS};
use august_cli::workflows;
use august_cli::{par_map, DESK_WORKERS};

const USAGE: &str = "usage: august-cli <status|where|doctor|tools [name]|call <tool> [json|key=value…]|batch <file|-> [--parallel]|analyze <SYMBOL> [--interval 1h|--tf 4h,1h,15m] [--setup kind]|signals|ask \"<message>\" [--chat id|--bot name|--new-chat] [--full-analysis]|read [n] [--session-id id]>\n       august-cli market <SYMBOL> [--interval 1h] [--bars 200] [--out file.json]\n       august-cli derivatives <SYMBOL>\n       august-cli scan <SYM,SYM,…> [--interval 1h] [--setup kind]\n       august-cli watch <SYMBOL> --above p|--below p [--close] [--interval 15m] [--every s] [--timeout-min n]\n       august-cli quant <replay (--candles f|--live --symbol SYM) --setup kind|csv-import f|indicators (--candles f|--live --symbol SYM)|structure (--candles f|--live --symbol SYM [--tf 4h,1h])|resolve-signal --input f|csmf-gate --input f|trade-math --entry p --stop p --tp p[,p…]|amt-snapshot --symbol SYM [--tf-setup 30m] [--tf-trigger 15m] [--streak-wins n] [--streak-losses n]>\n       august-cli store <list [prefix]|read key>\nflags: --json --parallel --live --agent name --session id --symbol SYM --interval tf --bars n --out file --session-id id --timeout-ms n --tf-setup tf --tf-trigger tf --streak-wins n --streak-losses n";

struct Args {
    positional: Vec<String>,
    flags: Map<String, Value>,
}

impl Args {
    fn parse(raw: Vec<String>) -> Self {
        const VALUED: [&str; 33] = [
            "agent", "session", "symbol", "session-id", "timeout-ms", "candles", "setup", "input",
            "interval", "direction", "csv", "file", "entry", "stop", "tp", "equity", "risk-pct",
            "risk-usd", "leverage", "bars", "out", "tf-setup", "tf-trigger", "streak-wins",
            "streak-losses", "chat", "bot", "tf", "above", "below", "every", "timeout-min",
            "profile",
        ];
        let mut positional = Vec::new();
        let mut flags = Map::new();
        let mut iter = raw.into_iter();
        while let Some(arg) = iter.next() {
            match arg.strip_prefix("--") {
                Some(name) if VALUED.contains(&name) => {
                    flags.insert(name.into(), json!(iter.next().unwrap_or_default()));
                }
                Some(name) if !name.is_empty() => {
                    flags.insert(name.into(), json!(true));
                }
                _ => positional.push(arg),
            }
        }
        Self { positional, flags }
    }

    fn flag(&self, name: &str) -> Option<&str> {
        self.flags.get(name).and_then(Value::as_str).filter(|v| !v.is_empty())
    }

    fn json(&self) -> bool {
        self.flags.contains_key("json")
    }

    fn has(&self, name: &str) -> bool {
        self.flags.contains_key(name)
    }

    fn flag_f64(&self, name: &str) -> Result<Option<f64>, String> {
        match self.flag(name) {
            None => Ok(None),
            Some(raw) => raw
                .parse::<f64>()
                .map(Some)
                .map_err(|_| format!("--{name} expects a number (got \"{raw}\")")),
        }
    }

    fn flag_usize(&self, name: &str) -> Result<Option<usize>, String> {
        match self.flag(name) {
            None => Ok(None),
            Some(raw) => raw
                .parse::<usize>()
                .map(Some)
                .map_err(|_| format!("--{name} expects a positive integer (got \"{raw}\")")),
        }
    }

    fn flag_u32(&self, name: &str) -> Result<Option<u32>, String> {
        match self.flag(name) {
            None => Ok(None),
            Some(raw) => raw
                .parse::<u32>()
                .map(Some)
                .map_err(|_| format!("--{name} expects a non-negative integer (got \"{raw}\")")),
        }
    }
}

/// The timeframes of `--tf`, or the one of `--interval`.
fn timeframes(args: &Args, default: &str) -> Result<Vec<String>, String> {
    match (args.flag("tf"), args.flag("interval")) {
        (Some(_), Some(_)) => Err("give --tf or --interval, not both".into()),
        (Some(list), None) => headless::timeframes(list),
        (None, one) => Ok(vec![one.unwrap_or(default).to_owned()]),
    }
}

/// Resolve candles from `--candles <file.json>` or `--live --symbol <SYM>`.
fn load_candles(args: &Args, default_bars: usize, required_hint: &str) -> Result<Value, String> {
    if let Some(path) = args.flag("candles") {
        return read_json(path);
    }
    if args.has("live") {
        let symbol = args
            .flag("symbol")
            .ok_or("--live needs --symbol <SYM> (e.g. --live --symbol BTCUSDT)")?;
        let interval = args.flag("interval").unwrap_or("1h");
        let bars = args.flag_usize("bars")?.unwrap_or(default_bars);
        let fetched = offline::market(symbol, interval, bars)?;
        return fetched
            .get("candles")
            .cloned()
            .ok_or_else(|| "live market fetch returned no candles".into());
    }
    Err(required_hint.into())
}

fn print(value: &Value) {
    match value {
        Value::String(text) => println!("{text}"),
        other => println!("{}", serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string())),
    }
}

fn read_input(path: &str) -> Result<String, String> {
    if path == "-" {
        let mut text = String::new();
        std::io::stdin().read_to_string(&mut text).map_err(|e| e.to_string())?;
        return Ok(text);
    }
    std::fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))
}

fn read_json(path: &str) -> Result<Value, String> {
    serde_json::from_str(&read_input(path)?).map_err(|e| format!("{path}: not JSON ({e})"))
}

/// One JSON object, or key=value pairs (values parsed as JSON when they parse).
fn parse_tool_args(parts: &[String]) -> Result<Value, String> {
    if parts.len() == 1 && parts[0].trim_start().starts_with('{') {
        return serde_json::from_str(&parts[0]).map_err(|e| format!("arguments: {e}"));
    }
    let mut out = Map::new();
    for part in parts {
        let (key, raw) = part.split_once('=').filter(|(k, _)| !k.is_empty())
            .ok_or_else(|| format!("argument \"{part}\" is not key=value (or pass one JSON object)"))?;
        out.insert(key.into(), serde_json::from_str(raw).unwrap_or_else(|_| json!(raw)));
    }
    Ok(Value::Object(out))
}

struct Live {
    env: DiscoveryEnv,
    agent: String,
}

impl Live {
    fn call(&self, method: &str, params: Value, timeout_ms: u64) -> Result<Value, String> {
        let bridge = find_bridge(&self.env)?;
        call_bridge(&bridge, method, params, &self.agent, timeout_ms)
    }
}

/// A tool call's exit code: 2 for HELD, 1 for a refusal or failure.
fn tool_exit(read: &Value) -> u8 {
    if read.get("held").and_then(Value::as_bool) == Some(true) {
        2
    } else if read.get("ok").and_then(Value::as_bool) != Some(true) {
        1
    } else {
        0
    }
}

fn run(args: Args) -> Result<u8, String> {
    let env = DiscoveryEnv::from_process();
    let agent = args.flag("agent").map(str::to_owned)
        .or_else(|| std::env::var("AUGUST_AGENT_NAME").ok())
        .unwrap_or_else(|| "august-cli".into());
    let session = args.flag("session").map(str::to_owned)
        .or_else(|| std::env::var("AUGUST_SESSION").ok())
        .unwrap_or_else(|| "cli".into());
    let live = Live { env: env.clone(), agent };
    let as_json = args.json();
    let pos = &args.positional;
    let cmd = pos.first().map(String::as_str).unwrap_or("");
    match cmd {
        "where" => {
            match find_bridge(&env) {
                Ok(bridge) => println!("{}  (from {})", bridge.url, bridge.source),
                Err(error) => println!("{error}"),
            }
            if let Some(root) = find_store_root(&env) {
                println!("store: {}", root.display());
            }
            Ok(0)
        }
        "status" => {
            let mut params = json!({});
            if let Some(p) = args.flag("profile").map(str::to_owned).or_else(|| std::env::var("AUGUST_PROFILE").ok().filter(|s| !s.trim().is_empty())) {
                params["profile"] = json!(p.trim());
            }
            print(&live.call("status", params, 20_000)?);
            Ok(0)
        }
        "doctor" => {
            let bridge = find_bridge(&env);
            let started = Instant::now();
            let status = bridge.as_ref().ok().map(|b| call_bridge(b, "status", json!({}), &live.agent, 10_000));
            let latency = started.elapsed().as_millis() as u64;
            let reachable = matches!(status, Some(Ok(_)));
            let scope = status.as_ref().and_then(|s| s.as_ref().ok()).and_then(|s| s.get("scope").cloned()).unwrap_or(Value::Null);
            let report = json!({
                "config": bridge.as_ref().map(|b| json!(b.source)).unwrap_or_else(|e| json!({ "error": e })),
                "url": bridge.as_ref().map(|b| json!(b.url)).unwrap_or(Value::Null),
                "reachable": reachable,
                "latencyMs": if reachable { json!(latency) } else { Value::Null },
                "scope": scope,
                "error": status.and_then(Result::err),
                "storeRoot": find_store_root(&env).map(|p| p.display().to_string()),
            });
            if as_json {
                print(&report);
            } else {
                let mark = |ok: bool| if ok { "OK  " } else { "FAIL" };
                println!("{} config     {}", mark(bridge.is_ok()), report["config"].as_str().unwrap_or_else(|| report["config"]["error"].as_str().unwrap_or("")));
                println!("{} bridge     {}{}", mark(reachable), report["url"].as_str().unwrap_or("-"),
                    if reachable { format!(" · {latency} ms") } else { report["error"].as_str().map(|e| format!(" · {e}")).unwrap_or_default() });
                println!("{} scope      {}", mark(scope.is_string()), scope.as_str().unwrap_or("unknown"));
                println!("{} store      {}", mark(report["storeRoot"].is_string()), report["storeRoot"].as_str().unwrap_or("not found (offline store reads need AUGUST_STORE_DIR)"));
            }
            Ok(if reachable { 0 } else { 1 })
        }
        "tools" => {
            let listed = live.call("tools.list", json!({}), 20_000)?;
            let tools = listed.get("tools").and_then(Value::as_array).cloned().unwrap_or_default();
            let scope = listed.get("scope").and_then(Value::as_str).unwrap_or("?");
            if let Some(name) = pos.get(1) {
                let found = tools.iter().find(|t| t.get("name").and_then(Value::as_str) == Some(name.as_str()))
                    .ok_or_else(|| format!("no tool \"{name}\" under \"{scope}\" access"))?;
                print(found);
                return Ok(0);
            }
            if as_json {
                print(&listed);
                return Ok(0);
            }
            println!("{} desk tools under \"{scope}\" access:", tools.len());
            for t in &tools {
                let first = t.get("description").and_then(Value::as_str).unwrap_or("").split(". ").next().unwrap_or("");
                println!("  {:<28} {:<8} {}", t.get("name").and_then(Value::as_str).unwrap_or(""),
                    t.get("kind").and_then(Value::as_str).unwrap_or(""), first.chars().take(110).collect::<String>());
            }
            Ok(0)
        }
        "call" => {
            let name = pos.get(1).ok_or("call needs a tool name")?;
            let mut arguments = if pos.len() > 2 { parse_tool_args(&pos[2..])? } else { json!({}) };
            if let (Some(symbol), Some(map)) = (args.flag("symbol"), arguments.as_object_mut()) {
                map.entry("symbol").or_insert_with(|| json!(symbol));
            }
            let mut params = json!({ "name": name, "arguments": arguments, "session": session });
            if let Some(p) = args.flag("profile").map(str::to_owned).or_else(|| std::env::var("AUGUST_PROFILE").ok().filter(|s| !s.trim().is_empty())) {
                params["profile"] = json!(p.trim());
            }
            let read = live.call("tools.call", params, DEFAULT_TIMEOUT_MS)?;
            let code = tool_exit(&read);
            if as_json {
                print(&read);
            } else {
                let content = read.get("content").and_then(Value::as_str).unwrap_or("");
                if code == 2 {
                    println!("HELD — not committed yet. Read this, then call again to commit.\n\n{content}");
                } else {
                    println!("{content}");
                }
            }
            Ok(code)
        }
        "batch" => {
            let source = pos.get(1).ok_or("batch needs a file (or - for stdin)")?;
            let calls = read_json(source)?;
            let calls = calls.as_array().ok_or("batch: expected a JSON array of {\"name\", \"arguments\"}")?;
            let parallel = args.has("parallel");
            let specs: Vec<(String, Value)> = calls
                .iter()
                .enumerate()
                .map(|(index, entry)| {
                    let name = entry.get("name").or_else(|| entry.get("tool")).and_then(Value::as_str)
                        .ok_or_else(|| format!("batch[{index}]: missing \"name\""))?
                        .to_owned();
                    let arguments = entry.get("arguments").or_else(|| entry.get("args")).cloned().unwrap_or_else(|| json!({}));
                    Ok((name, arguments))
                })
                .collect::<Result<_, String>>()?;
            let batch_profile = args.flag("profile").map(str::to_owned)
                .or_else(|| std::env::var("AUGUST_PROFILE").ok().filter(|s| !s.trim().is_empty()));
            let results: Vec<(u8, Value)> = if parallel && specs.len() > 1 {
                let bridge = find_bridge(&env)?;
                par_map(&specs, DESK_WORKERS, |(name, arguments)| {
                    let mut params = json!({ "name": name, "arguments": arguments, "session": session });
                    if let Some(ref p) = batch_profile {
                        params["profile"] = json!(p.trim());
                    }
                    let read = call_bridge(
                        &bridge,
                        "tools.call",
                        params,
                        &live.agent,
                        DEFAULT_TIMEOUT_MS,
                    )
                    .unwrap_or_else(|error| json!({ "ok": false, "content": error }));
                    let code = tool_exit(&read);
                    (code, json!({ "name": name, "ok": code == 0, "held": code == 2, "result": read }))
                })
                .into_iter()
                .map(|r| r.unwrap_or_else(|| (1, json!({ "ok": false, "held": false, "result": { "ok": false, "content": "worker panicked" } }))))
                .collect()
            } else {
                specs
                    .iter()
                    .map(|(name, arguments)| {
                        let mut params = json!({ "name": name, "arguments": arguments, "session": session });
                        if let Some(ref p) = batch_profile {
                            params["profile"] = json!(p.trim());
                        }
                        let read = live.call("tools.call", params, DEFAULT_TIMEOUT_MS)
                            .unwrap_or_else(|error| json!({ "ok": false, "content": error }));
                        let code = tool_exit(&read);
                        (code, json!({ "name": name, "ok": code == 0, "held": code == 2, "result": read }))
                    })
                    .collect()
            };
            let worst = results.iter().map(|(c, _)| *c).max().unwrap_or(0);
            let out: Vec<Value> = results.into_iter().map(|(_, v)| v).collect();
            print(&Value::Array(out));
            Ok(worst)
        }
        "analyze" => {
            let symbol = pos.get(1).map(String::as_str).or_else(|| args.flag("symbol"))
                .ok_or("analyze needs a symbol (e.g. august-cli analyze BTCUSDT --interval 4h)")?
                .trim()
                .to_ascii_uppercase();
            let tfs = timeframes(&args, "1h")?;
            let interval = tfs.join(",");
            let setup = args.flag("setup");
            // Verify bridge exists up front for a crisp error before spawning workers.
            let _ = find_bridge(&env)?;
            let desk = LiveDesk::new(env.clone(), live.agent.clone());
            let (results, summary, worst) =
                workflows::run_analyze(&desk, &symbol, &tfs, setup, &session, DEFAULT_TIMEOUT_MS);
            if as_json {
                let items: Vec<Value> = results.iter().map(|s| s.to_json()).collect();
                let mut out = json!({
                    "symbol": symbol,
                    "interval": interval,
                    "session": session,
                    "summary": summary.to_json(),
                    "steps": items,
                });
                if tfs.len() > 1 {
                    out["structure"] = workflows::timeframe_reads(&results);
                }
                print(&out);
            } else {
                println!("{}", summary.format_header(&symbol, &interval, &session));
                for line in workflows::timeframe_lines(&results) {
                    println!("{line}");
                }
                for step in results {
                    let tag = if step.code == 0 { "OK" } else { "ERR" };
                    let content = step.result.get("content").and_then(Value::as_str).unwrap_or("");
                    println!("\n=== {} [{tag}] ===\n{content}", step.label());
                }
            }
            Ok(worst)
        }
        "signals" => {
            let _ = find_bridge(&env)?;
            let desk = LiveDesk::new(env.clone(), live.agent.clone());
            let sig_profile = args.flag("profile").map(str::to_owned)
                .or_else(|| std::env::var("AUGUST_PROFILE").ok().filter(|s| !s.trim().is_empty()));
            let (results, worst) = workflows::run_signals_for_profile(&desk, &session, DEFAULT_TIMEOUT_MS, sig_profile.as_deref());
            if as_json {
                let items: Vec<Value> = results.iter().map(|s| s.to_json()).collect();
                print(&json!({ "session": session, "signals": items }));
            } else {
                for step in results {
                    let tag = if step.code == 0 { "OK" } else { "ERR" };
                    let content = step.result.get("content").and_then(Value::as_str).unwrap_or("");
                    println!("=== {} [{tag}] ===\n{content}\n", step.name);
                }
            }
            Ok(worst)
        }
        "market" => {
            let symbol = pos.get(1).map(String::as_str).or_else(|| args.flag("symbol"))
                .ok_or("market needs a symbol (e.g. august-cli market BTCUSDT --interval 1h --bars 200)")?;
            let interval = args.flag("interval").unwrap_or("1h");
            let bars = args.flag_usize("bars")?.unwrap_or(200);
            let read = offline::market(symbol, interval, bars)?;
            if let Some(out_path) = args.flag("out") {
                let candles = read.get("candles").ok_or("market: missing candles")?;
                let text = serde_json::to_string(candles).map_err(|e| e.to_string())?;
                std::fs::write(out_path, text).map_err(|e| format!("{out_path}: {e}"))?;
                if as_json {
                    let mut summary = read.clone();
                    if let Some(map) = summary.as_object_mut() {
                        map.remove("candles");
                        map.insert("writtenTo".into(), json!(out_path));
                    }
                    print(&summary);
                } else {
                    println!(
                        "{} ({}) · {} bars · close={} · mark={} · funding={} · saved candles → {}",
                        read["symbol"].as_str().unwrap_or(symbol),
                        read["interval"].as_str().unwrap_or(interval),
                        read["bars"],
                        read["lastClose"],
                        read["markPrice"],
                        read["lastFundingRate"],
                        out_path
                    );
                }
            } else if as_json {
                print(&read);
            } else {
                println!(
                    "{} ({}) · {} bars · source={}\n  lastClose:       {}\n  markPrice:       {}\n  indexPrice:      {}\n  lastFundingRate: {}",
                    read["symbol"].as_str().unwrap_or(symbol),
                    read["interval"].as_str().unwrap_or(interval),
                    read["bars"],
                    read["source"].as_str().unwrap_or("public"),
                    read["lastClose"],
                    read["markPrice"],
                    read["indexPrice"],
                    read["lastFundingRate"],
                );
            }
            Ok(0)
        }
        "derivatives" => {
            let symbol = pos.get(1).map(String::as_str).or_else(|| args.flag("symbol"))
                .ok_or("derivatives needs a symbol (e.g. august-cli derivatives BTCUSDT)")?;
            print(&august_runtime::market_fetch::fetch_public_derivatives_blocking(symbol, true)?);
            Ok(0)
        }
        "scan" => {
            let list = headless::symbols(&pos[1..].join(","))?;
            let read = headless::scan(&list, args.flag("interval").unwrap_or("1h"), args.flag("setup"))?;
            print(&if as_json { read.clone() } else { json!(headless::scan_table(&read)) });
            Ok(if read["ok"] == json!(true) { 0 } else { 1 })
        }
        "watch" => {
            let symbol = pos.get(1).map(String::as_str).or_else(|| args.flag("symbol"))
                .ok_or("watch needs a symbol (e.g. august-cli watch BTCUSDT --above 70000)")?;
            let price = |name: &str| match args.flag_f64(name)? {
                Some(p) if !(p.is_finite() && p > 0.0) => Err(format!("--{name} expects a price above 0")),
                p => Ok(p),
            };
            let (above, below) = (price("above")?, price("below")?);
            if above.is_none() && below.is_none() {
                return Err("watch needs --above <price> or --below <price>".into());
            }
            if args.has("interval") && !args.has("close") {
                return Err("--interval sets which candle must close: add --close, or drop it to watch for a touch".into());
            }
            let close_on = args.has("close").then(|| args.flag("interval").unwrap_or("15m"));
            let close_on = close_on.map(august_runtime::market_fetch::validate_interval).transpose()?.map(str::to_owned);
            let watch = headless::Watch {
                symbol: august_runtime::market_fetch::validate_symbol(symbol)?,
                above,
                below,
                close_on,
                every: Duration::from_secs(args.flag_u32("every")?.unwrap_or(15).max(5).into()),
                timeout: Duration::from_secs(60 * u64::from(args.flag_u32("timeout-min")?.unwrap_or(60))),
            };
            let read = headless::watch(&watch)?;
            print(&read);
            Ok(if read["met"] == json!(true) { 0 } else { 3 })
        }
        "ask" => {
            let message = pos[1..].join(" ").trim().to_owned();
            if message.is_empty() {
                return Err("ask needs a message".into());
            }
            let mut params = json!({ "message": message });
            for key in ["chat", "bot"] {
                if let Some(v) = args.flag(key) {
                    params[key] = json!(v);
                }
            }
            for (flag, key) in [("new-chat", "newChat"), ("full-analysis", "fullAnalysis")] {
                if args.has(flag) {
                    params[key] = json!(true);
                }
            }
            let timeout = args.flag("timeout-ms").and_then(|t| t.parse::<u64>().ok());
            if let Some(ms) = timeout {
                params["timeoutMs"] = json!(ms);
            }
            let read = live.call("desk.ask", params, timeout.map(|ms| ms + 30_000).unwrap_or(DEFAULT_TIMEOUT_MS))?;
            if as_json {
                print(&read);
            } else if read.get("pending").and_then(Value::as_bool) == Some(true) {
                println!("August is still working (thread {}). Run: august-cli read", read.get("sessionId").and_then(Value::as_str).unwrap_or("?"));
            } else {
                println!("{}", read.get("reply").and_then(Value::as_str).unwrap_or(""));
            }
            Ok(if read.get("error").is_some_and(|e| !e.is_null()) { 1 } else { 0 })
        }
        "read" => {
            let mut params = json!({ "last": pos.get(1).and_then(|n| n.parse::<u64>().ok()).unwrap_or(10) });
            if let Some(id) = args.flag("session-id") {
                params["sessionId"] = json!(id);
            }
            let read = live.call("desk.read", params, 20_000)?;
            if as_json {
                print(&read);
            } else {
                for entry in read.get("entries").and_then(Value::as_array).into_iter().flatten() {
                    let notice = if entry.get("notice").and_then(Value::as_bool) == Some(true) { " (notice)" } else { "" };
                    println!("── {}{notice}\n{}\n", entry.get("role").and_then(Value::as_str).unwrap_or("?"), entry.get("text").and_then(Value::as_str).unwrap_or(""));
                }
            }
            Ok(0)
        }
        "quant" => {
            let sub = pos.get(1).map(String::as_str).unwrap_or("");
            let read = match sub {
                "replay" => offline::replay(
                    load_candles(&args, 400, "replay needs --candles <file.json> (or --live --symbol <SYM>)")?,
                    args.flag("setup").ok_or("replay needs --setup <kind>")?,
                    args.flag("symbol").unwrap_or("BTCUSDT"),
                    args.flag("interval").unwrap_or("1h"),
                    args.flag("direction"),
                )?,
                "csv-import" => offline::csv_import(&read_input(pos.get(2).map(String::as_str).ok_or("csv-import needs a CSV file")?)?),
                "indicators" => offline::indicators(
                    load_candles(&args, 200, "indicators needs --candles <file.json> (or --live --symbol <SYM>)")?,
                )?,
                "structure" if args.has("live") => {
                    headless::structure_live(args.flag("symbol").ok_or("--live needs --symbol <SYM>")?, &timeframes(&args, "1h")?, args.flag_usize("bars")?)?
                }
                "structure" => headless::structure_of(
                    load_candles(&args, 0, "structure needs --candles <file.json> (or --live --symbol <SYM>)")?,
                )?,
                "resolve-signal" => offline::resolve_signal(read_json(args.flag("input").ok_or("resolve-signal needs --input <file.json>")?)?)?,
                "csmf-gate" => csmf_gate::evaluate_csmf_gate(&read_json(args.flag("input").ok_or("csmf-gate needs --input <file.json|->")?)?)?,
                "amt-snapshot" => {
                    let symbol = args
                        .flag("symbol")
                        .ok_or("amt-snapshot needs --symbol <SYM> (e.g. --symbol SOLUSDT)")?
                        .trim()
                        .to_ascii_uppercase();
                    let tf_setup = args.flag("tf-setup").unwrap_or(amt_snapshot::DEFAULT_TF_SETUP);
                    let tf_trigger = args.flag("tf-trigger").unwrap_or(amt_snapshot::DEFAULT_TF_TRIGGER);
                    let streak = august_core::amt::StreakState {
                        consecutive_wins: args.flag_u32("streak-wins")?.unwrap_or(0),
                        consecutive_losses: args.flag_u32("streak-losses")?.unwrap_or(0),
                    };
                    amt_snapshot::snapshot_live(&symbol, tf_setup, tf_trigger, streak)?
                }
                "trade-math" => {
                    let entry = args.flag_f64("entry")?.ok_or("trade-math needs --entry <price>")?;
                    let stop = args.flag_f64("stop")?.ok_or("trade-math needs --stop <price>")?;
                    let tp_raw = args.flag("tp").ok_or("trade-math needs --tp <price[,price…]>")?;
                    let tps: Vec<f64> = tp_raw
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| s.parse::<f64>().map_err(|_| format!("--tp expects number(s) (got \"{s}\")")))
                        .collect::<Result<_, _>>()?;
                    if tps.is_empty() {
                        return Err("trade-math needs at least one --tp price".into());
                    }
                    let candles = if args.flag("candles").is_some() || args.has("live") {
                        Some(load_candles(&args, 200, "trade-math: invalid candle source")?)
                    } else {
                        None
                    };
                    offline::trade_math(
                        args.flag("direction").unwrap_or("Long"),
                        entry,
                        stop,
                        tps,
                        args.flag_f64("equity")?,
                        args.flag_f64("risk-pct")?,
                        args.flag_f64("risk-usd")?,
                        args.flag_f64("leverage")?,
                        candles,
                    )?
                }
                _ => return Err(format!("unknown quant command \"{sub}\"\n{USAGE}")),
            };
            print(&read);
            Ok(if read.get("held").and_then(Value::as_bool) == Some(true) {
                2
            } else if read.get("ok").and_then(Value::as_bool) == Some(false) {
                1
            } else {
                0
            })
        }
        "store" => {
            let root = find_store_root(&env).ok_or("no August store found (set AUGUST_STORE_DIR)")?;
            let read = match pos.get(1).map(String::as_str) {
                Some("list") => offline::store_list(&root, pos.get(2).map(String::as_str).unwrap_or(""))?,
                Some("read") => offline::store_read(&root, pos.get(2).ok_or("store read needs a key")?)?,
                _ => return Err(format!("store needs list or read\n{USAGE}")),
            };
            if as_json || pos.get(1).map(String::as_str) == Some("read") {
                print(&read);
            } else {
                for key in read.get("keys").and_then(Value::as_array).into_iter().flatten() {
                    println!("{}", key.as_str().unwrap_or(""));
                }
                let hidden = read.get("hidden").and_then(Value::as_u64).unwrap_or(0);
                if hidden > 0 {
                    eprintln!("({hidden} credential key(s) hidden)");
                }
            }
            Ok(0)
        }
        "" | "help" | "--help" => {
            println!("{USAGE}");
            Ok(0)
        }
        other => Err(format!("unknown command \"{other}\"\n{USAGE}")),
    }
}

fn main() -> ExitCode {
    match run(Args::parse(std::env::args().skip(1).collect())) {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            eprintln!("august: {error}");
            ExitCode::from(1)
        }
    }
}
