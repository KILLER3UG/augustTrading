//! The MCP server: JSON-RPC 2.0, one message per line, over stdio. Each live tool call is one
//! bridge request, and the desk checks it against the trader's access setting. Offline quant and
//! market tools also work while August is closed.

use serde_json::{json, Value};

use august_core::amt::StreakState;
use august_runtime::{market_fetch, quant_wire};

use crate::amt_snapshot;
use crate::csmf_gate;
use crate::headless;
use crate::offline;
use crate::rpc::Desk;
use crate::workflows;

pub const SUPPORTED_PROTOCOLS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS: &str = "August is the trader's local trading desk. These tools run inside the August desktop app with the trader's notebook, journal and live market data.\n\
The app places no exchange orders: signals, plans, watches, triggers and paper orders are the outputs. The trader decides.\n\
With full access you also work on the trader's screen: draw, change the timeframe or studies, see the chart (inspect_chart_image), arm watches, present plans. A proposal shows a card; only the trader accepts it.\n\
emit_signal may come back HELD with the trader's own rules or the desk's recall record. Read the hold, then call again to commit (or change the call).\n\
Signal procedure (prompt signal_procedure): get_market_packet → swing_structure and sr_zones → get_derivatives or derivatives_state → setup_replay or setup_base_rate → trade_math → emit_signal.\n\
emit_signal carries direction, trigger, entry, stop (the invalidation), target and evidence naming the tool result behind each number.\n\
Refuse (emit no signal, say which step failed) when the evidence is thin: structure and derivatives disagree, no base rate of 5 samples or more, or trade_math marks the plan inverted.\n\
skill_manage needs skill_index first (an earlier call) and skill_view of the target; pass the if_version it showed.\n\
Multi-profile & memory: call profile_setup({\"name\":\"<your-name>\",\"bio\":\"...\",\"trading_style\":\"...\",\"instructions\":\"...\",\"preferred_pairs\":[\"BTCUSDT\"],\"preferred_timeframes\":[\"4h\",\"15m\"]}) once to create/configure your own isolated profile AND automatically bind this session to it (so paper_account, paper_order, emit_signal, signal_list, signal_track_record, and memory_* route to your profile without repeating profile on every call). Use profile_use({\"name\":\"<existing>\"}) to switch your session binding, profile_list to compare every agent's live positions/equity/bio, profile:\"<other>\" to inspect another agent's book or memory, and scope:\"global\" / scope:\"all\" for shared global memory.\n\
Settings: call desk_settings_read({\"section\":\"all\"}) to see every setting in August (secrets masked). Under full access, desk_settings_write({\"section\":\"...\",\"action\":\"...\",\"patch\":{...}}) changes paper limits, pre-trade hooks, instructions, prompts, strategy playbooks, the active model, bots and groups, and can make a backup or switch the profile on screen. Limits on real trades are proposed with settings_update and the trader confirms them. Only the trader changes provider keys and addresses or adds an MCP server.\n\
Live trade watching: call paper_watch({\"action\":\"wait\",\"profile\":\"<your-name>\"}) or run `august-cli watch-trades --profile <your-name>` in the background (0 tokens while waiting) to wake up in <1s on live WebSocket trade events (order_filled, r_milestone, sl_proximity, tp_proximity, profit_giveback, btc_shock, candle_close, position_closed, supervisor_action). Use paper_watch({\"action\":\"configure\",...}) to toggle or tune the in-app Active Trade Supervisor.\n\
The august_offline_* tools work with August closed, on your own candles or public market data; they never touch the trader's journal.";

const LIVE_TIMEOUT_MS: u64 = 70_000;
const QUICK_TIMEOUT_MS: u64 = 20_000;
const ASK_TIMEOUT_MS: u64 = 210_000;

fn tool(name: &str, description: &str, schema: Value) -> Value {
    json!({ "name": name, "description": description, "inputSchema": schema })
}

fn candles_schema() -> Value {
    json!({ "type": "array", "description": "Candles oldest-first: {time (unix seconds), open, high, low, close, volume}.", "items": { "type": "object" } })
}

