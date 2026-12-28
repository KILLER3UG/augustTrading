//! One row of an export to one journal row.

use crate::js::{js_number_to_string, js_round};

use super::time::parse_timestamp;
use super::types::{
    CsvVenue, LoggedTrade, MarketConditions, PriceLevel, TakeProfitLevel, TradeAnalysis,
    TradeDirection, TradeOutcome,
};

fn number_from(raw: Option<&str>) -> Option<f64> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    let mut cleaned = match (text.strip_prefix('('), text.strip_suffix(')')) {
        (Some(_), Some(_)) => format!("-{}", &text[1..text.len() - 1]),
        _ => text.to_string(),
    };
    cleaned.retain(|c| !(c == '$' || c == ',' || c == '%' || c.is_whitespace()));
    if let Some(rest) = cleaned.strip_prefix('+') {
        cleaned = rest.to_string();
    }
    // `Number('')` is 0 in JavaScript, e.g. for a cell that was only "$".
    if cleaned.is_empty() {
        return Some(0.0);
    }
    cleaned.parse::<f64>().ok().filter(|v| v.is_finite())
}

fn normalize_symbol(raw: &str) -> String {
    let mut text = raw.trim().to_uppercase().replace(['/', '_'], "-");
    for suffix in ["PERP", "SWAP"] {
        if let Some(rest) = text.strip_suffix(suffix) {
            text = rest.strip_suffix('-').unwrap_or(rest).to_string();
            break;
        }
    }
    text = text.replace('-', "");
    let alnum = text.len() >= 2
        && text.len() <= 15
        && text
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
    if alnum && !(text.ends_with("USDT") || text.ends_with("USDC") || text.ends_with("USD")) {
        text.push_str("USDT");
    }
    text
}

fn normalize_direction(raw: &str) -> Option<TradeDirection> {
    let collapsed = raw
        .trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    match collapsed.as_str() {
        // "Close Long" closes a long, "Long > Short" flips one: both are reads
        // of a long position, same as the plain labels.
        "close long" | "open long" | "long > short" | "buy" | "long" | "b" | "l" => {
            Some(TradeDirection::Long)
        }
        "close short" | "open short" | "short > long" | "sell" | "short" | "s" => {
            Some(TradeDirection::Short)
        }
        _ => None,
    }
}

/// FNV-1a over UTF-16 code units, exactly like the JS `charCodeAt` loop.
fn fnv1a(text: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for unit in text.encode_utf16() {
        hash ^= unit as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{hash:08x}")
}

/// The first non-empty cell among the columns `names`. When a header is there twice, the last counts.
fn pick<'a>(headers: &[String], cells: &'a [String], names: &[&str]) -> Option<&'a str> {
    let cell_of = |name: &&str| cells.get(headers.iter().rposition(|header| header == name)?);
    names.iter().filter_map(cell_of).find(|cell| !cell.trim().is_empty()).map(String::as_str)
}

fn round8(v: f64) -> f64 {
    js_round(v * 1e8) / 1e8
}

