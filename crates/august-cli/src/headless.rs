//! Market reads that need no running desk: one symbol's structure on several
//! timeframes, a scan of a list, and a wait for a price. Public data, no key,
//! no order: a row is evidence to look at, never a signal.

use std::time::Duration;

use august_core::market::Kline;
use august_core::smc::{read_smc, SmcRead};
use august_runtime::{market_fetch, quant_wire};
use serde_json::{json, Value};

use crate::{amt_snapshot::now_ms, offline, par_map};

pub const MAX_TIMEFRAMES: usize = 4;
pub const MAX_SCAN: usize = 20;
const SCAN_WORKERS: usize = 4;
const BARS: usize = 300;

pub fn interval_ms(interval: &str) -> i64 {
    let (n, unit) = interval.split_at(interval.len().saturating_sub(1));
    let unit = match unit {
        "m" => 60_000,
        "h" => 3_600_000,
        "d" => 86_400_000,
        _ => 604_800_000,
    };
    n.parse::<i64>().unwrap_or(1) * unit
}

/// `"15m,4h,1h"` → `["4h", "1h", "15m"]`: checked, once each, longest first.
pub fn timeframes(raw: &str) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for part in raw.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let tf = market_fetch::validate_interval(part)?.to_owned();
        if !out.contains(&tf) {
            out.push(tf);
        }
    }
    if out.is_empty() || out.len() > MAX_TIMEFRAMES {
        return Err(format!("give 1 to {MAX_TIMEFRAMES} timeframes, e.g. 4h,1h,15m"));
    }
    out.sort_by_key(|tf| std::cmp::Reverse(interval_ms(tf)));
    Ok(out)
}

/// `"btcusdt, ETHUSDT"` → checked symbols, once each, in the order given.
pub fn symbols(raw: &str) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for part in raw.split([',', ' ']).filter(|p| !p.is_empty()) {
        let symbol = market_fetch::validate_symbol(part)?;
        if !out.contains(&symbol) {
            out.push(symbol);
        }
    }
    if out.is_empty() || out.len() > MAX_SCAN {
        return Err(format!("give 1 to {MAX_SCAN} symbols, e.g. BTCUSDT,ETHUSDT"));
    }
    Ok(out)
}

fn candles_of(market: &Value) -> Result<Vec<Kline>, String> {
    quant_wire::klines(market.get("candles").cloned().ok_or("the market read carried no candles")?)
}

/// Structure over the caller's own candles, or one live timeframe.
pub fn structure_of(candles: Value) -> Result<Value, String> {
    let klines = quant_wire::klines(candles)?;
    let last = klines.last().ok_or("candles: the array is empty")?.close;
    serde_json::to_value(read_smc(&klines, last)).map_err(|e| e.to_string())
}

pub fn structure_live(symbol: &str, tfs: &[String], bars: Option<usize>) -> Result<Value, String> {
    let symbol = market_fetch::validate_symbol(symbol)?;
    let frames = tfs
        .iter()
        .map(|tf| {
            let mut read = structure_of(offline::market(&symbol, tf, bars.unwrap_or(BARS))?["candles"].take())?;
            read["interval"] = json!(tf);
            Ok(read)
        })
        .collect::<Result<Vec<Value>, String>>()?;
    Ok(json!({
        "ok": true, "symbol": symbol, "timeframes": frames,
        "note": "The last candle may still be open and is left out of every detector. Times are unix seconds. cvd is in base coins over every bar read. Draw on liquidity and calendar flags need the app.",
    }))
}

/// One scan row from candles already fetched.
fn scan_row(symbol: &str, interval: &str, candles: &[Kline], derivatives: Result<Value, String>, setup: Option<Value>) -> Value {
    let read: SmcRead = read_smc(candles, f64::NAN);
    let price = candles.last().map_or(f64::NAN, |k| k.close);
    let pools = || read.equal_highs.iter().chain(&read.equal_lows).map(|p| p.level);
    let (d, derivatives_error) = match derivatives {
        Ok(d) => (d, None),
        Err(e) => (Value::Null, Some(e)),
    };
    let missing: Vec<&Value> = d["missing"].as_array().into_iter().flatten().filter(|m| m["reason"] != market_fetch::NOT_ASKED).collect();
    json!({
        "ok": true,
        "symbol": symbol,
        "interval": interval,
        "price": price,
        "change24hPct": d["change24hPct"],
        "atrPct": (read.atr14 > 0.0).then(|| read.atr14 / price * 100.0),
        "structure": read.structure,
        "range": august_core::smc::premium_discount(candles, price),
        "poolAbove": pools().filter(|l| *l > price).reduce(f64::min),
        "poolBelow": pools().filter(|l| *l < price).reduce(f64::max),
        "latestSweep": read.sweep_reversals.first(),
        "fundingRate": d["funding"]["lastRate"],
        "openInterestChange24hPct": d["openInterest"]["change24hPct"],
        "longShortAccounts": d["crowding"]["longShortAccounts"],
        "derivativesError": derivatives_error,
        "missing": missing,
        "setup": setup,
    })
}

