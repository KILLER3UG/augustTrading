//! The commands that read public market data. The app may be closed, and no key is needed.

use std::time::Duration;

use serde_json::{json, Value};

use august_cli::{headless, offline};
use august_runtime::market_fetch::{fetch_public_derivatives_blocking, validate_interval, validate_symbol};

use super::{print, Cli};

impl Cli {
    pub fn market(&self) -> Result<u8, String> {
        let symbol = self.args.symbol();
        let symbol = symbol.ok_or("market needs a symbol (e.g. august-cli market BTCUSDT --interval 1h --bars 200)")?;
        let interval = self.args.flag("interval").unwrap_or("1h");
        let mut read = offline::market(symbol, interval, self.args.flag_usize("bars")?.unwrap_or(200))?;
        let title = format!(
            "{} ({}) · {} bars",
            read["symbol"].as_str().unwrap_or(symbol),
            read["interval"].as_str().unwrap_or(interval),
            read["bars"]
        );

        let Some(path) = self.args.flag("out") else {
            if self.as_json {
                print(&read);
                return Ok(0);
            }
            println!("{title} · source={}", read["source"].as_str().unwrap_or("public"));
            for key in ["lastClose", "markPrice", "indexPrice", "lastFundingRate"] {
                println!("  {:<16} {}", format!("{key}:"), read[key]);
            }
            return Ok(0);
        };

        let candles = read.as_object_mut().and_then(|map| map.remove("candles"));
        let candles = candles.ok_or("market: missing candles")?;
        std::fs::write(path, candles.to_string()).map_err(|e| format!("{path}: {e}"))?;
        if self.as_json {
            read["writtenTo"] = json!(path);
            print(&read);
        } else {
            println!(
                "{title} · close={} · mark={} · funding={} · saved candles → {path}",
                read["lastClose"], read["markPrice"], read["lastFundingRate"]
            );
        }
        Ok(0)
    }

    pub fn derivatives(&self) -> Result<u8, String> {
        let symbol = self.args.symbol();
        let symbol = symbol.ok_or("derivatives needs a symbol (e.g. august-cli derivatives BTCUSDT)")?;
        print(&fetch_public_derivatives_blocking(symbol, true)?);
        Ok(0)
    }

    pub fn scan(&self) -> Result<u8, String> {
        let symbols = headless::symbols(&self.args.positional[1..].join(","))?;
        let interval = self.args.flag("interval").unwrap_or("1h");
        let read = headless::scan(&symbols, interval, self.args.flag("setup"))?;
        if self.as_json {
            print(&read);
        } else {
            println!("{}", headless::scan_table(&read));
        }
        Ok(if read["ok"] == json!(true) { 0 } else { 1 })
    }

    /// Waits for a price. The exit code is 3 when it did not come in time.
    pub fn watch(&self) -> Result<u8, String> {
        let args = &self.args;
        let symbol = args.symbol().ok_or("watch needs a symbol (e.g. august-cli watch BTCUSDT --above 70000)")?;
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
        let read: Value = headless::watch(&headless::Watch {
            close_on: close_on.map(validate_interval).transpose()?.map(str::to_owned),
            symbol: validate_symbol(symbol)?,
            above,
            below,
            every: Duration::from_secs(args.flag_u32("every")?.unwrap_or(15).max(5).into()),
            timeout: Duration::from_secs(60 * u64::from(args.flag_u32("timeout-min")?.unwrap_or(60))),
        })?;
        print(&read);
        Ok(if read["met"] == json!(true) { 0 } else { 3 })
    }
}
