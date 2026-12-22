//! The quant wire: each function is a thin adapter over `august_core`,
//! converting camelCase JSON (the renderer's shapes) to the core types and the
//! core reads back to the JSON the TypeScript functions returned.
//!
//! ONE adapter for every caller: the Tauri `quant_*` commands wrap these, and
//! the native `august-cli` / `august-mcp` offline tools call them directly, so
//! a desk read and a shell read can never disagree.
//!
//! Nothing here re-implements a calculation. A missing or malformed argument
//! is a `String` error; a legitimate "no read" (an open signal, a degenerate
//! profile) is JSON `null`, the same value the TS function returns.

use std::collections::HashSet;

use serde::Deserialize;
use serde_json::{json, Value};

use august_core::amt::{self, AmtInput, AmtSnapshot, StreakState};
use august_core::csv_import;
use august_core::indicators::{self, VwapCandle};
use august_core::market::{self, Kline};
use august_core::replay::{self, ReplayDirection, SetupReplayInput, SetupReplayResult};
use august_core::signals::{self, SignalBracket, SignalCandle};

/// One candle as the renderer sends it (`types/message.Kline`): camelCase
/// `takerBuyVolume`, optional for rows cached before the CVD detector.
#[derive(Debug, Clone, Copy, Deserialize)]
struct WireKline {
    time: f64,
    open: f64,
    high: f64,
    low: f64,
    close: f64,
    #[serde(default)]
    volume: f64,
    #[serde(rename = "takerBuyVolume", alias = "taker_buy_volume", default)]
    taker_buy_volume: Option<f64>,
}

impl From<WireKline> for Kline {
    fn from(candle: WireKline) -> Self {
        Self {
            time: candle.time,
            open: candle.open,
            high: candle.high,
            low: candle.low,
            close: candle.close,
            volume: candle.volume,
            taker_buy_volume: candle.taker_buy_volume,
        }
    }
}

pub fn klines(value: Value) -> Result<Vec<Kline>, String> {
    let wire: Vec<WireKline> =
        serde_json::from_value(value).map_err(|error| format!("candles: {error}"))?;
    Ok(wire.into_iter().map(Kline::from).collect())
}

fn signal_candles(value: Value) -> Result<Vec<SignalCandle>, String> {
    serde_json::from_value(value).map_err(|error| format!("candles: {error}"))
}

fn current_time_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

// ─── setup replay ──────────────────────────────────────────────────────────

/// `SetupReplayInput` as the renderer sends it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireReplayInput {
    symbol: String,
    interval: String,
    setup: String,
    #[serde(default)]
    direction: Option<String>,
    #[serde(default)]
    lookback_bars: Option<f64>,
    #[serde(default)]
    stop_atr_mult: Option<f64>,
    #[serde(default)]
    target_r: Option<f64>,
    #[serde(default)]
    max_hold_bars: Option<f64>,
}

fn replay_direction(raw: Option<&str>) -> ReplayDirection {
    match raw {
        Some("Long") => ReplayDirection::Long,
        Some("Short") => ReplayDirection::Short,
        _ => ReplayDirection::Both,
    }
}

