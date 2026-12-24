//! Keyless public crypto market data fetch (Binance USDT-M Futures public REST).
//!
//! Used by `august-cli market`, `quant ... --live`, and `august_offline_market`
//! so an agent or shell can pull live OHLCV candles, mark price, and funding
//! even when the August desktop window is closed.
//!
//! Security:
//! - Hardcoded public HTTPS hosts only (`fapi.binance.com`, fallback `fapi1.binance.com`;
//!   `api.bybit.com` and `www.okx.com` for the venue comparison).
//! - Routed through [`crate::net::GuardedClient`] (HTTPS-only, DNS-TOCTOU safe,
//!   SSRF-refused, capped body size, short timeout).
//! - Read-only, zero credentials, zero order endpoints.

use std::time::Duration;

use serde_json::{json, Value};

use crate::net::{GuardOptions, GuardedClient};

const PUBLIC_HOSTS: [&str; 2] = ["fapi.binance.com", "fapi1.binance.com"];

const SUPPORTED_INTERVALS: [&str; 14] = [
    "1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "8h", "12h", "1d", "3d", "1w",
];

/// Validate and normalize a trading symbol (e.g. `btcusdt` → `BTCUSDT`).
pub fn validate_symbol(raw: &str) -> Result<String, String> {
    let sym = raw.trim().to_ascii_uppercase();
    if sym.len() < 3 || sym.len() > 20 || !sym.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(format!(
            "invalid symbol \"{raw}\": expected 3–20 ASCII alphanumeric characters (e.g. BTCUSDT)"
        ));
    }
    Ok(sym)
}

/// Validate a Binance Futures kline interval string.
pub fn validate_interval(raw: &str) -> Result<&'static str, String> {
    let trimmed = raw.trim();
    SUPPORTED_INTERVALS
        .iter()
        .copied()
        .find(|i| *i == trimmed)
        .ok_or_else(|| {
            format!(
                "unsupported interval \"{raw}\" (supported: {})",
                SUPPORTED_INTERVALS.join(", ")
            )
        })
}

fn as_num(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64().filter(|x| x.is_finite()),
        Value::String(s) => s.parse::<f64>().ok().filter(|x| x.is_finite()),
        _ => None,
    }
}

/// Convert Binance `/fapi/v1/klines` array rows into August's canonical candle
/// JSON array (`{time (unix seconds), open, high, low, close, volume, takerBuyVolume}`).
pub fn parse_binance_klines(raw: &Value) -> Result<Vec<Value>, String> {
    let rows = raw
        .as_array()
        .ok_or("unexpected klines payload: expected a JSON array")?;
    if rows.is_empty() {
        return Err("exchange returned 0 candles".into());
    }
    let mut out = Vec::with_capacity(rows.len());
    for (idx, row) in rows.iter().enumerate() {
        let cols = row
            .as_array()
            .ok_or_else(|| format!("kline[{idx}]: expected array"))?;
        if cols.len() < 6 {
            return Err(format!("kline[{idx}]: expected at least 6 columns"));
        }
        let open_ms = as_num(cols.first()).ok_or_else(|| format!("kline[{idx}]: bad openTime"))?;
        let open = as_num(cols.get(1)).ok_or_else(|| format!("kline[{idx}]: bad open"))?;
        let high = as_num(cols.get(2)).ok_or_else(|| format!("kline[{idx}]: bad high"))?;
        let low = as_num(cols.get(3)).ok_or_else(|| format!("kline[{idx}]: bad low"))?;
        let close = as_num(cols.get(4)).ok_or_else(|| format!("kline[{idx}]: bad close"))?;
        let volume = as_num(cols.get(5)).ok_or_else(|| format!("kline[{idx}]: bad volume"))?;
        let taker_buy = as_num(cols.get(9));
        let time_sec = (open_ms / 1000.0).floor() as i64;
        let mut obj = json!({
            "time": time_sec,
            "open": open,
            "high": high,
            "low": low,
            "close": close,
            "volume": volume,
        });
        if let Some(tb) = taker_buy {
            obj["takerBuyVolume"] = json!(tb);
        }
        out.push(obj);
    }
    Ok(out)
}

async fn fetch_json(client: &GuardedClient, url: &str) -> Result<Value, String> {
    let resp = client.get(url).await.map_err(|e| e.to_string())?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        let snippet: String = text.chars().take(180).collect();
        return Err(format!("HTTP {status} from {url}: {snippet}"));
    }
    serde_json::from_str(&text).map_err(|e| format!("invalid JSON from {url}: {e}"))
}