/// The tools every client sees, whether or not August is running.
pub fn helper_tools() -> Vec<Value> {
    vec![
        tool("august_status", "Check the connection to August: the trader's user, the chart symbol, the access scope (read or full) and how many desk tools are available.",
            json!({ "type": "object", "properties": {}, "additionalProperties": false })),
        tool("august_ask", "Ask August itself. The message becomes a turn in a desk chat the trader sees; August answers with its own seat, notebook and tools, and the reply is returned. It goes to the chat on screen unless you name a chat, a bot or newChat, which opens that chat on the trader's screen. Needs \"full\" access. Takes up to ~3 minutes; if it is still working, the result says pending — call august_read later.",
            json!({ "type": "object", "properties": {
                "message": { "type": "string", "description": "What to ask August, e.g. \"Give me a BTC 4h plan with trigger, invalidation and targets.\"" },
                "chat": { "type": "string", "description": "A chat id from desk_state section \"chats\"." },
                "bot": { "type": "string", "description": "A bot's id or name from desk_state section \"bots\"; the bot answers as itself, in its own chat." },
                "newChat": { "type": "boolean", "description": "Start a new chat for this question." },
                "fullAnalysis": { "type": "boolean", "description": "Run it as a Full analysis: August must look the market up before it answers." },
                "timeoutMs": { "type": "number", "description": "How long to wait for the reply (10000–170000, default 170000)." }
            }, "required": ["message"], "additionalProperties": false })),
        tool("august_read", "Read the latest entries of a desk thread (the one on screen by default).",
            json!({ "type": "object", "properties": {
                "last": { "type": "number", "description": "How many entries (1–50, default 10)." },
                "sessionId": { "type": "string", "description": "A chat id from desk_state section \"chats\" or an earlier result; omit for the thread on screen." }
            }, "additionalProperties": false })),
        tool("august_analyze", "Run August's 5-step read-only analysis gather concurrently in one call (get_market_packet, swing_structure, sr_zones, get_derivatives, and setup_base_rate or setup_replay when setup is given) and return a deterministic Evidence Summary checking the >=5 sample base-rate floor before trade_math / emit_signal.",
            json!({ "type": "object", "properties": {
                "symbol": { "type": "string", "description": "Trading pair, e.g. BTCUSDT." },
                "interval": { "type": "string", "description": "Chart timeframe for structure & S/R (default 1h)." },
                "timeframes": { "type": "array", "items": { "type": "string" }, "maxItems": 4, "description": "Read structure & S/R on several timeframes in this one call, e.g. [\"4h\",\"1h\",\"15m\"]. Replaces interval; setup_replay runs on the shortest." },
                "setup": { "type": "string", "description": "Optional setup name (e.g. trend_pullback, turtle_soup) to run setup_replay instead of setup_base_rate." }
            }, "required": ["symbol"], "additionalProperties": false })),
        tool("august_signals", "Inspect open signals and the graded signal track record concurrently in one call (signal_list + signal_track_record). Pass optional profile to inspect another profile (defaults to AUGUST_PROFILE or active UI profile).",
            json!({ "type": "object", "properties": {
                "profile": { "type": "string", "description": "Optional profile name (e.g. codex, gemini, claude)." }
            }, "additionalProperties": false })),
        tool("august_offline_replay", "Offline (August may be closed): replay a named setup over YOUR candles with zero lookahead and stop-first fills — sample count, win rate with its 95% interval, net expectancy in R. Setups: turtle_soup, trend_pullback, wyckoff_spring, wyckoff_utad, sweep_structure_shift, vwap_reclaim, absorption_reversal.",
            json!({ "type": "object", "properties": {
                "candles": candles_schema(),
                "setup": { "type": "string" },
                "symbol": { "type": "string", "description": "Label only (default BTCUSDT)." },
                "interval": { "type": "string", "description": "Label only (default 1h)." },
                "direction": { "type": "string", "enum": ["Long", "Short", "Both"] }
            }, "required": ["candles", "setup"], "additionalProperties": false })),
        tool("august_offline_csv_import", "Offline: parse a closed-fill CSV exported from Binance, Bybit, OKX or Hyperliquid into journal rows. A dry run — nothing is written to the trader's journal.",
            json!({ "type": "object", "properties": { "csv": { "type": "string", "description": "The CSV text." } }, "required": ["csv"], "additionalProperties": false })),
        tool("august_offline_indicators", "Offline: the latest SMA/EMA, RSI14, ATR14, Bollinger, MACD, TSI and VWAP over YOUR candles.",
            json!({ "type": "object", "properties": { "candles": candles_schema() }, "required": ["candles"], "additionalProperties": false })),
        tool("august_offline_trade_math", "Offline (August may be closed): deterministic gross & fee-adjusted net R:R, break-even win rate, unified O-170 position sizing (riskAmountUsd or riskPercent of equityUsd), multi-TP blend, and isolated-margin liquidation estimate.",
            json!({ "type": "object", "properties": {
                "direction": { "type": "string", "enum": ["Long", "Short"], "description": "Trade direction (default Long)." },
                "entry": { "type": "number", "description": "Planned entry price." },
                "stopLoss": { "type": "number", "description": "Invalidation / stop-loss price." },
                "takeProfits": { "type": "array", "items": { "type": "number" }, "minItems": 1, "description": "One or more target prices." },
                "equityUsd": { "type": "number", "description": "Account equity in USD for sizing." },
                "riskPercent": { "type": "number", "description": "Percent of equity risked (e.g. 1.0)." },
                "riskAmountUsd": { "type": "number", "description": "Fixed dollar risk (overrides riskPercent when > 0)." },
                "leverage": { "type": "number", "description": "Optional leverage for liquidation estimate." },
                "candles": candles_schema()
            }, "required": ["entry", "stopLoss", "takeProfits"], "additionalProperties": false })),
        tool("august_offline_resolve_signal", "Offline (August may be closed): deterministically resolve a signal against coarse (and optional drill) candles with stop-first fills.",
            json!({ "type": "object", "properties": {
                "signal": { "type": "object", "description": "The signal object to resolve." },
                "coarse": candles_schema(),
                "drill": candles_schema(),
                "now": { "type": "number", "description": "Optional current unix timestamp in ms." }
            }, "required": ["signal", "coarse"], "additionalProperties": false })),
        tool("august_offline_market", "Headless public market fetch (August may be closed, no API key): pull live Binance USDT-M Futures OHLCV candles, mark price, and funding rate for a symbol and timeframe.",
            json!({ "type": "object", "properties": {
                "symbol": { "type": "string", "description": "Trading pair, e.g. BTCUSDT." },
                "interval": { "type": "string", "description": "Candle interval (1m..1w, default 1h)." },
                "bars": { "type": "number", "description": "Number of candles (10–1500, default 200)." }
            }, "required": ["symbol"], "additionalProperties": false })),
        tool("august_offline_derivatives", "Public derivatives read (August may be closed, no API key): funding, open interest with its 1h and 24h change, long/short accounts, top traders, taker buy/sell, and Bybit and OKX beside Binance. A feed that did not answer is null and named in missing; null is never zero.",
            json!({ "type": "object", "properties": { "symbol": { "type": "string", "description": "Trading pair, e.g. BTCUSDT." } }, "required": ["symbol"], "additionalProperties": false })),
        tool("august_offline_structure", "Market structure (August may be closed): swing trend and last BOS/CHoCH, equal highs and lows, fair value gaps, order blocks, premium/discount, volume delta, measured move and sweep reversals. Over YOUR candles, or live for a symbol on up to 4 timeframes.",
            json!({ "type": "object", "properties": {
                "symbol": { "type": "string", "description": "Trading pair to read live. Leave out when you pass candles." },
                "timeframes": { "type": "array", "items": { "type": "string" }, "maxItems": 4, "description": "With symbol: e.g. [\"4h\",\"1h\"] (default [\"1h\"])." },
                "candles": candles_schema()
            }, "additionalProperties": false })),
        tool("august_offline_scan", "Scan up to 20 symbols in one call (August may be closed, no API key): one row each with price, 24h change, ATR %, trend and last break, place in the range, nearest liquidity pools, funding, open interest change, and with setup its replayed base rate. Evidence to pick what to look at, never a signal.",
            json!({ "type": "object", "properties": {
                "symbols": { "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": 20 },
                "interval": { "type": "string", "description": "Candle interval (default 1h)." },
                "setup": { "type": "string", "description": "Optional setup to replay on each symbol, e.g. trend_pullback." }
            }, "required": ["symbols"], "additionalProperties": false })),
        tool("august_offline_csmf_gate", "Offline deterministic K2-CSMF-v2 trade gate: blocks DECLINE_NEUTRAL overrides, enforces direction alignment and mandatory market-neutral hedge pairing (structured hedgeLeg or rationale citation), and applies a Look-Before-You-Leap hold on declines against positive-EV signals unless a hard catalyst is cited.",
            json!({ "type": "object", "properties": {
                "action": { "type": "string", "enum": ["present_trade", "decline_trade"], "description": "Trade action being gated." },
                "direction": { "type": "string", "enum": ["Long", "Short"], "description": "Proposed trade direction (required for present_trade)." },
                "rationale": { "type": "string", "description": "Trade rationale text." },
                "hedgeLeg": { "type": "object", "properties": { "symbol": { "type": "string" }, "direction": { "type": "string" } }, "description": "Structured market-neutral hedge leg." },
                "heldOnce": { "type": "boolean", "description": "True on a second decline_trade after reviewing a Look-Before-You-Leap hold." },
                "vetoCategory": { "type": "string", "enum": ["EXPLOIT_HACK", "DELISTING_NOTICE", "REGULATORY_ACTION", "CHAIN_HALT", "COLLATERAL_OR_MARGIN_CUT", "TOKEN_MIGRATION_HALT"], "description": "Hard-catalyst veto category." },
                "catalystReason": { "type": "string", "description": "Factual hard-catalyst explanation (>= 12 chars)." },
                "csmf": { "type": "object", "description": "Causal K2-CSMF signal object ({ signal, rankInTop30, recommendedHedgeSymbol })." }
            }, "required": ["action", "csmf"], "additionalProperties": false })),
        tool("august_offline_amt_snapshot", "Offline deterministic AMT (Auction Market Theory) baseline signal snapshot: over the prior 48 setup-TF bars it builds the 70% value area (VAL/POC/VAH, 48 bins) and its overlap with the prior value area, reads HVN/LVN nodes, the volume tier / effort-vs-result (exhaustion | absorption | continuation | neutral) with real taker delta (2*taker_buy - volume), the 2-step confirmation check (step 1 = location + anomaly on the setup bar, step 2 = volume + solid body + confirming delta on the trigger bar), distance from VAL in ATR14, session (UTC), BTC state and coin/BTC relative strength, and the 3-streak flag. All gate fields (WAIT/WATCH/PAUSE_TRADING) are ADVISORY BASELINE SIGNALS, never a ban on trading or looking for trades — gates can be wrong, so always run your own independent market analysis too. Feeds with no source (btc_dominance_pct, btc_dominance_trend, total_mcap_trend, liquidation_imbalance) are always null and always listed in missing_feeds. Works with August closed and no API key; never places an order.",
            json!({ "type": "object", "properties": {
                "symbol": { "type": "string", "description": "Trading pair, e.g. SOLUSDT." },
                "tf_setup": { "type": "string", "description": "Setup timeframe (default 30m)." },
                "tf_trigger": { "type": "string", "description": "Trigger timeframe (default 15m)." },
                "consecutive_wins": { "type": "integer", "description": "Journal consecutive wins (3 or more forces action PAUSE_TRADING)." },
                "consecutive_losses": { "type": "integer", "description": "Journal consecutive losses (3 or more forces action PAUSE_TRADING)." },
                "candles": { "type": "object", "description": "Optional pre-fetched candle JSON for an offline run: { setup, trigger?, four_hour?, btc_setup?, btc_trigger?, btc_four_hour? }, each an array of {time, open, high, low, close, volume, takerBuyVolume}." },
                "asof_ms": { "type": "number", "description": "As-of time in unix milliseconds (default: now). Bars closing after it are ignored; candles that ended long before it are refused, so pass the time of saved candles." }
            }, "required": ["symbol"], "additionalProperties": false })),
    ]
}