fn replay_json(result: SetupReplayResult) -> Value {
    match result {
        SetupReplayResult::Success(read) => {
            let occurrences: Vec<Value> = read
                .recent_occurrences
                .iter()
                .map(|occurrence| {
                    json!({
                        "triggerTime": occurrence.trigger_time,
                        "entryTime": occurrence.entry_time,
                        "direction": occurrence.direction.as_str(),
                        "entry": occurrence.entry,
                        "stop": occurrence.stop,
                        "target": occurrence.target,
                        "exitReason": occurrence.exit_reason.as_str(),
                        "barsHeld": occurrence.bars_held,
                        "grossR": occurrence.gross_r,
                        "netR": occurrence.net_r,
                        "mfeR": occurrence.mfe_r,
                        "maeR": occurrence.mae_r,
                    })
                })
                .collect();
            let mut out = json!({
                "ok": true,
                "setup": read.setup.as_str(),
                "symbol": read.symbol,
                "interval": read.interval,
                "direction": read.direction.as_str(),
                "barsScanned": read.bars_scanned,
                "sampleCount": read.sample_count,
                "wins": read.wins,
                "losses": read.losses,
                "targetHits": read.target_hits,
                "stopHits": read.stop_hits,
                "timeouts": read.timeouts,
                "winRate": read.win_rate,
                "wilson95Ci": read.wilson95_ci.map(|ci| json!({ "low": ci.low, "high": ci.high })),
                "grossExpectancyR": read.gross_expectancy_r,
                "netExpectancyR": read.net_expectancy_r,
                "roundTripFeeRate": read.round_trip_fee_rate,
                "medianMfeR": read.median_mfe_r,
                "medianMaeR": read.median_mae_r,
                "avgBarsToResolve": read.avg_bars_to_resolve,
                "sufficientSample": read.sufficient_sample,
                "recentOccurrences": occurrences,
            });
            if let Some(warning) = read.warning {
                out["warning"] = json!(warning);
            }
            out
        }
        SetupReplayResult::Error(error) => {
            let kind = match error.error {
                replay::ReplayErrorKind::UnknownSetup => "unknown_setup",
                replay::ReplayErrorKind::InsufficientCandles => "insufficient_candles",
            };
            let mut out = json!({ "ok": false, "error": kind, "message": error.message });
            if let Some(setups) = error.supported_setups {
                out["supportedSetups"] = json!(setups);
            }
            out
        }
    }
}

/// `runSetupReplay(candles, input)`: the historical setup micro-backtest.
pub fn quant_setup_replay(candles: Value, input: Value) -> Result<Value, String> {
    let candles = klines(candles)?;
    let wire: WireReplayInput = parse(input, "input")?;
    let input = SetupReplayInput {
        symbol: wire.symbol,
        interval: wire.interval,
        setup: wire.setup,
        direction: wire.direction.as_deref().map(|raw| replay_direction(Some(raw))),
        lookback_bars: wire.lookback_bars,
        stop_atr_mult: wire.stop_atr_mult,
        target_r: wire.target_r,
        max_hold_bars: wire.max_hold_bars,
    };
    Ok(replay_json(replay::run_setup_replay(&candles, &input)))
}

/// `parseExchangeFillsCsv(text, existingTradeLog)`: a dry-run import that
/// persists nothing. The core row type is write-only, so the existing journal
/// crosses the wire as the ids it owns; rows already there are moved from
/// `rows` into `duplicateCount`, exactly as the core's own dedupe would.
pub fn quant_csv_import(text: String, existing_ids: Option<Vec<String>>) -> Value {
    let mut result = csv_import::parse_exchange_fills_csv(&text, &[]);
    if let Some(ids) = existing_ids {
        let known: HashSet<String> = ids.into_iter().collect();
        let before = result.rows.len();
        result.rows.retain(|row| !known.contains(&row.id));
        result.duplicate_count += before - result.rows.len();
    }
    serde_json::to_value(result).unwrap_or(Value::Null)
}

/// `resolveSignal(signal, coarse, drill, now)`: a terminal draft, or null while
/// the signal is still open.
pub fn quant_resolve_signal(
    signal: Value,
    coarse: Value,
    drill: Option<Value>,
    now: Option<i64>,
) -> Result<Value, String> {
    let signal: SignalBracket =
        serde_json::from_value(signal).map_err(|error| format!("signal: {error}"))?;
    let coarse = signal_candles(coarse)?;
    let drill = match drill {
        Some(value) => signal_candles(value)?,
        None => Vec::new(),
    };
    let now = now.unwrap_or_else(current_time_ms);
    let draft = signals::resolve_signal(&signal, &coarse, &drill, now);
    Ok(draft.map_or(Value::Null, |draft| serde_json::to_value(draft).unwrap_or(Value::Null)))
}

/// `baseRateFor(signal, candles)`: what the same bracket did at every entry on
/// this tape, or null when the tape or the bracket cannot support a sample.
pub fn quant_base_rate(signal: Value, candles: Value) -> Result<Value, String> {
    let signal: SignalBracket =
        serde_json::from_value(signal).map_err(|error| format!("signal: {error}"))?;
    let candles = signal_candles(candles)?;
    let read = signals::base_rate_for(&signal, &candles);
    Ok(read.map_or(Value::Null, |read| serde_json::to_value(read).unwrap_or(Value::Null)))
}

