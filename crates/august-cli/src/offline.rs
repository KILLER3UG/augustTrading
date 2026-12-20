//! Work that needs no running desk: the quant cores (through the same wire
//! adapter the desktop app's `quant_*` commands use) and READ-ONLY store
//! reads.
//!
//! The store is the trader's whole local state, provider configs included.
//! Two guards keep a credential from ever leaving through here:
//! 1. a key that names a credential is refused outright (list hides it, read
//!    refuses it with the reason);
//! 2. any JSON value that IS read has every credential-named field redacted,
//!    so a key with a harmless name cannot carry one out either.

use std::path::Path;

use serde_json::{json, Map, Value};

use august_core::market::{compute_trade_math, Direction, Kline, TradeMathInput};
use august_runtime::market_fetch;
use august_runtime::quant_wire;
use august_runtime::store::Store;

// ─── public market fetch (keyless, desk may be closed) ──────────────────────

/// `august market <SYMBOL>`: keyless public Binance USDT-M Futures candles +
/// mark price + funding rate via `august_runtime::market_fetch`.
pub fn market(symbol: &str, interval: &str, bars: usize) -> Result<Value, String> {
    market_fetch::fetch_public_market_blocking(symbol, interval, bars)
}

// ─── quant ──────────────────────────────────────────────────────────────────

/// `august quant replay`: the setup micro-backtest over a candle file.
pub fn replay(candles: Value, setup: &str, symbol: &str, interval: &str, direction: Option<&str>) -> Result<Value, String> {
    let mut input = json!({ "symbol": symbol, "interval": interval, "setup": setup });
    if let Some(direction) = direction {
        input["direction"] = json!(direction);
    }
    quant_wire::quant_setup_replay(candles, input)
}

/// `august quant csv-import`: a dry-run parse of an exchange fills export.
/// Nothing is written — the journal is the app's, not the shell's.
pub fn csv_import(text: &str) -> Value {
    quant_wire::quant_csv_import(text.to_owned(), None)
}

fn closes_of(candles: &[Value], field: &str) -> Vec<f64> {
    candles.iter().map(|c| c.get(field).and_then(Value::as_f64).unwrap_or(f64::NAN)).collect()
}

fn last_value(series: &Value) -> Value {
    series
        .as_array()
        .and_then(|values| values.iter().rev().find(|v| !v.is_null()).cloned())
        .unwrap_or(Value::Null)
}

/// `august quant indicators`: the latest value of each chart indicator over a
/// candle file (full series stay inside the app; a shell wants the read).
pub fn indicators(candles: Value) -> Result<Value, String> {
    let rows = candles.as_array().ok_or("candles: expected a JSON array of {time, open, high, low, close, volume}")?;
    if rows.is_empty() {
        return Err("candles: the array is empty".into());
    }
    let closes = closes_of(rows, "close");
    let highs = closes_of(rows, "high");
    let lows = closes_of(rows, "low");
    let run = |kind: &str, input: Value| quant_wire::quant_indicators(kind.to_owned(), input);
    let bollinger = run("bollinger", json!({ "closes": closes }))?;
    let macd = run("macd", json!({ "closes": closes }))?;
    let tsi = run("tsi", json!({ "closes": closes }))?;
    Ok(json!({
        "bars": rows.len(),
        "lastClose": closes.last(),
        "sma20": last_value(&run("sma", json!({ "values": closes, "period": 20 }))?),
        "ema20": last_value(&run("ema", json!({ "values": closes, "period": 20 }))?),
        "ema50": last_value(&run("ema", json!({ "values": closes, "period": 50 }))?),
        "rsi14": last_value(&run("rsi", json!({ "closes": closes, "period": 14 }))?),
        "atr14": last_value(&run("atr", json!({ "highs": highs, "lows": lows, "closes": closes, "period": 14 }))?),
        "bollinger": { "mid": last_value(&bollinger["mid"]), "upper": last_value(&bollinger["upper"]), "lower": last_value(&bollinger["lower"]) },
        "macd": { "macd": last_value(&macd["macd"]), "signal": last_value(&macd["signal"]), "histogram": last_value(&macd["histogram"]) },
        "tsi": { "tsi": last_value(&tsi["tsi"]), "signal": last_value(&tsi["signal"]) },
        "vwap": last_value(&run("vwap", json!({ "candles": candles }))?),
    }))
}