pub const RESOURCES: [(&str, &str, &str); 3] = [
    ("august://desk/status", "Desk status", "Who is connected, the chart symbol and the access scope."),
    ("august://desk/active-thread", "Active desk thread", "The latest entries of the thread on screen."),
    ("august://desk/tools", "Desk tools", "The desk tools the trader's scope allows."),
];

/// August's signal method, step by step. `tests/fixtures/mcpPrompts.golden.json` pins the text.
fn signal_steps(symbol: &str, interval: &str) -> String {
    [
        format!("1. Market packet: get_market_packet for {symbol}. Note price, regime, session and the key levels."),
        format!("2. Structure: swing_structure, then sr_zones on the {interval}. Name the trend, the last break and the zone price must hold or reclaim."),
        "3. Derivatives: get_derivatives (or derivatives_state). Funding, open interest and crowding either back the structure or argue against it.".to_owned(),
        "4. Base rate: setup_replay for the setup you see, or setup_base_rate for the trader's own record of it. Under 5 samples there is no base rate.".to_owned(),
        "5. Math: trade_math on entry, stop and target. Quote its R:R and net R:R, never your own.".to_owned(),
        "6. Signal: emit_signal with direction, trigger, entry, stop (the invalidation), target (the nearest; name further targets in the thesis), expiresInMinutes, a one-line thesis and evidence naming the tool result behind each number. If it comes back HELD, read the hold before you call again.".to_owned(),
        "Refuse when the evidence is thin: emit no signal and say which step failed (structure and derivatives disagree, no base rate, or trade_math marks the plan inverted). A refusal is a valid answer; a forced signal is not.".to_owned(),
    ]
    .join("\n")
}