/// `buildVolumeProfile(candles, { bins })`: the tool-grade profile, or null for
/// fewer than five candles / a degenerate range / no volume.
pub fn quant_volume_profile(candles: Value, bins: Option<usize>) -> Result<Value, String> {
    let candles = klines(candles)?;
    let read = market::build_volume_profile(&candles, market::VolumeProfileOptions { bins });
    Ok(read.map_or(Value::Null, profile_json))
}

fn series_json(series: &[Option<f64>]) -> Value {
    serde_json::to_value(series).unwrap_or(Value::Null)
}

fn profile_json(read: market::VolumeProfileRead) -> Value {
    let bins: Vec<Value> = read
        .bins
        .iter()
        .map(|bin| {
            let mut out = json!({
                "priceLow": bin.price_low,
                "priceHigh": bin.price_high,
                "volume": bin.volume,
            });
            if let Some(buy) = bin.buy_volume {
                out["buyVolume"] = json!(buy);
            }
            out
        })
        .collect();
    let nodes = |nodes: &[market::ProfileNode]| -> Value {
        Value::Array(nodes.iter().map(|node| json!({ "price": node.price, "volume": node.volume })).collect())
    };
    json!({
        "bins": bins,
        "poc": read.poc,
        "valueAreaHigh": read.value_area_high,
        "valueAreaLow": read.value_area_low,
        "hvn": nodes(&read.hvn),
        "lvn": nodes(&read.lvn),
        "developingPoc": read.developing_poc.map(|poc| json!({
            "early": poc.early,
            "now": poc.now,
            "migration": poc.migration.as_str(),
        })),
        "totalVolume": read.total_volume,
        "buySellKnown": read.buy_sell_known,
    })
}

// ─── indicators ─────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct ValuesPeriod {
    values: Vec<f64>,
    period: usize,
}

#[derive(Deserialize)]
struct ClosesPeriod {
    closes: Vec<f64>,
    #[serde(default = "default_rsi_period")]
    period: usize,
}

fn default_rsi_period() -> usize {
    14
}

#[derive(Deserialize)]
struct AtrInput {
    highs: Vec<f64>,
    lows: Vec<f64>,
    closes: Vec<f64>,
    #[serde(default = "default_rsi_period")]
    period: usize,
}

#[derive(Deserialize)]
struct BollingerInput {
    closes: Vec<f64>,
    #[serde(default = "default_bollinger_period")]
    period: usize,
    #[serde(default = "default_bollinger_mult")]
    mult: f64,
}

fn default_bollinger_period() -> usize {
    20
}

fn default_bollinger_mult() -> f64 {
    2.0
}

#[derive(Deserialize)]
struct MacdInput {
    closes: Vec<f64>,
    #[serde(default = "default_macd_fast")]
    fast: usize,
    #[serde(default = "default_macd_slow")]
    slow: usize,
    #[serde(default = "default_macd_signal")]
    signal: usize,
}

fn default_macd_fast() -> usize {
    12
}
fn default_macd_slow() -> usize {
    26
}
fn default_macd_signal() -> usize {
    9
}

#[derive(Deserialize)]
struct TsiInput {
    closes: Vec<f64>,
    #[serde(default = "default_tsi_long")]
    long: usize,
    #[serde(default = "default_tsi_short")]
    short: usize,
    #[serde(default = "default_tsi_signal")]
    signal: usize,
}

fn default_tsi_long() -> usize {
    25
}
fn default_tsi_short() -> usize {
    13
}
fn default_tsi_signal() -> usize {
    13
}