/// `august quant resolve-signal`: `{signal, coarse, drill?, now?}` → the
/// terminal draft, or `null` while the signal is still open.
pub fn resolve_signal(input: Value) -> Result<Value, String> {
    let signal = input.get("signal").cloned().ok_or("input: missing \"signal\"")?;
    let coarse = input.get("coarse").cloned().ok_or("input: missing \"coarse\" candles")?;
    let drill = input.get("drill").cloned().filter(|d| !d.is_null());
    let now = input.get("now").and_then(Value::as_i64);
    quant_wire::quant_resolve_signal(signal, coarse, drill, now)
}

fn parse_klines(candles: Option<Value>) -> Result<Vec<Kline>, String> {
    let Some(val) = candles else {
        return Ok(Vec::new());
    };
    let rows = val.as_array().ok_or("candles: expected a JSON array")?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(Kline {
            time: row.get("time").and_then(Value::as_f64).unwrap_or(0.0),
            open: row.get("open").and_then(Value::as_f64).unwrap_or(f64::NAN),
            high: row.get("high").and_then(Value::as_f64).unwrap_or(f64::NAN),
            low: row.get("low").and_then(Value::as_f64).unwrap_or(f64::NAN),
            close: row.get("close").and_then(Value::as_f64).unwrap_or(f64::NAN),
            volume: row.get("volume").and_then(Value::as_f64).unwrap_or(0.0),
            taker_buy_volume: row.get("takerBuyVolume").and_then(Value::as_f64),
        });
    }
    Ok(out)
}

/// `august quant trade-math`: offline deterministic R:R, taker fee drag,
/// break-even win rate, unified O-170 sizing (`riskAmountUsd` or `riskPercent`
/// of equity), and isolated-margin liquidation estimate via `august_core`.
#[allow(clippy::too_many_arguments)]
pub fn trade_math(
    direction: &str,
    entry: f64,
    stop_loss: f64,
    take_profits: Vec<f64>,
    equity_usd: Option<f64>,
    risk_percent: Option<f64>,
    risk_amount_usd: Option<f64>,
    leverage: Option<f64>,
    candles: Option<Value>,
) -> Result<Value, String> {
    let dir = match direction.trim().to_ascii_lowercase().as_str() {
        "long" | "buy" => Direction::Long,
        "short" | "sell" => Direction::Short,
        other => return Err(format!("direction must be Long or Short (got \"{other}\")")),
    };
    let klines = parse_klines(candles)?;
    let read = compute_trade_math(
        &TradeMathInput {
            direction: dir,
            entry,
            stop_loss,
            take_profits: take_profits.into_iter().map(Some).collect(),
            equity_usd,
            risk_percent,
            risk_amount_usd,
            leverage,
            tp_weights: None,
        },
        &klines,
    )
    .ok_or("trade-math: entry, stop, and targets must be positive finite numbers")?;

    Ok(json!({
        "ok": true,
        "gross": {
            "ratio": read.gross.ratio,
            "risk": read.gross.risk,
            "reward": read.gross.reward,
            "inverted": read.gross.inverted,
        },
        "costs": {
            "costR": read.costs.cost_r,
            "netRewardR": read.costs.net_reward_r,
            "breakEvenWinRatePct": read.costs.break_even_win_rate_pct,
            "slippageModeled": read.costs.slippage_modeled,
        },
        "sizing": {
            "available": read.sizing.available,
            "reason": read.sizing.reason,
            "riskUsd": read.sizing.risk_usd,
            "qty": read.sizing.qty,
            "notionalUsd": read.sizing.notional_usd,
            "leverageNeeded": read.sizing.leverage_needed,
        },
        "liquidation": read.liquidation.map(|l| json!({
            "price": l.price,
            "model": l.model,
            "distanceAtr": l.distance_atr,
            "estimate": l.estimate,
        })),
        "blendedMultiTp": read.blended_multi_tp.map(|b| json!({
            "targetsCount": b.targets_count,
            "weights": b.weights,
            "grossRatio": b.gross_ratio,
            "netRewardR": b.net_reward_r,
        })),
        "atr": read.atr,
    }))
}

