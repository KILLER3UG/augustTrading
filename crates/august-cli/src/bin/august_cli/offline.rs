//! `quant`: calculations on candles, fills and prices. `store`: August's saved files. The app may be
//! closed for both.

use serde_json::Value;

use august_cli::amt_snapshot::{self, DEFAULT_TF_SETUP, DEFAULT_TF_TRIGGER};
use august_cli::csmf_gate::evaluate_csmf_gate;
use august_cli::discovery::find_store_root;
use august_cli::{headless, offline};
use august_core::amt::StreakState;

use super::args::{load_candles, read_input, read_json, timeframes};
use super::{print, Cli, USAGE};

impl Cli {
    pub fn quant(&self) -> Result<u8, String> {
        let args = &self.args;
        let input = |usage: &str| read_json(args.flag("input").ok_or(usage)?);
        let read = match args.word(1).unwrap_or("") {
            "replay" => offline::replay(
                load_candles(args, 400, "replay needs --candles <file.json> (or --live --symbol <SYM>)")?,
                args.flag("setup").ok_or("replay needs --setup <kind>")?,
                args.flag("symbol").unwrap_or("BTCUSDT"),
                args.flag("interval").unwrap_or("1h"),
                args.flag("direction"),
            )?,
            "csv-import" => offline::csv_import(&read_input(args.word(2).ok_or("csv-import needs a CSV file")?)?),
            "indicators" => offline::indicators(load_candles(
                args,
                200,
                "indicators needs --candles <file.json> (or --live --symbol <SYM>)",
            )?)?,
            "structure" if args.has("live") => headless::structure_live(
                args.flag("symbol").ok_or("--live needs --symbol <SYM>")?,
                &timeframes(args, "1h")?,
                args.flag_usize("bars")?,
            )?,
            "structure" => headless::structure_of(load_candles(
                args,
                0,
                "structure needs --candles <file.json> (or --live --symbol <SYM>)",
            )?)?,
            "resolve-signal" => offline::resolve_signal(input("resolve-signal needs --input <file.json>")?)?,
            "csmf-gate" => evaluate_csmf_gate(&input("csmf-gate needs --input <file.json|->")?)?,
            "amt-snapshot" => self.amt_snapshot()?,
            "trade-math" => self.trade_math()?,
            other => return Err(format!("unknown quant command \"{other}\"\n{USAGE}")),
        };
        print(&read);
        // Not `tool_exit`: most of these answers have no `ok`, and that is a success.
        Ok(match (&read["held"], &read["ok"]) {
            (Value::Bool(true), _) => 2,
            (_, Value::Bool(false)) => 1,
            _ => 0,
        })
    }

    fn amt_snapshot(&self) -> Result<Value, String> {
        let args = &self.args;
        let symbol = args.flag("symbol").ok_or("amt-snapshot needs --symbol <SYM> (e.g. --symbol SOLUSDT)")?;
        amt_snapshot::snapshot_live(
            &symbol.trim().to_ascii_uppercase(),
            args.flag("tf-setup").unwrap_or(DEFAULT_TF_SETUP),
            args.flag("tf-trigger").unwrap_or(DEFAULT_TF_TRIGGER),
            StreakState {
                consecutive_wins: args.flag_u32("streak-wins")?.unwrap_or(0),
                consecutive_losses: args.flag_u32("streak-losses")?.unwrap_or(0),
            },
        )
    }

    fn trade_math(&self) -> Result<Value, String> {
        let args = &self.args;
        let entry = args.flag_f64("entry")?.ok_or("trade-math needs --entry <price>")?;
        let stop = args.flag_f64("stop")?.ok_or("trade-math needs --stop <price>")?;
        let targets = args.flag("tp").ok_or("trade-math needs --tp <price[,price…]>")?;
        let targets: Vec<f64> = targets
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.parse().map_err(|_| format!("--tp expects number(s) (got \"{s}\")")))
            .collect::<Result<_, _>>()?;
        if targets.is_empty() {
            return Err("trade-math needs at least one --tp price".into());
        }
        let has_candles = args.flag("candles").is_some() || args.has("live");
        let candles = has_candles.then(|| load_candles(args, 200, "trade-math: invalid candle source"));
        let candles = candles.transpose()?;
        offline::trade_math(
            args.flag("direction").unwrap_or("Long"),
            entry,
            stop,
            targets,
            args.flag_f64("equity")?,
            args.flag_f64("risk-pct")?,
            args.flag_f64("risk-usd")?,
            args.flag_f64("leverage")?,
            candles,
        )
    }

    pub fn store(&self) -> Result<u8, String> {
        let root = find_store_root(&self.env).ok_or("no August store found (set AUGUST_STORE_DIR)")?;
        match self.args.word(1) {
            Some("read") => {
                print(&offline::store_read(&root, self.args.word(2).ok_or("store read needs a key")?)?);
            }
            Some("list") => {
                let listed = offline::store_list(&root, self.args.word(2).unwrap_or(""))?;
                if self.as_json {
                    print(&listed);
                    return Ok(0);
                }
                for key in listed["keys"].as_array().into_iter().flatten() {
                    println!("{}", key.as_str().unwrap_or(""));
                }
                let hidden = listed["hidden"].as_u64().unwrap_or(0);
                if hidden > 0 {
                    eprintln!("({hidden} credential key(s) hidden)");
                }
            }
            _ => return Err(format!("store needs list or read\n{USAGE}")),
        }
        Ok(0)
    }
}