#[derive(Deserialize)]
struct WireVwapCandle {
    time: f64,
    high: f64,
    low: f64,
    close: f64,
    #[serde(default)]
    volume: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VwapInput {
    candles: Vec<WireVwapCandle>,
    #[serde(default)]
    anchor_time: Option<f64>,
}

fn parse<T: for<'de> Deserialize<'de>>(input: Value, what: &str) -> Result<T, String> {
    serde_json::from_value(input).map_err(|error| format!("{what}: {error}"))
}

/// One entry point for the chart indicator set: `kind` names the TS function
/// and `input` is its argument object.
pub fn quant_indicators(kind: String, input: Value) -> Result<Value, String> {
    match kind.as_str() {
        "sma" => {
            let args: ValuesPeriod = parse(input, "sma")?;
            Ok(series_json(&indicators::sma_series(&args.values, args.period)))
        }
        "ema" => {
            let args: ValuesPeriod = parse(input, "ema")?;
            Ok(series_json(&indicators::ema_series(&args.values, args.period)))
        }
        "rsi" => {
            let args: ClosesPeriod = parse(input, "rsi")?;
            Ok(series_json(&indicators::rsi_series(&args.closes, args.period)))
        }
        "atr" => {
            let args: AtrInput = parse(input, "atr")?;
            Ok(series_json(&indicators::atr_series(
                &args.highs,
                &args.lows,
                &args.closes,
                args.period,
            )))
        }
        "bollinger" => {
            let args: BollingerInput = parse(input, "bollinger")?;
            let read = indicators::bollinger_series(&args.closes, args.period, args.mult);
            Ok(json!({
                "mid": series_json(&read.mid),
                "upper": series_json(&read.upper),
                "lower": series_json(&read.lower),
            }))
        }
        "macd" => {
            let args: MacdInput = parse(input, "macd")?;
            let read = indicators::macd_series(&args.closes, args.fast, args.slow, args.signal);
            Ok(json!({
                "macd": series_json(&read.macd),
                "signal": series_json(&read.signal),
                "histogram": series_json(&read.histogram),
            }))
        }
        "tsi" => {
            let args: TsiInput = parse(input, "tsi")?;
            let read = indicators::tsi_series(&args.closes, args.long, args.short, args.signal);
            Ok(json!({
                "tsi": series_json(&read.tsi),
                "signal": series_json(&read.signal),
            }))
        }
        "vwap" => {
            let args: VwapInput = parse(input, "vwap")?;
            let candles: Vec<VwapCandle> = args
                .candles
                .into_iter()
                .map(|candle| VwapCandle {
                    time: candle.time,
                    high: candle.high,
                    low: candle.low,
                    close: candle.close,
                    volume: candle.volume,
                })
                .collect();
            Ok(series_json(&indicators::vwap_series(&candles, args.anchor_time)))
        }
        other => Err(format!("unknown indicator \"{other}\"")),
    }
}

/// The candle series of one AMT read. Only `setup` is required; the detector
/// names every series that is missing.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct AmtCandles {
    setup: Value,
    trigger: Value,
    four_hour: Value,
    btc_setup: Value,
    btc_trigger: Value,
    btc_four_hour: Value,
}

/// The AMT detector over candles the caller already fetched (closed bars only).
pub fn amt_snapshot_from_candles(
    symbol: &str,
    tf_setup: &str,
    tf_trigger: &str,
    streak: StreakState,
    candles: Value,
    asof_ms: Option<i64>,
) -> Result<AmtSnapshot, String> {
    let wire: AmtCandles = serde_json::from_value(candles).map_err(|error| format!("candles: {error}"))?;
    let series = |key: &str, value: Value| -> Result<Vec<Kline>, String> {
        if value.is_null() {
            return Ok(Vec::new());
        }
        klines(value).map_err(|error| format!("candles.{key}: {error}"))
    };
    let setup = series("setup", wire.setup)?;
    if setup.is_empty() {
        return Err("candles.setup: the setup timeframe series is required".into());
    }
    let mut input = AmtInput::new(symbol, setup, series("trigger", wire.trigger)?, series("four_hour", wire.four_hour)?)
        .with_btc(
            series("btc_setup", wire.btc_setup)?,
            series("btc_trigger", wire.btc_trigger)?,
            series("btc_four_hour", wire.btc_four_hour)?,
        )
        .with_streak(streak.consecutive_wins, streak.consecutive_losses);
    input.tf_setup = tf_setup.to_string();
    input.tf_trigger = tf_trigger.to_string();
    if let Some(asof) = asof_ms {
        input = input.with_asof(asof);
    }
    amt::detect(&input)
}