// ─── store (read-only) ──────────────────────────────────────────────────────

/// Fragments that mark a key or field as a credential. Matched
/// case-insensitively with `-`/`_`/`.` folded away, so `apiKey`, `api_key`
/// and `API-KEY` are one name.
const SECRET_MARKERS: [&str; 9] = [
    "providerconfigs",
    "credential",
    "secret",
    "token",
    "agentbridge",
    "apikey",
    "password",
    "privatekey",
    "authorization",
];

fn folded(text: &str) -> String {
    text.chars()
        .filter(|c| !matches!(c, '-' | '_' | '.' | ' '))
        .flat_map(char::to_lowercase)
        .collect()
}

/// True when `name` (a store key or a JSON field) names a credential.
pub fn is_secret_name(name: &str) -> bool {
    let name = folded(name);
    SECRET_MARKERS.iter().any(|marker| name.contains(marker))
}

/// Replace every credential-named field's value with `"[redacted]"`, at any
/// depth. Returns how many fields were redacted.
pub fn redact(value: &mut Value) -> usize {
    match value {
        Value::Object(map) => {
            let mut count = 0;
            for (key, field) in map.iter_mut() {
                if is_secret_name(key) && !field.is_null() {
                    *field = json!("[redacted]");
                    count += 1;
                } else {
                    count += redact(field);
                }
            }
            count
        }
        Value::Array(items) => items.iter_mut().map(redact).sum(),
        _ => 0,
    }
}

fn refusal(key: &str) -> String {
    format!("refused: \"{key}\" can hold provider credentials or the agent token; the store tools never read it")
}

/// `august store list [prefix]`: every key, minus the credential ones.
pub fn store_list(root: &Path, prefix: &str) -> Result<Value, String> {
    if is_secret_name(prefix) {
        return Err(refusal(prefix));
    }
    let all = Store::new(root).list(prefix);
    let (hidden, keys): (Vec<String>, Vec<String>) = all.into_iter().partition(|key| is_secret_name(key));
    Ok(json!({ "root": root.display().to_string(), "prefix": prefix, "keys": keys, "hidden": hidden.len() }))
}

/// `august store read <key>`: the stored value (parsed when it is JSON), with
/// credential keys refused and credential fields redacted.
pub fn store_read(root: &Path, key: &str) -> Result<Value, String> {
    if is_secret_name(key) {
        return Err(refusal(key));
    }
    let text = Store::new(root)
        .read(key)
        .map_err(|e| format!("store: {}", e.message()))?
        .ok_or_else(|| format!("no value stored under \"{key}\""))?;
    let mut out = Map::new();
    out.insert("key".into(), json!(key));
    match serde_json::from_str::<Value>(&text) {
        Ok(mut value) => {
            let redacted = redact(&mut value);
            out.insert("value".into(), value);
            out.insert("redacted".into(), json!(redacted));
        }
        Err(_) => {
            if is_secret_name(&text) && text.len() < 4096 {
                return Err(refusal(key));
            }
            out.insert("value".into(), json!(text));
            out.insert("redacted".into(), json!(0));
        }
    }
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_names_are_caught_however_they_are_spelled() {
        for name in ["provider_configs", "providerConfigs", "user/credentials", "apiKey", "API-KEY", "agent-bridge", "refresh_token", "clientSecret"] {
            assert!(is_secret_name(name), "{name}");
        }
        for name in ["trade_log", "conversations/abc", "signals", "preferences/theme"] {
            assert!(!is_secret_name(name), "{name}");
        }
    }

    #[test]
    fn redaction_reaches_every_depth() {
        let mut value = json!({ "name": "OpenAI", "apiKey": "sk-1", "nested": [{ "token": "t", "ok": 1 }] });
        assert_eq!(redact(&mut value), 2);
        assert_eq!(value["apiKey"], "[redacted]");
        assert_eq!(value["nested"][0]["token"], "[redacted]");
        assert_eq!(value["nested"][0]["ok"], 1);
        assert_eq!(value["name"], "OpenAI");
    }
}