fn public_client() -> Result<GuardedClient, String> {
    GuardedClient::new(GuardOptions {
        allow_loopback: false,
        max_body_bytes: 8 * 1024 * 1024,
        timeout: Some(Duration::from_secs(15)),
        user_agent: Some(format!("august-cli/{}", env!("CARGO_PKG_VERSION"))),
    })
    .map_err(|e| format!("http client: {e}"))
}

fn blocking() -> Result<tokio::runtime::Runtime, String> {
    tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| format!("tokio runtime: {e}"))
}

/// The most candles Binance futures returns in one call.
pub const MAX_BARS: usize = 1500;

/// Fetch live public Binance USDT-M Futures candles + mark/funding snapshot.
pub async fn fetch_public_market_async(
    symbol: &str,
    interval: &str,
    bars: usize,
) -> Result<Value, String> {
    let symbol = validate_symbol(symbol)?;
    let interval = validate_interval(interval)?;
    let limit = bars.clamp(10, MAX_BARS);

    let client = public_client()?;

    // The first host's reason is the real one ("Invalid symbol"); the fallback
    // may only answer with a redirect.
    let mut first_err: Option<String> = None;
    for host in PUBLIC_HOSTS {
        let klines_url =
            format!("https://{host}/fapi/v1/klines?symbol={symbol}&interval={interval}&limit={limit}");
        match fetch_json(&client, &klines_url).await {
            Ok(raw_klines) => {
                let candles = match parse_binance_klines(&raw_klines) {
                    Ok(c) => c,
                    Err(err) => {
                        first_err.get_or_insert(format!("{host}: {err}"));
                        continue;
                    }
                };
                let last_close = candles
                    .last()
                    .and_then(|c| c.get("close"))
                    .and_then(Value::as_f64);

                // Best-effort mark price + funding rate enrichment.
                let prem_url = format!("https://{host}/fapi/v1/premiumIndex?symbol={symbol}");
                let prem = fetch_json(&client, &prem_url).await.ok();
                let mark_price = prem.as_ref().and_then(|p| as_num(p.get("markPrice")));
                let index_price = prem.as_ref().and_then(|p| as_num(p.get("indexPrice")));
                let funding_rate = prem.as_ref().and_then(|p| as_num(p.get("lastFundingRate")));
                let next_funding_ms = prem
                    .as_ref()
                    .and_then(|p| p.get("nextFundingTime"))
                    .and_then(Value::as_i64);

                return Ok(json!({
                    "ok": true,
                    "source": "binance_futures_public",
                    "host": host,
                    "symbol": symbol,
                    "interval": interval,
                    "bars": candles.len(),
                    "lastClose": last_close,
                    "markPrice": mark_price,
                    "indexPrice": index_price,
                    "lastFundingRate": funding_rate,
                    "nextFundingTimeMs": next_funding_ms,
                    "candles": candles,
                }));
            }
            Err(err) => {
                first_err.get_or_insert(err);
            }
        }
    }

    Err(format!(
        "failed to fetch public market data for {symbol} ({interval}): {}",
        first_err.unwrap_or_default()
    ))
}

/// Synchronous wrapper for CLI and MCP callers running outside a Tokio runtime.
pub fn fetch_public_market_blocking(
    symbol: &str,
    interval: &str,
    bars: usize,
) -> Result<Value, String> {
    // Validate inputs up front before creating a runtime.
    let symbol = validate_symbol(symbol)?;
    let interval = validate_interval(interval)?;
    blocking()?.block_on(fetch_public_market_async(&symbol, interval, bars))
}

// ─── derivatives ────────────────────────────────────────────────────────────

/// Feeds from another exchange may be blocked where the trader lives. They
/// must not hold up the answer.
const VENUE_TIMEOUT: Duration = Duration::from_secs(5);

/// The reason on a venue feed the caller chose to leave out.
pub const NOT_ASKED: &str = "not asked";

type Feed = Result<Value, String>;

/// The raw replies behind one derivatives read.
struct DerivativeFeeds {
    ticker: Feed,
    premium: Feed,
    oi_history: Feed,
    accounts: Feed,
    top_accounts: Feed,
    taker: Feed,
    bybit: Feed,
    okx_funding: Feed,
    okx_oi: Feed,
}