/// The trade of one row, `None` for an opening fill, or why the row can't be read.
pub(super) fn build_row(
    venue: CsvVenue,
    headers: &[String],
    cells: &[String],
) -> Result<Option<LoggedTrade>, String> {
    let pick = |names: &[&str]| pick(headers, cells, names);
    let price = |names: &[&str]| number_from(pick(names)).filter(|v| *v > 0.0);

    let symbol = pick(&["symbol", "instrument", "instid", "coin"]).ok_or("missing symbol")?;
    // The position's side comes before the fill's side: a SELL that closes a long is still a long
    // trade.
    let direction_raw = pick(&["position side", "positionside", "posside", "direction", "side", "dir"])
        .ok_or("missing side/direction")?;
    let direction = normalize_direction(direction_raw)
        .ok_or_else(|| format!("unrecognized direction \"{direction_raw}\""))?;
    let pnl_raw = pick(&[
        "realized profit", "realized pnl", "closed p&l", "closed pnl", "closedpnl", "pnl", "profit",
        "net pnl",
    ])
    .ok_or("missing realized PnL")?;
    let time_raw = pick(&[
        "time", "date(utc)", "trade time", "create time", "timestamp", "date", "updated time",
    ])
    .ok_or("missing timestamp")?;
    let timestamp = parse_timestamp(time_raw)
        .ok_or_else(|| format!("unrecognized timestamp \"{time_raw}\""))?;
    let gross = number_from(Some(pnl_raw)).ok_or_else(|| format!("unrecognized PnL \"{pnl_raw}\""))?;
    let fee = number_from(pick(&["fee", "fees", "commission", "trading fee"])).unwrap_or(0.0).abs();
    // Only columns that name an exit. "Fill price" can belong to either side, so an opening fill
    // would look closed.
    let exit = price(&["exit price", "close price", "avg close price", "exit"]);
    let entry_price =
        price(&["entry price", "avg entry price", "avgpx", "fill price", "price", "px", "entry"])
            .or(exit)
            .ok_or("missing entry/fill price")?;
    // Checked before the fee is taken off. An opening fill has zero profit but pays a fee, and
    // would look like a loss.
    if gross == 0.0 && exit.is_none() {
        return Ok(None);
    }
    let exit_price = exit.unwrap_or(entry_price);
    let quantity = price(&["qty", "quantity", "size", "sz", "filled", "fill size", "contracts"]);
    let net = round8(gross - fee);
    let symbol = normalize_symbol(symbol);

    let fingerprint = fnv1a(
        &[
            venue.as_str(),
            &symbol,
            direction.as_str(),
            &timestamp,
            &js_number_to_string(net),
            &js_number_to_string(entry_price),
            &js_number_to_string(exit_price),
        ]
        .join("|"),
    );
    Ok(Some(LoggedTrade {
        id: format!("csv:{}:{fingerprint}", venue.as_str()),
        source: "imported_csv".into(),
        venue: Some(venue),
        analysis: imported_analysis(symbol, direction, entry_price, exit_price, &timestamp),
        outcome: match net {
            v if v > 0.0 => TradeOutcome::Win,
            v if v < 0.0 => TradeOutcome::Loss,
            _ => TradeOutcome::Breakeven,
        },
        decided_at: Some(timestamp.clone()),
        outcome_resolved_at: Some(timestamp.clone()),
        timestamp,
        investment_amount: quantity.map(|quantity| round8(quantity * entry_price)),
        pnl_amount: net,
        simulated: false,
        post_mortem: pick(&["notes", "note", "remark"]).map(str::to_string),
    }))
}

/// The journal needs an analysis for every trade. Nobody analysed this one, so most of it is empty.
fn imported_analysis(
    symbol: String,
    direction: TradeDirection,
    entry_price: f64,
    exit_price: f64,
    timestamp: &str,
) -> TradeAnalysis {
    let unknown = || "n/a".to_string();
    TradeAnalysis {
        coin_name: symbol,
        direction,
        trade_type: "scalp".into(),
        confidence: "Medium".into(),
        probability: 0.0,
        strategy: "Imported CSV fill".into(),
        active_strategies: Vec::new(),
        entry_points: vec![PriceLevel {
            description: "Imported fill".into(),
            price: js_number_to_string(entry_price),
        }],
        stop_loss: String::new(),
        take_profit: vec![TakeProfitLevel { price: js_number_to_string(exit_price) }],
        market_conditions: MarketConditions {
            pattern: "imported fill".into(),
            candle_behavior: unknown(),
            timeframe_alignment: unknown(),
            rsi: unknown(),
            macd: unknown(),
            sentiment: unknown(),
        },
        historical_correlation: "imported CSV fill".into(),
        created_at: timestamp.to_string(),
    }
}