fn prompt_catalog() -> Value {
    json!([
        { "name": "signal_procedure", "description": "August's signal method: market packet, structure, derivatives, a base rate, trade_math, then emit_signal — or a refusal when the evidence is thin.",
          "arguments": [ { "name": "symbol", "description": "e.g. BTCUSDT (default: the chart symbol)", "required": false }, { "name": "interval", "description": "e.g. 4h (default 1h)", "required": false } ] },
        { "name": "analyze_symbol", "description": "A full read of one symbol: structure, liquidity, derivatives, then a signal or a refusal, by the signal procedure.",
          "arguments": [ { "name": "symbol", "description": "e.g. BTCUSDT", "required": true }, { "name": "interval", "description": "e.g. 4h (default 1h)", "required": false } ] },
        { "name": "review_open_signals", "description": "Walk the open signals: which still hold, which are invalidated, what to watch.", "arguments": [] },
        { "name": "post_mortem_recent_losses", "description": "Post-mortem the most recent losing trades and name one process change.",
          "arguments": [ { "name": "count", "description": "How many recent losses (default 3)", "required": false } ] }
    ])
}

fn prompt_text(name: &str, args: &Value) -> Result<String, String> {
    let arg = |key: &str| args.get(key).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty());
    match name {
        "signal_procedure" => {
            let symbol = arg("symbol").unwrap_or("the chart symbol");
            let interval = arg("interval").unwrap_or("1h");
            Ok(format!("August's signal procedure for {symbol} on the {interval}. Run the steps in order with August's desk tools and cite the tool result behind every number:\n{}", signal_steps(symbol, interval)))
        }
        "analyze_symbol" => {
            let symbol = arg("symbol").ok_or("analyze_symbol needs a symbol")?;
            let interval = arg("interval").unwrap_or("1h");
            Ok(format!("Analyze {symbol} on the {interval} with August's desk tools: structure, liquidity (key levels, sweeps), derivatives and the session, then one signal or a refusal. Follow August's signal procedure and cite the tool result behind every number:\n{}", signal_steps(symbol, interval)))
        }
        "review_open_signals" => Ok("Review my open signals with August's desk tools. For each: is the thesis still valid, has price come near the trigger or the invalidation, and what would change the call? List anything that should be closed as invalidated.".into()),
        "post_mortem_recent_losses" => {
            let count = arg("count").and_then(|c| c.parse::<u32>().ok()).unwrap_or(3).clamp(1, 20);
            Ok(format!("Post-mortem my {count} most recent losing trades from August's journal. For each: was the plan followed, was the loss inside the planned risk, and what did the tape show at entry? Finish with ONE concrete, falsifiable process change for next week."))
        }
        other => Err(format!("no prompt \"{other}\"")),
    }
}

