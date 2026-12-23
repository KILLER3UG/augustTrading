//! Keyless public crypto market data fetch (Binance USDT-M Futures public REST).
//!
//! Used by `august-cli market`, `quant ... --live`, and `august_offline_market`
//! so an agent or shell can pull live OHLCV candles, mark price, and funding
//! even when the August desktop window is closed.
//!
//! Security:
//! - Hardcoded public HTTPS hosts only (`fapi.binance.com`, fallback `fapi1.binance.com`).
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

    let client = GuardedClient::new(GuardOptions {
        allow_loopback: false,
        max_body_bytes: 8 * 1024 * 1024,
        timeout: Some(Duration::from_secs(15)),
        user_agent: Some(format!("august-cli/{}", env!("CARGO_PKG_VERSION"))),
    })
    .map_err(|e| format!("http client: {e}"))?;

    let mut last_err = String::new();
    for host in PUBLIC_HOSTS {
        let klines_url =
            format!("https://{host}/fapi/v1/klines?symbol={symbol}&interval={interval}&limit={limit}");
        match fetch_json(&client, &klines_url).await {
            Ok(raw_klines) => {
                let candles = match parse_binance_klines(&raw_klines) {
                    Ok(c) => c,
                    Err(err) => {
                        last_err = format!("{host}: {err}");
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
                last_err = err;
            }
        }
    }

    Err(format!(
        "failed to fetch public market data for {symbol} ({interval}): {last_err}"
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
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("tokio runtime: {e}"))?;
    rt.block_on(fetch_public_market_async(&symbol, interval, bars))
}

#[cfg(test)]
mod tests {
    use super::*;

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