/// One row per symbol, a few at a time. A symbol that fails says why.
pub fn scan(symbols: &[String], interval: &str, setup: Option<&str>) -> Result<Value, String> {
    let interval = market_fetch::validate_interval(interval)?;
    let one = |symbol: &str| -> Result<Value, String> {
        let mut market = offline::market(symbol, interval, if setup.is_some() { 1000 } else { BARS })?;
        let candles = candles_of(&market)?;
        let replay = setup
            .map(|kind| {
                let r = offline::replay(market["candles"].take(), kind, symbol, interval, None)?;
                if r["ok"] == json!(false) {
                    return Err(r["message"].as_str().unwrap_or("the replay refused").to_owned());
                }
                Ok(json!({ "name": kind, "samples": r["sampleCount"], "winRate": r["winRate"], "netExpectancyR": r["netExpectancyR"], "sufficientSample": r["sufficientSample"] }))
            })
            .transpose()?;
        Ok(scan_row(symbol, interval, &candles, market_fetch::fetch_public_derivatives_blocking(symbol, false), replay))
    };
    let failed = |symbol: &str, error: String| json!({ "ok": false, "symbol": symbol, "error": error });
    let rows: Vec<Value> = par_map(symbols, SCAN_WORKERS, |s| one(s).unwrap_or_else(|e| failed(s, e)))
        .into_iter()
        .zip(symbols)
        .map(|(row, s)| row.unwrap_or_else(|| failed(s, "the read crashed".into())))
        .collect();
    Ok(json!({
        "ok": rows.iter().any(|r| r["ok"] == json!(true)),
        "interval": interval,
        "failed": rows.iter().filter(|r| r["ok"] != json!(true)).count(),
        "rows": rows,
        "note": "Evidence to pick what to look at. Not a signal: run august_analyze and the signal procedure before any call.",
    }))
}

/// The scan as a table for a person.
pub fn scan_table(scan: &Value) -> String {
    let num = |v: &Value, digits: usize, suffix: &str| v.as_f64().map_or("?".to_owned(), |n| format!("{n:.digits$}{suffix}"));
    let mut lines = vec![format!(
        "{:<14}{:>13}{:>8}{:>7}  {:<10} {:<16}{:>7}{:>10}{:>8}{:>6}  {}",
        "SYMBOL", "PRICE", "24H", "ATR", "TREND", "LAST BREAK", "RANGE", "FUNDING", "OI 24H", "L/S", "SETUP"
    )];
    for r in scan["rows"].as_array().into_iter().flatten() {
        let symbol = r["symbol"].as_str().unwrap_or("?");
        if r["ok"] != json!(true) {
            lines.push(format!("{symbol:<14}  failed: {}", r["error"].as_str().unwrap_or("?")));
            continue;
        }
        let price = r["price"].as_f64().unwrap_or(f64::NAN);
        let brk = &r["structure"]["lastBreak"];
        let setup = &r["setup"];
        lines.push(format!(
            "{symbol:<14}{:>13}{:>8}{:>7}  {:<10} {:<16}{:>7}{:>10}{:>8}{:>6}  {}",
            if price >= 100.0 { format!("{price:.2}") } else { format!("{price:.5}") },
            num(&r["change24hPct"], 2, "%"),
            num(&r["atrPct"], 2, "%"),
            r["structure"]["trend"].as_str().unwrap_or("?"),
            brk["kind"].as_str().map_or("none".to_owned(), |k| format!("{k} {}", brk["direction"].as_str().unwrap_or(""))),
            num(&r["range"]["positionPct"], 0, "%"),
            r["fundingRate"].as_f64().map_or("?".to_owned(), |f| format!("{:.4}%", f * 100.0)),
            num(&r["openInterestChange24hPct"], 1, "%"),
            num(&r["longShortAccounts"], 2, ""),
            if setup.is_null() { String::new() } else { format!("{} samples, net {}", setup["samples"], num(&setup["netExpectancyR"], 2, "R")) },
        ));
    }
    lines.push("? = unknown (--json names the feed). RANGE = place in the last 60 candles, 0 low to 100 high. Not a signal.".into());
    lines.join("\n")
}

// ─── watch ──────────────────────────────────────────────────────────────────

pub struct Watch {
    pub symbol: String,
    pub above: Option<f64>,
    pub below: Option<f64>,
    /// `Some("15m")`: a CLOSED candle of that timeframe must be beyond the level.
    pub close_on: Option<String>,
    pub every: Duration,
    pub timeout: Duration,
}