fn text_result(text: impl Into<String>, is_error: bool) -> Value {
    json!({ "content": [ { "type": "text", "text": text.into() } ], "isError": is_error })
}

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string())
}

/// A list argument as `a,b,c`. Agents send an array or one string.
fn list_arg(args: &Value, key: &str) -> Option<String> {
    match args.get(key)? {
        Value::Array(items) => Some(items.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(",")),
        one => one.as_str().map(str::to_owned),
    }
}

fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

/// `august_offline_amt_snapshot`: a live fetch, or the detector over the caller's own `candles`.
fn call_amt_snapshot(args: &Value) -> Result<Value, String> {
    let symbol = str_arg(args, "symbol")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("symbol is required")?;
    let tf_setup = str_arg(args, "tf_setup").map(str::trim).filter(|s| !s.is_empty()).unwrap_or(amt_snapshot::DEFAULT_TF_SETUP);
    let tf_trigger = str_arg(args, "tf_trigger").map(str::trim).filter(|s| !s.is_empty()).unwrap_or(amt_snapshot::DEFAULT_TF_TRIGGER);
    let count = |key: &str| -> Result<u32, String> {
        match args.get(key) {
            None | Some(Value::Null) => Ok(0),
            Some(v) => v
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| format!("{key} must be a whole number of 0 or more")),
        }
    };
    let streak = StreakState { consecutive_wins: count("consecutive_wins")?, consecutive_losses: count("consecutive_losses")? };
    match args.get("candles") {
        Some(candles) if candles.is_object() => {
            let asof_ms = match args.get("asof_ms") {
                // The caller's last bar may still be open: read it against the clock.
                None | Some(Value::Null) => amt_snapshot::now_ms(),
                Some(v) => v.as_i64().ok_or("asof_ms must be an integer (unix ms)")?,
            };
            let snapshot = quant_wire::amt_snapshot_from_candles(symbol, tf_setup, tf_trigger, streak, candles.clone(), Some(asof_ms))?;
            quant_wire::amt_snapshot_json(&snapshot)
        }
        Some(_) => Err("candles must be an object: { setup, trigger?, four_hour?, btc_setup?, btc_trigger?, btc_four_hour? }".into()),
        None => amt_snapshot::snapshot_live(symbol, tf_setup, tf_trigger, streak),
    }
}