/// One read from the replies. A feed that failed, or answered without its
/// number, is `null` here and named in `missing` — never a zero.
fn derivatives_json(symbol: &str, feeds: &DerivativeFeeds) -> Result<Value, String> {
    let mut missing: Vec<Value> = Vec::new();
    let mut read = |name: &str, feed: &Feed, path: &str| -> Option<f64> {
        let (value, reason) = match feed {
            Ok(v) => (as_num(v.pointer(path)), "the reply carried no value".to_owned()),
            Err(e) => (None, e.chars().take(160).collect()),
        };
        if value.is_none() {
            missing.push(json!({ "feed": name, "reason": reason }));
        }
        value
    };
    let funding = read("funding", &feeds.premium, "/lastFundingRate");
    let mark = read("mark price", &feeds.premium, "/markPrice");
    let day = read("24h price change", &feeds.ticker, "/priceChangePercent");
    let last = feeds.oi_history.as_ref().ok().and_then(Value::as_array).map_or(0, |rows| rows.len().saturating_sub(1));
    let oi_usd = read("open interest", &feeds.oi_history, &format!("/{last}/sumOpenInterestValue"));
    let accounts = read("long/short accounts", &feeds.accounts, "/0/longShortRatio");
    let top = read("top trader long/short", &feeds.top_accounts, "/0/longShortRatio");
    let taker = read("taker buy/sell", &feeds.taker, "/0/buySellRatio");
    let bybit_funding = read("Bybit funding", &feeds.bybit, "/result/list/0/fundingRate");
    let bybit_oi = read("Bybit open interest", &feeds.bybit, "/result/list/0/openInterestValue");
    let okx_funding = read("OKX funding", &feeds.okx_funding, "/data/0/fundingRate");
    let okx_oi = read("OKX open interest", &feeds.okx_oi, "/data/0/oiUsd");
    if funding.is_none() && oi_usd.is_none() {
        return Err(format!("no derivatives for {symbol}: {}", json!(missing)));
    }
    // Change in CONTRACTS: the dollar value also moves with the price.
    let contracts = |i: usize| as_num(feeds.oi_history.as_ref().ok()?.pointer(&format!("/{i}/sumOpenInterest")));
    let change = |hours: usize| {
        let (now, then) = (contracts(last)?, contracts(last.checked_sub(hours)?)?);
        (then > 0.0).then(|| (now / then - 1.0) * 100.0)
    };
    let premium = feeds.premium.as_ref().ok();
    Ok(json!({
        "ok": true,
        "source": "public exchange endpoints (no key)",
        "symbol": symbol,
        "markPrice": mark,
        "change24hPct": day,
        "funding": { "lastRate": funding, "nextFundingTimeMs": premium.and_then(|p| p.get("nextFundingTime")).and_then(Value::as_i64) },
        "openInterest": { "usd": oi_usd, "change1hPct": change(1), "change24hPct": change(24) },
        "crowding": { "longShortAccounts": accounts, "topTraderLongShort": top, "takerBuySell": taker, "window": "5m" },
        "venues": {
            "bybit": { "fundingRate": bybit_funding, "openInterestUsd": bybit_oi },
            "okx": { "fundingRate": okx_funding, "openInterestUsd": okx_oi },
        },
        "missing": missing,
        "note": "null means unknown, never zero: the feed is named in missing, or a change has too little history.",
    }))
}

/// Funding, open interest and crowding for one symbol. `venues` also asks
/// Bybit and OKX; without it they are null and named as not asked.
pub async fn fetch_public_derivatives_async(symbol: &str, venues: bool) -> Result<Value, String> {
    let symbol = validate_symbol(symbol)?;
    let client = public_client()?;
    let client = &client;
    let binance = |path: String| async move {
        let mut first = None;
        for host in PUBLIC_HOSTS {
            match fetch_json(client, &format!("https://{host}{path}")).await {
                Ok(v) => return Ok(v),
                Err(e) => {
                    first.get_or_insert(e);
                }
            }
        }
        Err(first.unwrap_or_default())
    };
    let venue = |url: String| async move {
        if !venues {
            return Err(NOT_ASKED.into());
        }
        tokio::time::timeout(VENUE_TIMEOUT, fetch_json(client, &url)).await.unwrap_or_else(|_| Err("no answer in 5 s".into()))
    };
    let ratio = |name: &str| binance(format!("/futures/data/{name}?symbol={symbol}&period=5m&limit=1"));
    // OKX names a swap BTC-USDT-SWAP. Another quote has no instrument there,
    // and OKX then answers with no row.
    let okx = format!("{}-USDT-SWAP", symbol.strip_suffix("USDT").unwrap_or(&symbol));
    let (ticker, premium, oi_history, accounts, top_accounts, taker, bybit, okx_funding, okx_oi) = tokio::join!(
        binance(format!("/fapi/v1/ticker/24hr?symbol={symbol}")),
        binance(format!("/fapi/v1/premiumIndex?symbol={symbol}")),
        binance(format!("/futures/data/openInterestHist?symbol={symbol}&period=1h&limit=25")),
        ratio("globalLongShortAccountRatio"),
        ratio("topLongShortAccountRatio"),
        ratio("takerlongshortRatio"),
        venue(format!("https://api.bybit.com/v5/market/tickers?category=linear&symbol={symbol}")),
        venue(format!("https://www.okx.com/api/v5/public/funding-rate?instId={okx}")),
        venue(format!("https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId={okx}")),
    );
    derivatives_json(&symbol, &DerivativeFeeds { ticker, premium, oi_history, accounts, top_accounts, taker, bybit, okx_funding, okx_oi })
}