/// The first candle that met the condition. `start` is the candle still open
/// at the first read; the exchange's candles are the clock, not this machine's.
///
/// A close counts once a LATER candle exists: the last candle of a reply may
/// still move. A touch counts wicks, but on `start` only a high or low beyond
/// the one it already had, because that one may be older than the watch.
fn met(w: &Watch, candles: &[Kline], start: &Kline) -> Option<Value> {
    let done = if w.close_on.is_some() { candles.len().saturating_sub(1) } else { candles.len() };
    candles[..done].iter().filter(|k| k.time >= start.time).find_map(|k| {
        let (high, low) = if w.close_on.is_some() || (k.time == start.time && k.high <= start.high && k.low >= start.low) {
            (k.close, k.close)
        } else if k.time == start.time {
            (if k.high > start.high { k.high } else { k.close }, if k.low < start.low { k.low } else { k.close })
        } else {
            (k.high, k.low)
        };
        let (side, level, price) = match (w.above, w.below) {
            (Some(l), _) if high >= l => ("above", l, high),
            (_, Some(l)) if low <= l => ("below", l, low),
            _ => return None,
        };
        let on = w.close_on.as_ref().map_or("touch".to_owned(), |tf| format!("{tf} close"));
        Some(json!({ "met": true, "side": side, "level": level, "price": price, "candleTime": k.time, "on": on }))
    })
}

/// Poll until the condition is met or the time is up. A watch that cannot see
/// the market is an error, never a quiet "not met".
pub fn watch(w: &Watch) -> Result<Value, String> {
    let tf = w.close_on.as_deref().unwrap_or("1m");
    watch_with(w, |bars| candles_of(&offline::market(&w.symbol, tf, bars)?), now_ms, std::thread::sleep)
}