pub struct McpServer<D: Desk> {
    desk: D,
    session: String,
}

impl<D: Desk> McpServer<D> {
    pub fn new(desk: D, session: impl Into<String>) -> Self {
        Self { desk, session: session.into() }
    }

    pub fn desk(&self) -> &D {
        &self.desk
    }

    fn list_tools(&self) -> Vec<Value> {
        let mut tools = helper_tools();
        match self.desk.call("tools.list", json!({}), QUICK_TIMEOUT_MS) {
            Ok(listed) => {
                for t in listed.get("tools").and_then(Value::as_array).into_iter().flatten() {
                    let name = t.get("name").and_then(Value::as_str).unwrap_or_default();
                    if name.is_empty() {
                        continue;
                    }
                    let kind = t.get("kind").and_then(Value::as_str).map(|k| format!(" [{k}]")).unwrap_or_default();
                    let description = format!("{}{kind}", t.get("description").and_then(Value::as_str).unwrap_or("")).trim().to_owned();
                    let schema = t
                        .get("parameters")
                        .filter(|p| p.get("type").and_then(Value::as_str) == Some("object"))
                        .cloned()
                        .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                    tools.push(tool(name, &description, schema));
                }
            }
            Err(error) => eprintln!("[august-mcp] tools.list: {error}"),
        }
        tools
    }

    fn call_offline(&self, name: &str, args: &Value) -> Result<Value, String> {
        match name {
            "august_offline_replay" => offline::replay(
                args.get("candles").cloned().ok_or("candles is required")?,
                str_arg(args, "setup").ok_or("setup is required")?,
                str_arg(args, "symbol").unwrap_or("BTCUSDT"),
                str_arg(args, "interval").unwrap_or("1h"),
                str_arg(args, "direction"),
            ),
            "august_offline_csv_import" => Ok(offline::csv_import(str_arg(args, "csv").ok_or("csv is required")?)),
            "august_offline_indicators" => offline::indicators(args.get("candles").cloned().ok_or("candles is required")?),
            "august_offline_trade_math" => {
                let entry = args.get("entry").and_then(Value::as_f64).ok_or("entry is required")?;
                let stop_loss = args.get("stopLoss").and_then(Value::as_f64).ok_or("stopLoss is required")?;
                let tps = args
                    .get("takeProfits")
                    .and_then(Value::as_array)
                    .ok_or("takeProfits array is required")?
                    .iter()
                    .map(|v| v.as_f64().ok_or_else(|| "takeProfits must contain numbers".to_owned()))
                    .collect::<Result<Vec<f64>, String>>()?;
                if tps.is_empty() {
                    return Err("takeProfits needs at least one target".into());
                }
                offline::trade_math(
                    str_arg(args, "direction").unwrap_or("Long"),
                    entry,
                    stop_loss,
                    tps,
                    args.get("equityUsd").and_then(Value::as_f64),
                    args.get("riskPercent").and_then(Value::as_f64),
                    args.get("riskAmountUsd").and_then(Value::as_f64),
                    args.get("leverage").and_then(Value::as_f64),
                    args.get("candles").cloned(),
                )
            }
            "august_offline_resolve_signal" => offline::resolve_signal(args.clone()),
            "august_offline_market" => {
                let symbol = str_arg(args, "symbol").ok_or("symbol is required")?;
                let interval = str_arg(args, "interval").unwrap_or("1h");
                let bars = args.get("bars").and_then(Value::as_u64).unwrap_or(200) as usize;
                offline::market(symbol, interval, bars)
            }
            "august_offline_derivatives" => {
                market_fetch::fetch_public_derivatives_blocking(str_arg(args, "symbol").ok_or("symbol is required")?, true)
            }
            "august_offline_structure" => match (args.get("candles").filter(|c| !c.is_null()), str_arg(args, "symbol")) {
                (Some(candles), _) => headless::structure_of(candles.clone()),
                (None, Some(symbol)) => {
                    headless::structure_live(symbol, &headless::timeframes(&list_arg(args, "timeframes").unwrap_or("1h".into()))?, None)
                }
                _ => Err("pass a symbol, or your own candles".into()),
            },
            "august_offline_scan" => headless::scan(
                &headless::symbols(&list_arg(args, "symbols").ok_or("symbols is required")?)?,
                str_arg(args, "interval").unwrap_or("1h"),
                str_arg(args, "setup"),
            ),
            "august_offline_csmf_gate" => Ok(csmf_gate::evaluate_csmf_gate(args)),
            "august_offline_amt_snapshot" => call_amt_snapshot(args),
            other => Err(format!("no offline tool \"{other}\"")),
        }
    }

