//! Reading the command line, and the files it names.

use std::io::Read;

use serde_json::{json, Map, Value};

use august_cli::{headless, offline};

pub struct Args {
    pub positional: Vec<String>,
    flags: Map<String, Value>,
}

impl Args {
    pub fn parse(raw: Vec<String>) -> Self {
        const VALUED: [&str; 34] = [
            "agent", "session", "symbol", "session-id", "timeout-ms", "candles", "setup", "input",
            "interval", "direction", "csv", "file", "entry", "stop", "tp", "equity", "risk-pct",
            "risk-usd", "leverage", "bars", "out", "tf-setup", "tf-trigger", "streak-wins",
            "streak-losses", "chat", "bot", "tf", "above", "below", "every", "timeout-min",
            "profile", "since",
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

    pub fn flag(&self, name: &str) -> Option<&str> {
        self.flags.get(name).and_then(Value::as_str).filter(|v| !v.is_empty())
    }

    pub fn has(&self, name: &str) -> bool {
        self.flags.contains_key(name)
    }

    /// The value of `--name` as a number. `expected` names the kind of number in the error.
    fn number<T: std::str::FromStr>(&self, name: &str, expected: &str) -> Result<Option<T>, String> {
        let wrong = |raw| format!("--{name} expects {expected} (got \"{raw}\")");
        self.flag(name).map(|raw| raw.parse().map_err(|_| wrong(raw))).transpose()
    }

    pub fn flag_f64(&self, name: &str) -> Result<Option<f64>, String> {
        self.number(name, "a number")
    }

    pub fn flag_usize(&self, name: &str) -> Result<Option<usize>, String> {
        self.number(name, "a positive integer")
    }

    pub fn flag_u32(&self, name: &str) -> Result<Option<u32>, String> {
        self.number(name, "a non-negative integer")
    }

    /// The word at `index`, flags not counted. Word 0 is the command.
    pub fn word(&self, index: usize) -> Option<&str> {
        self.positional.get(index).map(String::as_str)
    }

    /// The word after the command, or `--symbol`.
    pub fn symbol(&self) -> Option<&str> {
        self.word(1).or_else(|| self.flag("symbol"))
    }

    /// The profile the desk should use: `--profile`, or `AUGUST_PROFILE`.
    pub fn profile(&self) -> Option<String> {
        let from_env = || std::env::var("AUGUST_PROFILE").ok().filter(|name| !name.trim().is_empty());
        self.flag("profile").map(str::to_owned).or_else(from_env).map(|name| name.trim().to_owned())
    }
}

/// The timeframes of `--tf`, or the one of `--interval`.
pub fn timeframes(args: &Args, default: &str) -> Result<Vec<String>, String> {
    match (args.flag("tf"), args.flag("interval")) {
        (Some(_), Some(_)) => Err("give --tf or --interval, not both".into()),
        (Some(list), None) => headless::timeframes(list),
        (None, one) => Ok(vec![one.unwrap_or(default).to_owned()]),
    }
}

/// The candles of `--candles <file.json>` or `--live --symbol <SYM>`.
pub fn load_candles(args: &Args, default_bars: usize, required_hint: &str) -> Result<Value, String> {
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

pub fn read_input(path: &str) -> Result<String, String> {
    if path == "-" {
        let mut text = String::new();
        std::io::stdin().read_to_string(&mut text).map_err(|e| e.to_string())?;
        return Ok(text);
    }
    std::fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))
}

pub fn read_json(path: &str) -> Result<Value, String> {
    serde_json::from_str(&read_input(path)?).map_err(|e| format!("{path}: not JSON ({e})"))
}

/// One JSON object, or key=value pairs (values parsed as JSON when they parse).
pub fn parse_tool_args(parts: &[String]) -> Result<Value, String> {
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