fn watch_with(
    w: &Watch,
    mut fetch: impl FnMut(usize) -> Result<Vec<Kline>, String>,
    now: impl Fn() -> i64,
    mut sleep: impl FnMut(Duration),
) -> Result<Value, String> {
    let step = interval_ms(w.close_on.as_deref().unwrap_or("1m"));
    let began = now();
    let (mut failures, mut read_at) = (0, began);
    let mut start: Option<Kline> = None;
    let mut last_price = Value::Null;
    loop {
        // Enough bars to cover the time since the last good read, so a sleeping
        // computer catches up on what it missed.
        let bars = ((now() - read_at) / step + 3).clamp(10, market_fetch::MAX_BARS as i64) as usize;
        let read = fetch(bars).and_then(|c| c.last().copied().map(|last| (c, last)).ok_or_else(|| "no candles".into()));
        let trouble = match read {
            Ok((candles, last)) => {
                (failures, read_at, last_price) = (0, now(), json!(last.close));
                if let Some(mut hit) = met(w, &candles, start.get_or_insert(last)) {
                    hit["symbol"] = json!(w.symbol);
                    hit["waitedSeconds"] = json!((now() - began) / 1000);
                    return Ok(hit);
                }
                None
            }
            Err(e) => {
                failures += 1;
                Some(e)
            }
        };
        let left = w.timeout.saturating_sub(Duration::from_millis((now() - began).max(0) as u64));
        if let Some(e) = trouble.filter(|_| failures >= 5 || left.is_zero()) {
            return Err(format!("the watch cannot see the market ({failures} failed read(s) in a row): {e}"));
        }
        if left.is_zero() {
            return Ok(json!({ "met": false, "symbol": w.symbol, "lastPrice": last_price, "waitedSeconds": (now() - began) / 1000 }));
        }
        sleep(w.every.min(left));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bar(minute: i64, high: f64, low: f64, close: f64) -> Kline {
        Kline::new((minute * 60) as f64, close, high, low, close, 1.0)
    }
    /// Run a watch over scripted replies, one per poll, a minute apart.
    fn run(above: Option<f64>, below: Option<f64>, close_on: Option<&str>, minutes: u64, replies: Vec<Result<Vec<Kline>, String>>) -> Result<Value, String> {
        let clock = std::cell::Cell::new(0i64);
        let mut replies = replies.into_iter();
        let watch = Watch {
            symbol: "X".into(),
            above,
            below,
            close_on: close_on.map(str::to_owned),
            every: Duration::from_secs(60),
            timeout: Duration::from_secs(60 * minutes),
        };
        watch_with(&watch, |_| replies.next().expect("one poll too many"), || clock.get(), |d| clock.set(clock.get() + d.as_millis() as i64))
    }

    #[test]
    fn a_touch_counts_new_wicks_and_never_an_older_one() {
        let old = bar(10, 120.0, 90.0, 100.0);
        let quiet = run(Some(110.0), None, None, 1, vec![Ok(vec![old]), Ok(vec![old, bar(11, 109.0, 99.0, 100.0)])]).unwrap();
        assert_eq!((quiet["met"].as_bool(), quiet["lastPrice"].as_f64()), (Some(false), Some(100.0)), "120 was there first");
        let next = run(Some(110.0), None, None, 5, vec![Ok(vec![old]), Ok(vec![old, bar(11, 111.0, 99.0, 100.0)])]).unwrap();
        assert_eq!((next["price"].as_f64(), next["candleTime"].as_f64(), next["waitedSeconds"].as_i64()), (Some(111.0), Some(660.0), Some(60)));
        let same = run(Some(130.0), None, None, 5, vec![Ok(vec![old]), Ok(vec![bar(10, 131.0, 90.0, 100.0)])]).unwrap();
        assert_eq!(same["price"], 131.0, "a new high on the candle that was open");
        let low = run(Some(110.0), Some(85.0), None, 5, vec![Ok(vec![old]), Ok(vec![bar(10, 120.0, 84.0, 100.0)])]).unwrap();
        assert_eq!((&low["side"], &low["price"]), (&json!("below"), &json!(84.0)), "the old high does not come back with a new low");
        assert_eq!(run(Some(100.0), None, None, 5, vec![Ok(vec![old])]).unwrap()["met"], true, "already there");
    }

    #[test]
    fn a_close_counts_only_when_a_later_candle_exists() {
        let (past, open, shut) = (bar(0, 130.0, 90.0, 120.0), bar(15, 130.0, 90.0, 125.0), bar(15, 130.0, 90.0, 105.0));
        let quiet = run(Some(110.0), None, Some("15m"), 1, vec![Ok(vec![past, open]), Ok(vec![past, shut, bar(30, 130.0, 90.0, 125.0)])]).unwrap();
        assert_eq!(quiet["met"], false, "an older close, a price still moving and a wick are not a close");
        let hit = run(Some(110.0), None, Some("15m"), 5, vec![Ok(vec![past, shut]), Ok(vec![past, open, bar(30, 90.0, 90.0, 90.0)])]).unwrap();
        assert_eq!((hit["price"].as_f64(), hit["on"].as_str()), (Some(125.0), Some("15m close")));
    }

    #[test]
    fn a_watch_that_sees_nothing_is_an_error_not_a_quiet_no() {
        let down = || Err::<Vec<Kline>, String>("HTTP 400".into());
        assert!(run(Some(1.0), None, None, 0, vec![down()]).unwrap_err().contains("HTTP 400"));
        let quiet = bar(1, 1.0, 1.0, 1.0);
        assert!(run(Some(9.0), None, None, 1, vec![Ok(vec![quiet]), down()]).is_err(), "blind at the end");
        assert!(run(Some(9.0), None, None, 60, (0..5).map(|_| down()).collect()).is_err());
        assert_eq!(run(Some(9.0), None, None, 2, vec![Ok(vec![quiet]), down(), Ok(vec![quiet])]).unwrap()["met"], false, "one lost read is not blindness");
    }

    #[test]
    fn lists_are_checked_deduplicated_and_ordered() {
        assert_eq!(timeframes("15m,4h, 1h,4h").unwrap(), ["4h", "1h", "15m"]);
        assert!(timeframes("7h").is_err() && timeframes("").is_err() && timeframes("1m,5m,15m,1h,4h").is_err());
        assert_eq!(symbols("btcusdt, ETHUSDT,BTCUSDT").unwrap(), ["BTCUSDT", "ETHUSDT"]);
        assert!(symbols("BTC/USDT").is_err() && symbols(" ,").is_err());
    }

    #[test]
    fn a_scan_row_without_derivatives_says_so_and_shows_no_zero() {
        let candles: Vec<Kline> = (0..60).map(|i| bar(i * 60, 101.0 + (i % 7) as f64, 99.0 - (i % 5) as f64, 100.0)).collect();
        let row = scan_row("X", "1h", &candles, Err("down".into()), None);
        assert_eq!(row["derivativesError"], "down");
        assert!(["fundingRate", "openInterestChange24hPct", "change24hPct"].iter().all(|k| row[*k].is_null()));
        let partly = json!({ "funding": { "lastRate": 0.1 }, "missing": [{ "feed": "open interest", "reason": "down" }, { "feed": "OKX funding", "reason": market_fetch::NOT_ASKED }] });
        let partly = scan_row("X", "1h", &candles, Ok(partly), None);
        assert_eq!(partly["missing"], json!([{ "feed": "open interest", "reason": "down" }]));
        assert!(row["range"]["positionPct"].is_number());
        let table = scan_table(&json!({ "rows": [row, { "ok": false, "symbol": "Y", "error": "HTTP 400" }] }));
        assert!(table.contains("failed: HTTP 400") && table.contains('?'), "{table}");
    }
}