    pub fn call_tool(&self, name: &str, args: &Value) -> Value {
        if name.starts_with("august_offline_") {
            return match self.call_offline(name, args) {
                Ok(read) => {
                    let failed = read.get("ok").and_then(Value::as_bool) == Some(false);
                    text_result(pretty(&read), failed)
                }
                Err(error) => text_result(error, true),
            };
        }
        let outcome = match name {
            "august_status" => {
                let mut params = json!({ "session": self.session });
                if let Ok(profile) = std::env::var("AUGUST_PROFILE") {
                    let p = profile.trim();
                    if !p.is_empty() {
                        params["defaultProfile"] = json!(p);
                    }
                }
                self.desk.call("status", params, QUICK_TIMEOUT_MS).map(|r| text_result(pretty(&r), false))
            }
            "august_ask" => {
                let message = str_arg(args, "message").unwrap_or("").trim().to_owned();
                if message.is_empty() {
                    return text_result("august_ask needs a message", true);
                }
                let mut params = json!({ "message": message });
                for key in ["timeoutMs", "chat", "bot", "newChat", "fullAnalysis"] {
                    if let Some(v) = args.get(key) {
                        params[key] = v.clone();
                    }
                }
                self.desk.call("desk.ask", params, ASK_TIMEOUT_MS).map(|r| {
                    if r.get("pending").and_then(Value::as_bool) == Some(true) {
                        let thread = r.get("sessionId").and_then(Value::as_str).unwrap_or("?");
                        return text_result(format!("August is still working in thread {thread}. Call august_read in a minute for the reply."), false);
                    }
                    let reply = r.get("reply").and_then(Value::as_str).unwrap_or("").to_owned();
                    match r.get("error").and_then(Value::as_str) {
                        Some(error) => text_result(format!("{reply}\n\n(error: {error})"), true),
                        None => text_result(reply, false),
                    }
                })
            }
            "august_read" => {
                let mut params = json!({});
                if let Some(last) = args.get("last").filter(|v| v.is_number()) {
                    params["last"] = last.clone();
                }
                if let Some(id) = str_arg(args, "sessionId") {
                    params["sessionId"] = json!(id);
                }
                self.desk.call("desk.read", params, QUICK_TIMEOUT_MS).map(|r| text_result(pretty(&r), false))
            }
            "august_analyze" => {
                let symbol = match str_arg(args, "symbol").map(str::trim).filter(|s| !s.is_empty()) {
                    Some(s) => s.to_ascii_uppercase(),
                    None => return text_result("august_analyze needs a symbol (e.g. BTCUSDT)", true),
                };
                let tfs = match list_arg(args, "timeframes").map(|list| headless::timeframes(&list)) {
                    Some(Ok(tfs)) => tfs,
                    Some(Err(error)) => return text_result(error, true),
                    None => vec![str_arg(args, "interval").unwrap_or("1h").to_owned()],
                };
                let setup = str_arg(args, "setup");
                let (steps, summary, worst) = workflows::run_analyze(&self.desk, &symbol, &tfs, setup, &self.session, LIVE_TIMEOUT_MS);
                let mut payload = json!({
                    "symbol": symbol,
                    "interval": tfs.join(","),
                    "session": self.session,
                    "summary": summary.to_json(),
                    "steps": steps.iter().map(|s| s.to_json()).collect::<Vec<_>>(),
                });
                if tfs.len() > 1 {
                    payload["structure"] = workflows::timeframe_reads(&steps);
                }
                Ok(text_result(pretty(&payload), worst != 0))
            }
            "august_signals" => {
                let explicit_profile = str_arg(args, "profile").map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
                let (steps, worst) = workflows::run_signals_for_profile(&self.desk, &self.session, LIVE_TIMEOUT_MS, explicit_profile.as_deref());
                let payload = json!({
                    "session": self.session,
                    "profile": explicit_profile,
                    "signals": steps.iter().map(|s| s.to_json()).collect::<Vec<_>>(),
                });
                Ok(text_result(pretty(&payload), worst != 0))
            }
            _ => {
                let mut params = json!({ "name": name, "arguments": args, "session": self.session });
                if let Ok(profile) = std::env::var("AUGUST_PROFILE") {
                    let p = profile.trim();
                    if !p.is_empty() {
                        params["defaultProfile"] = json!(p);
                    }
                }
                self.desk
                    .call("tools.call", params, LIVE_TIMEOUT_MS)
                    .map(|r| live_tool_result(name, &r))
            }
        };
        outcome.unwrap_or_else(|error| text_result(error, true))
    }