/// The snapshot as every caller emits it: the HANDOFF D1 fields plus `ok: true`.
pub fn amt_snapshot_json(snapshot: &AmtSnapshot) -> Result<Value, String> {
    let mut value = serde_json::to_value(snapshot).map_err(|error| format!("snapshot: {error}"))?;
    if let Some(map) = value.as_object_mut() {
        map.insert("ok".into(), json!(true));
    }
    Ok(value)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AmtRequest {
    symbol: String,
    tf_setup: String,
    tf_trigger: String,
    #[serde(default)]
    consecutive_wins: u32,
    #[serde(default)]
    consecutive_losses: u32,
    #[serde(default)]
    asof_ms: Option<i64>,
    candles: Value,
}

/// `runAmtSnapshot(input)`: the deterministic AMT auction snapshot.
pub fn quant_amt_snapshot(input: Value) -> Result<Value, String> {
    let request: AmtRequest = serde_json::from_value(input).map_err(|error| format!("input: {error}"))?;
    let streak = StreakState {
        consecutive_wins: request.consecutive_wins,
        consecutive_losses: request.consecutive_losses,
    };
    let snapshot = amt_snapshot_from_candles(
        &request.symbol,
        &request.tf_setup,
        &request.tf_trigger,
        streak,
        request.candles,
        request.asof_ms,
    )?;
    amt_snapshot_json(&snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candle(time: i64, open: f64, high: f64, low: f64, close: f64) -> Value {
        json!({ "time": time, "open": open, "high": high, "low": low, "close": close })
    }

    #[test]
    fn quant_amt_snapshot_reads_camel_case_input_and_names_a_bad_series() {
        let bars: Vec<Value> = (0..60)
            .map(|i| json!({ "time": 1_700_000_000_000_i64 + i * 1_800_000, "open": 100.0, "high": 100.5, "low": 99.5, "close": 100.0, "volume": 10.0, "takerBuyVolume": 5.0 }))
            .collect();
        let request = |candles: Value| {
            json!({ "symbol": "SOLUSDT", "tfSetup": "30m", "tfTrigger": "15m", "consecutiveLosses": 3, "candles": candles })
        };
        let read = quant_amt_snapshot(request(json!({ "setup": bars }))).unwrap();
        assert_eq!(read["asset"], "SOLUSDT");
        assert_eq!(read["action"], "PAUSE_TRADING", "the journal streak reaches the detector");
        assert_eq!(read["ok"], true);
        let missing = quant_amt_snapshot(request(json!({}))).unwrap_err();
        assert!(missing.contains("candles.setup"), "{missing}");
        let bad = quant_amt_snapshot(request(json!({ "setup": bars, "trigger": [{ "open": 1 }] }))).unwrap_err();
        assert!(bad.contains("candles.trigger"), "{bad}");
    }

    #[test]
    fn wire_klines_carry_the_camel_case_taker_buy_volume() {
        let read = klines(json!([
            { "time": 1, "open": 1, "high": 2, "low": 0.5, "close": 1.5, "volume": 10, "takerBuyVolume": 4 }
        ]))
        .unwrap();
        assert_eq!(read.len(), 1);
        assert_eq!(read[0].taker_buy_volume, Some(4.0));
        assert_eq!(read[0].volume, 10.0);
    }

    #[test]
    fn volume_profile_serialises_the_typescript_field_names() {
        let candles = json!([
            { "time": 0, "open": 100, "high": 101, "low": 99, "close": 100, "volume": 5 },
            { "time": 1, "open": 101, "high": 102, "low": 100, "close": 101, "volume": 5 },
            { "time": 2, "open": 102, "high": 103, "low": 101, "close": 102, "volume": 5 },
            { "time": 3, "open": 103, "high": 104, "low": 102, "close": 103, "volume": 5 },
            { "time": 4, "open": 104, "high": 105, "low": 103, "close": 104, "volume": 5 }
        ]);
        let read = quant_volume_profile(candles, Some(8)).unwrap();
        assert!(read["bins"].is_array());
        assert!(read["valueAreaHigh"].is_number());
        assert!(read["valueAreaLow"].is_number());
        assert!(read["buySellKnown"].is_boolean());
        assert!(read["bins"][0].get("priceLow").is_some());
    }

    #[test]
    fn volume_profile_refuses_a_thin_window() {
        let candles = json!([{ "time": 0, "open": 1, "high": 2, "low": 0, "close": 1, "volume": 1 }]);
        assert_eq!(quant_volume_profile(candles, None).unwrap(), Value::Null);
    }

    #[test]
    fn resolve_signal_returns_null_while_open_and_a_draft_once_closed() {
        let signal = json!({
            "direction": "long", "entry": 100, "stop": 99, "target": 101,
            "emittedAt": 0, "expiresAt": 600_000
        });
        // A bar that never trades down to the entry leaves the signal open.
        let quiet = json!([candle(0, 100.8, 101.0, 100.2, 100.5)]);
        assert_eq!(
            quant_resolve_signal(signal.clone(), quiet, None, Some(300_000)).unwrap(),
            Value::Null
        );
        // One coarse bar touching only the target resolves the trade.
        let winner = json!([candle(0, 100.0, 101.2, 99.5, 101.0)]);
        let closed =
            quant_resolve_signal(signal, winner, None, Some(900_000)).unwrap();
        assert_eq!(closed["status"], "won");
    }

    #[test]
    fn base_rate_returns_a_sample_or_null() {
        let signal = json!({
            "direction": "long", "entry": 100, "stop": 99, "target": 101,
            "emittedAt": 0, "expiresAt": 600_000
        });
        let candles = json!([
            candle(0, 100.0, 200.0, 99.5, 100.0),
            candle(300_000, 100.0, 100.1, 99.9, 100.0),
            candle(600_000, 100.0, 100.1, 99.9, 100.0),
            candle(900_000, 100.0, 100.1, 99.9, 100.0)
        ]);
        let read = quant_base_rate(signal, candles).unwrap();
        assert!(read["samples"].is_number());
        assert!(read["hitRate"].is_number());
    }

    const PAPER_CSV: &str =
        include_str!("../../august-core/tests/fixtures/paper_csv.json");

    fn fixture_case(doc: &str, name: &str) -> Value {
        let doc: Value = serde_json::from_str(doc).unwrap();
        doc["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|case| case["name"] == name)
            .cloned()
            .unwrap_or_else(|| panic!("fixture case {name} missing"))
    }

    /// JSON-level equality: JS has one number type, so `0` and `0.0` are the
    /// same value after the renderer parses the payload. Rust keeps them
    /// distinct in `serde_json::Number`, so compare through `f64`.
    fn canonical(value: &Value) -> Value {
        match value {
            Value::Number(number) => {
                let float = number.as_f64().unwrap_or(0.0);
                if float.fract() == 0.0 && float.abs() < 9_007_199_254_740_992.0 {
                    json!(float as i64)
                } else {
                    json!(float)
                }
            }
            Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
            Value::Object(map) => Value::Object(
                map.iter()
                    .map(|(key, item)| (key.clone(), canonical(item)))
                    .collect(),
            ),
            other => other.clone(),
        }
    }

    #[test]
    fn csv_import_matches_the_parity_fixture() {
        for name in ["csv-binance-two-rows", "csv-generic-quoted-notes", "csv-posside-wins"] {
            let case = fixture_case(PAPER_CSV, name);
            let text = case["input"].as_str().unwrap().to_string();
            assert_eq!(
                canonical(&quant_csv_import(text, None)),
                canonical(&case["expected"]),
                "{name}"
            );
        }
    }

    #[test]
    fn csv_import_moves_rows_the_journal_already_owns_into_duplicates() {
        let case = fixture_case(PAPER_CSV, "csv-binance-two-rows");
        let text = case["input"].as_str().unwrap().to_string();
        let first = quant_csv_import(text.clone(), None);
        let ids: Vec<String> = first["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_str().unwrap().to_string())
            .collect();
        let again = quant_csv_import(text, Some(ids.clone()));
        assert_eq!(again["rows"], json!([]));
        assert_eq!(again["duplicateCount"].as_u64().unwrap(), ids.len() as u64);
    }

    const MARKET_REPLAY: &str =
        include_str!("../../august-core/tests/fixtures/market_replay.json");
    const SIGNALS: &str = include_str!("../../august-core/tests/fixtures/signals.json");
    const BAR_MS: f64 = 300_000.0;
    const T0: f64 = 2_000_000_000_000.0;

    fn replay_bars() -> Value {
        let bars: Vec<Value> = (0..60)
            .map(|i| {
                let (open, high, low, close) = match i {
                    39 => (98.0, 99.0, 93.0, 94.0),
                    40 => (94.0, 97.0, 93.5, 96.0),
                    41 => (96.0, 120.0, 80.0, 115.0),
                    _ => (100.0, 101.0, 95.0, 100.0),
                };
                json!({
                    "time": i as f64 * BAR_MS,
                    "open": open, "high": high, "low": low, "close": close, "volume": 10
                })
            })
            .collect();
        json!(bars)
    }

    #[test]
    fn setup_replay_matches_the_parity_fixture() {
        let case = fixture_case(MARKET_REPLAY, "replay-stop-first");
        let read = quant_setup_replay(replay_bars(), case["input"].clone()).unwrap();
        assert_eq!(read, case["expected"]);
    }

    #[test]
    fn setup_replay_errors_carry_the_typescript_shape() {
        let case = fixture_case(MARKET_REPLAY, "replay-stop-first");
        let mut unknown = case["input"].clone();
        unknown["setup"] = json!("magic_unicorn");
        let read = quant_setup_replay(replay_bars(), unknown).unwrap();
        assert_eq!(read["ok"], false);
        assert_eq!(read["error"], "unknown_setup");
        assert!(read["supportedSetups"].is_array());

        let short: Vec<Value> = replay_bars()
            .as_array()
            .unwrap()
            .iter()
            .take(39)
            .cloned()
            .collect();
        let read = quant_setup_replay(json!(short), case["input"].clone()).unwrap();
        assert_eq!(read["ok"], false);
        assert_eq!(read["error"], "insufficient_candles");
    }

    #[test]
    fn resolve_signal_matches_the_parity_fixture() {
        let case = fixture_case(SIGNALS, "won-long-excursion");
        let signal = json!({
            "direction": "Long", "entry": 100, "stop": 95, "target": 110,
            "emittedAt": T0 as i64, "expiresAt": (T0 + 2.0 * BAR_MS) as i64
        });
        let coarse: Vec<Value> = case["input"]["bars"]
            .as_array()
            .unwrap()
            .iter()
            .enumerate()
            .map(|(i, bar)| {
                let bar = bar.as_array().unwrap();
                json!({
                    "time": T0 as i64 + i as i64 * BAR_MS as i64,
                    "open": bar[0], "high": bar[1], "low": bar[2], "close": bar[3]
                })
            })
            .collect();
        let read = quant_resolve_signal(
            signal,
            json!(coarse),
            None,
            Some((T0 + 10.0 * BAR_MS) as i64),
        )
        .unwrap();
        assert_eq!(canonical(&read), canonical(&case["expected"]));
    }

    #[test]
    fn base_rate_matches_the_parity_fixture() {
        let case = fixture_case(SIGNALS, "base-rate-next-open");
        let signal = json!({
            "direction": "Long", "entry": 100, "stop": 99, "target": 101,
            "emittedAt": T0 as i64, "expiresAt": (T0 + 2.0 * BAR_MS) as i64
        });
        let read = quant_base_rate(signal, case["input"]["candles"].clone()).unwrap();
        assert_eq!(canonical(&read), canonical(&case["expected"]));
    }

    #[test]
    fn indicators_dispatch_each_kind() {        let sma = quant_indicators("sma".into(), json!({ "values": [1, 2, 3, 4, 5, 6], "period": 5 })).unwrap();
        assert_eq!(sma, json!([null, null, null, null, 3.0, 4.0]));
        let macd = quant_indicators("macd".into(), json!({ "closes": [1, 2, 3, 4, 5] })).unwrap();
        assert!(macd["macd"].is_array() && macd["signal"].is_array() && macd["histogram"].is_array());
        let vwap = quant_indicators(
            "vwap".into(),
            json!({
                "candles": [
                    { "time": 0, "high": 101, "low": 99, "close": 100, "volume": 2 },
                    { "time": 3600, "high": 103, "low": 101, "close": 102, "volume": 2 }
                ]
            }),
        )
        .unwrap();
        assert_eq!(vwap[0], json!(100.0));
        assert!(quant_indicators("nope".into(), json!({})).is_err());
    }
}