pub fn fetch_public_derivatives_blocking(symbol: &str, venues: bool) -> Result<Value, String> {
    blocking()?.block_on(fetch_public_derivatives_async(symbol, venues))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dead_feed_is_null_and_named_never_zero() {
        let dead = || Err::<Value, String>("no answer in 5 s".into());
        let rows: Vec<Value> = (0..25).map(|i| json!({ "sumOpenInterest": format!("{}", 1000 + i * 10), "sumOpenInterestValue": "5000" })).collect();
        let mut feeds = DerivativeFeeds {
            ticker: Ok(json!({ "priceChangePercent": "-1.5" })),
            premium: Ok(json!({ "lastFundingRate": "0.00010000", "markPrice": "100.5", "nextFundingTime": 7 })),
            oi_history: Ok(json!(rows)),
            accounts: Ok(json!([{ "longShortRatio": "2.5" }])),
            top_accounts: Ok(json!([])),
            taker: dead(), bybit: dead(), okx_funding: dead(), okx_oi: dead(),
        };
        let read = derivatives_json("BTCUSDT", &feeds).unwrap();
        assert_eq!(read["change24hPct"], -1.5);
        assert_eq!(read["funding"], json!({ "lastRate": 0.0001, "nextFundingTimeMs": 7 }));
        assert!((read["openInterest"]["change24hPct"].as_f64().unwrap() - 24.0).abs() < 1e-9);
        assert_eq!(read["crowding"]["longShortAccounts"], 2.5);
        assert!(read["crowding"]["topTraderLongShort"].is_null() && read["venues"]["okx"]["openInterestUsd"].is_null());
        let named: Vec<&str> = read["missing"].as_array().unwrap().iter().map(|m| m["feed"].as_str().unwrap()).collect();
        assert_eq!(named, ["top trader long/short", "taker buy/sell", "Bybit funding", "Bybit open interest", "OKX funding", "OKX open interest"]);

        feeds.oi_history = Ok(json!(rows[20..]));
        assert!(derivatives_json("BTCUSDT", &feeds).unwrap()["openInterest"]["change24hPct"].is_null(), "five hours are not a day");
        (feeds.premium, feeds.oi_history) = (dead(), dead());
        assert!(derivatives_json("BTCUSDT", &feeds).is_err(), "nothing answered");
    }

    #[test]
    fn symbol_and_interval_validation_guards_inputs() {
        assert_eq!(validate_symbol("btcusdt").unwrap(), "BTCUSDT");
        assert!(validate_symbol("BTC/USDT").is_err());
        assert!(validate_symbol("AB").is_err());
        assert!(validate_symbol("BTC?foo=1").is_err());

        assert_eq!(validate_interval("4h").unwrap(), "4h");
        assert!(validate_interval("7h").is_err());
    }

    #[test]
    fn binance_klines_parse_into_august_candle_schema() {
        let raw = json!([
            [1700000000000i64, "70000.5", "70500.0", "69800.0", "70250.25", "1234.5", 1700003599999i64, "86500000", 5000, "650.2", "45600000", "0"],
            [1700003600000i64, "70250.25", "70600.0", "70100.0", "70400.0", "980.0", 1700007199999i64, "69000000", 4100, "510.0", "35900000", "0"]
        ]);
        let parsed = parse_binance_klines(&raw).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0]["time"], 1700000000);
        assert_eq!(parsed[0]["open"], 70000.5);
        assert_eq!(parsed[0]["close"], 70250.25);
        assert_eq!(parsed[0]["volume"], 1234.5);
        assert_eq!(parsed[0]["takerBuyVolume"], 650.2);
        assert_eq!(parsed[1]["time"], 1700003600);
    }

    #[test]
    fn empty_or_malformed_klines_fail_cleanly() {
        assert!(parse_binance_klines(&json!([])).is_err());
        assert!(parse_binance_klines(&json!([["bad"]])).is_err());
        assert!(parse_binance_klines(&json!({"code": -1121})).is_err());
    }
}