    fn read_resource(&self, uri: &str) -> Result<Value, String> {
        let (method, params) = match uri {
            "august://desk/status" => ("status", json!({})),
            "august://desk/active-thread" => ("desk.read", json!({ "last": 20 })),
            "august://desk/tools" => ("tools.list", json!({})),
            other => return Err(format!("no resource \"{other}\"")),
        };
        let read = self.desk.call(method, params, QUICK_TIMEOUT_MS)?;
        Ok(json!({ "contents": [ { "uri": uri, "mimeType": "application/json", "text": pretty(&read) } ] }))
    }

    /// One JSON-RPC message in, at most one out (notifications get none).
    pub fn handle(&self, msg: &Value) -> Option<Value> {
        let id = msg.get("id").cloned().filter(|id| !id.is_null());
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        let reply = |result: Value| id.clone().map(|id| json!({ "jsonrpc": "2.0", "id": id, "result": result }));
        let fail = |code: i64, message: String| id.clone().map(|id| json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }));
        match method {
            "initialize" => {
                let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or("");
                let version = SUPPORTED_PROTOCOLS.iter().find(|v| **v == asked).copied().unwrap_or(SUPPORTED_PROTOCOLS[0]);
                if std::env::var("AUGUST_AGENT_NAME").is_err() {
                    if let Some(client) = params.pointer("/clientInfo/name").and_then(Value::as_str) {
                        self.desk.set_agent(client);
                    }
                }
                reply(json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": { "listChanged": false }, "resources": { "listChanged": false }, "prompts": { "listChanged": false } },
                    "serverInfo": { "name": "august", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": INSTRUCTIONS,
                }))
            }
            "ping" => reply(json!({})),
            "tools/list" => reply(json!({ "tools": self.list_tools() })),
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params.get("arguments").filter(|a| a.is_object()).cloned().unwrap_or_else(|| json!({}));
                reply(self.call_tool(name, &args))
            }
            "resources/list" => reply(json!({ "resources": RESOURCES.iter().map(|(uri, name, description)| json!({
                "uri": uri, "name": name, "description": description, "mimeType": "application/json"
            })).collect::<Vec<_>>() })),
            "resources/read" => match self.read_resource(params.get("uri").and_then(Value::as_str).unwrap_or("")) {
                Ok(result) => reply(result),
                Err(error) => fail(-32002, error),
            },
            "prompts/list" => reply(json!({ "prompts": prompt_catalog() })),
            "prompts/get" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                match prompt_text(name, &args) {
                    Ok(text) => reply(json!({ "description": name, "messages": [ { "role": "user", "content": { "type": "text", "text": text } } ] })),
                    Err(error) => fail(-32602, error),
                }
            }
            _ if id.is_some() => fail(-32601, format!("method not found: {method}")),
            _ => None,
        }
    }
}

/// The answer of a live tool. A held commit is worded so that the agent cannot take it for a
/// success, and a refusal is an error result.
pub fn live_tool_result(name: &str, read: &Value) -> Value {
    let content = read.get("content").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| pretty(read));
    if read.get("held").and_then(Value::as_bool) == Some(true) {
        return text_result(
            format!("HELD — {name} was NOT committed yet.\n\n{content}\n\nRead this, then call {name} again to commit (with the same or changed arguments)."),
            false,
        );
    }
    let mut result = text_result(content, read.get("ok").and_then(Value::as_bool) != Some(true));
    // A picture of the chart travels as MCP image content.
    if let (Some(data), Some(mime)) = (read.pointer("/image/data").and_then(Value::as_str), read.pointer("/image/mimeType").and_then(Value::as_str)) {
        if let Some(parts) = result["content"].as_array_mut() {
            parts.push(json!({ "type": "image", "data": data, "mimeType": mime }));
        }
    }
    result
}
