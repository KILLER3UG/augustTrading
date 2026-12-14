//! Port of `src/services/tracking/csvFillImportCore.ts` — parse public
//! exchange fill exports into journal rows, offline and deterministically.
//!
//! No exchange keys, no network, no DOM/storage: the trader exports a CSV from
//! the venue and this module turns closed fills into `LoggedTrade` rows.
//! Opening fills with zero realized PnL are counted, not stored as fake
//! breakevens. A deterministic FNV-1a fingerprint makes re-importing an
//! overlapping export idempotent.
//!
//! Timestamps are ISO-8601 UTC strings, produced by a small civil-date
//! converter because the crate carries no date library.

use std::collections::HashSet;

use serde::{Serialize, Serializer};

// ── vocabulary ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CsvVenue {
    Binance,
    Bybit,
    Okx,
    Hyperliquid,
    Generic,
}

fn venue_str(venue: CsvVenue) -> &'static str {
    match venue {
        CsvVenue::Binance => "binance",
        CsvVenue::Bybit => "bybit",
        CsvVenue::Okx => "okx",
        CsvVenue::Hyperliquid => "hyperliquid",
        CsvVenue::Generic => "generic",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CsvImportFormat {
    Venue(CsvVenue),
    Unknown,
}

impl Serialize for CsvImportFormat {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Venue(venue) => venue.serialize(serializer),
            Self::Unknown => serializer.serialize_str("unknown"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum TradeOutcome {
    #[serde(rename = "WIN")]
    Win,
    #[serde(rename = "LOSS")]
    Loss,
    #[serde(rename = "BREAKEVEN")]
    Breakeven,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum TradeDirection {
    #[serde(rename = "Long")]
    Long,
    #[serde(rename = "Short")]
    Short,
}

fn direction_str(direction: TradeDirection) -> &'static str {
    match direction {
        TradeDirection::Long => "Long",
        TradeDirection::Short => "Short",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PriceLevel {
    pub description: String,
    pub price: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TakeProfitLevel {
    pub price: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketConditions {
    pub pattern: String,
    pub candle_behavior: String,
    pub timeframe_alignment: String,
    pub rsi: String,
    pub macd: String,
    pub sentiment: String,
}

/// The subset of `TradeAnalysis` a CSV import fills.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TradeAnalysis {
    pub coin_name: String,
    pub direction: TradeDirection,
    pub trade_type: String,
    pub confidence: String,
    pub probability: f64,
    pub strategy: String,
    pub active_strategies: Vec<String>,
    pub entry_points: Vec<PriceLevel>,
    pub stop_loss: String,
    pub take_profit: Vec<TakeProfitLevel>,
    pub market_conditions: MarketConditions,
    pub historical_correlation: String,
    pub created_at: String,
}

/// The subset of `LoggedTrade` a CSV import writes.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoggedTrade {
    pub id: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub venue: Option<CsvVenue>,
    pub analysis: TradeAnalysis,
    pub outcome: TradeOutcome,
    pub timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome_resolved_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub investment_amount: Option<f64>,
    pub pnl_amount: f64,
    pub simulated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_mortem: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CsvImportError {
    pub line: usize,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvImportResult {
    pub detected_format: CsvImportFormat,
    pub rows: Vec<LoggedTrade>,
    pub skipped_zero_pnl_openings: usize,
    pub duplicate_count: usize,
    pub errors: Vec<CsvImportError>,
}

pub const CSV_MAX_BYTES: usize = 5 * 1024 * 1024;
pub const CSV_MAX_ROWS: usize = 5_000;

// ── number / symbol / direction / time normalisation ──────────────────────

fn as_header(value: &str) -> String {
    value
        .strip_prefix('\u{feff}')
        .unwrap_or(value)
        .trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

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

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn iso_from_ms(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        y,
        m,
        d,
        rem / 3_600_000,
        (rem / 60_000) % 60,
        (rem / 1_000) % 60,
        rem % 1_000
    )
}

fn has_zone(text: &str) -> bool {
    if text.ends_with('Z') || text.ends_with('z') {
        return true;
    }
    let bytes = text.as_bytes();
    let n = bytes.len();
    let sign = |b: u8| b == b'+' || b == b'-';
    if n >= 6
        && sign(bytes[n - 6])
        && bytes[n - 5].is_ascii_digit()
        && bytes[n - 4].is_ascii_digit()
        && bytes[n - 3] == b':'
        && bytes[n - 2].is_ascii_digit()
        && bytes[n - 1].is_ascii_digit()
    {
        return true;
    }
    n >= 5
        && sign(bytes[n - 5])
        && bytes[n - 4].is_ascii_digit()
        && bytes[n - 3].is_ascii_digit()
        && bytes[n - 2].is_ascii_digit()
        && bytes[n - 1].is_ascii_digit()
}

fn fraction_ms(frac: &str) -> i64 {
    let digits: String = frac.chars().filter(|c| c.is_ascii_digit()).take(3).collect();
    let padded = format!("{:0<3}", digits);
    padded.parse::<i64>().unwrap_or(0)
}

fn parse_iso_ms(input: &str) -> Option<i64> {
    let text = input.trim();
    let (body, offset_minutes) = if let Some(body) = text
        .strip_suffix('Z')
        .or_else(|| text.strip_suffix('z'))
    {
        (body, 0i64)
    } else {
        let bytes = text.as_bytes();
        let zone_at = (10..bytes.len())
            .rev()
            .find(|&i| bytes[i] == b'+' || bytes[i] == b'-');
        match zone_at {
            Some(at) => {
                let sign = if bytes[at] == b'+' { 1 } else { -1 };
                let zone = &text[at + 1..];
                let (h, m) = if let Some((h, m)) = zone.split_once(':') {
                    (h.parse::<i64>().ok()?, m.parse::<i64>().ok()?)
                } else if zone.len() == 4 {
                    (zone[..2].parse::<i64>().ok()?, zone[2..].parse::<i64>().ok()?)
                } else if zone.len() == 2 {
                    (zone.parse::<i64>().ok()?, 0)
                } else {
                    return None;
                };
                (&text[..at], sign * (h * 60 + m))
            }
            None => (text, 0),
        }
    };
    let (date_part, time_part) = match body.split_once('T') {
        Some((d, t)) => (d, t),
        None => match body.split_once(' ') {
            Some((d, t)) => (d, t),
            None => (body, ""),
        },
    };
    let mut date = date_part.split('-');
    let year: i64 = date.next()?.parse().ok()?;
    let month: i64 = date.next()?.parse().ok()?;
    let day: i64 = date.next()?.parse().ok()?;
    if date.next().is_some() {
        return None;
    }
    let (mut hour, mut minute, mut second, mut milli) = (0i64, 0i64, 0i64, 0i64);
    if !time_part.is_empty() {
        let mut time = time_part.trim_end_matches(['Z', 'z']).split(':');
        hour = time.next()?.parse().ok()?;
        if let Some(v) = time.next() {
            minute = v.parse().ok()?;
        }
        if let Some(v) = time.next() {
            let (secs, frac) = v.split_once('.').unwrap_or((v, "0"));
            second = secs.parse().ok()?;
            milli = fraction_ms(frac);
        }
        if time.next().is_some() {
            return None;
        }
    }
    let days = days_from_civil(year, month, day);
    Some(
        days * 86_400_000 + (hour * 3_600 + minute * 60 + second) * 1_000 + milli
            - offset_minutes * 60_000,
    )
}

/// JS `Date.parse` for the ISO-like shapes an exchange export carries. The
/// original also accepts locale formats (`11/03/2026`); those fall to the
/// second `Date.parse(text)` attempt in the TS code and are not ported.
fn parse_timestamp(raw: &str) -> Option<String> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    if (10..=13).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit()) {
        let value: f64 = text.parse().ok()?;
        let ms = if text.len() == 13 { value } else { value * 1000.0 };
        if !ms.is_finite() {
            return None;
        }
        return Some(iso_from_ms(ms as i64));
    }
    let with_t = if text.contains('T') {
        text.to_string()
    } else {
        text.replacen(' ', "T", 1)
    };
    let zoned = if has_zone(&with_t) {
        with_t
    } else {
        format!("{with_t}Z")
    };
    parse_iso_ms(&zoned)
        .or_else(|| parse_iso_ms(text))
        .map(iso_from_ms)
}

// ── fingerprint ───────────────────────────────────────────────────────────

/// FNV-1a over UTF-16 code units, exactly like the JS `charCodeAt` loop.
fn fnv1a(text: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for unit in text.encode_utf16() {
        hash ^= unit as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{hash:08x}")
}

fn js_round(x: f64) -> f64 {
    if x.is_finite() {
        (x + 0.5).floor()
    } else {
        x
    }
}

/// `String(n)` for the values that reach a fingerprint or a price label.
fn js_number_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n == f64::INFINITY {
        return "Infinity".to_string();
    }
    if n == f64::NEG_INFINITY {
        return "-Infinity".to_string();
    }
    if n == 0.0 {
        return "0".to_string();
    }
    let abs = n.abs();
    if !(1e-6..1e21).contains(&abs) {
        let s = format!("{:e}", n);
        if let Some((mantissa, exponent)) = s.split_once('e') {
            if let Ok(exp) = exponent.parse::<i32>() {
                let sign = if exp < 0 { '-' } else { '+' };
                return format!("{}e{}{}", mantissa, sign, exp.abs());
            }
        }
    }
    format!("{}", n)
}

// ── CSV table ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableRow {
    pub cells: Vec<String>,
    pub line: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedTable {
    pub headers: Vec<String>,
    pub rows: Vec<TableRow>,
    pub errors: Vec<CsvImportError>,
}

struct CsvBuilder {
    cells: Vec<String>,
    field: String,
    all: Vec<TableRow>,
    line: usize,
    row_start: usize,
    quote_closed: bool,
}

impl CsvBuilder {
    fn new() -> Self {
        Self {
            cells: Vec::new(),
            field: String::new(),
            all: Vec::new(),
            line: 1,
            row_start: 1,
            quote_closed: false,
        }
    }

    fn commit_row(&mut self) {
        self.cells.push(std::mem::take(&mut self.field));
        if self.cells.iter().any(|cell| !cell.trim().is_empty()) {
            self.all.push(TableRow {
                cells: std::mem::take(&mut self.cells),
                line: self.row_start,
            });
        } else {
            self.cells.clear();
        }
        self.quote_closed = false;
        self.row_start = self.line;
    }
}

/// RFC-4180 CSV: quoted commas, escaped `""`, BOM, CRLF/LF, empty tails.
pub fn parse_csv_table(text: &str) -> ParsedTable {
    let mut errors: Vec<CsvImportError> = Vec::new();
    let source = text.strip_prefix('\u{feff}').unwrap_or(text);
    if source.encode_utf16().count() > CSV_MAX_BYTES {
        return ParsedTable {
            headers: Vec::new(),
            rows: Vec::new(),
            errors: vec![CsvImportError {
                line: 1,
                reason: format!("CSV is larger than {} bytes", CSV_MAX_BYTES),
            }],
        };
    }
    let chars: Vec<char> = source.chars().collect();
    let mut builder = CsvBuilder::new();
    let mut in_quotes = false;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if in_quotes {
            if ch == '"' {
                if chars.get(i + 1) == Some(&'"') {
                    builder.field.push('"');
                    i += 2;
                    continue;
                }
                in_quotes = false;
                builder.quote_closed = true;
                i += 1;
                continue;
            }
            builder.field.push(ch);
            if ch == '\n' {
                builder.line += 1;
            }
            i += 1;
            continue;
        }
        if ch == '"' && builder.field.is_empty() && !builder.quote_closed {
            in_quotes = true;
            i += 1;
            continue;
        }
        if ch == ',' {
            builder.cells.push(std::mem::take(&mut builder.field));
            builder.quote_closed = false;
            i += 1;
            continue;
        }
        if ch == '\r' || ch == '\n' {
            if ch == '\r' && chars.get(i + 1) == Some(&'\n') {
                i += 1;
            }
            builder.line += 1;
            builder.commit_row();
            i += 1;
            continue;
        }
        builder.field.push(ch);
        i += 1;
    }
    if in_quotes {
        errors.push(CsvImportError {
            line: builder.row_start,
            reason: "unterminated quoted field".to_string(),
        });
    }
    if !builder.field.is_empty() || !builder.cells.is_empty() {
        builder.commit_row();
    }
    if builder.all.is_empty() {
        return ParsedTable {
            headers: Vec::new(),
            rows: Vec::new(),
            errors: vec![CsvImportError {
                line: 1,
                reason: "CSV is empty".to_string(),
            }],
        };
    }
    let headers: Vec<String> = builder.all[0].cells.iter().map(|c| as_header(c)).collect();
    let mut data: Vec<TableRow> = builder.all.split_off(1);
    if data.len() > CSV_MAX_ROWS {
        errors.push(CsvImportError {
            line: data[CSV_MAX_ROWS].line,
            reason: format!("CSV has more than {} data rows", CSV_MAX_ROWS),
        });
    }
    data.truncate(CSV_MAX_ROWS);
    ParsedTable {
        headers,
        rows: data,
        errors,
    }
}

// ── format detection and row building ────────────────────────────────────

fn detect_format(headers: &[String]) -> CsvImportFormat {
    let has = |name: &str| headers.iter().any(|h| h == name);
    if has("coin") && (has("closedpnl") || has("closed pnl")) {
        return CsvImportFormat::Venue(CsvVenue::Hyperliquid);
    }
    if (has("closed p&l") || has("closed pnl")) && (has("entry price") || has("contracts")) {
        return CsvImportFormat::Venue(CsvVenue::Bybit);
    }
    if (has("instrument") || has("instid")) && (has("realized pnl") || has("pnl") || has("fill pnl"))
    {
        return CsvImportFormat::Venue(CsvVenue::Okx);
    }
    if has("symbol") && (has("realized profit") || has("realized pnl")) {
        return CsvImportFormat::Venue(CsvVenue::Binance);
    }
    if has("symbol") && (has("pnl") || has("profit")) {
        return CsvImportFormat::Venue(CsvVenue::Generic);
    }
    CsvImportFormat::Unknown
}

/// The first non-empty cell among `names`, last duplicate header winning,
/// mirroring the TS `Map` built from the header row.
fn pick<'a>(headers: &[String], cells: &'a [String], names: &[&str]) -> Option<&'a str> {
    for name in names {
        if let Some(index) = headers.iter().rposition(|h| h == name) {
            if let Some(cell) = cells.get(index) {
                if !cell.trim().is_empty() {
                    return Some(cell);
                }
            }
        }
    }
    None
}

enum BuiltRow {
    Trade(Box<LoggedTrade>),
    SkipOpening,
    Error(String),
}

fn build_row(format: CsvVenue, headers: &[String], cells: &[String]) -> BuiltRow {
    let symbol_raw = pick(headers, cells, &["symbol", "instrument", "instid", "coin"]);
    // The POSITION's side wins over the fill's side: a closing SELL on a LONG
    // position is still a long trade.
    let direction_raw = pick(
        headers,
        cells,
        &[
            "position side",
            "positionside",
            "posside",
            "direction",
            "side",
            "dir",
        ],
    );
    let entry_raw = pick(
        headers,
        cells,
        &[
            "entry price",
            "avg entry price",
            "avgpx",
            "fill price",
            "price",
            "px",
            "entry",
        ],
    );
    // Explicit exit columns only: `fill price` describes whichever leg the row
    // is about.
    let exit_raw = pick(
        headers,
        cells,
        &["exit price", "close price", "avg close price", "exit"],
    );
    let qty_raw = pick(
        headers,
        cells,
        &["qty", "quantity", "size", "sz", "filled", "fill size", "contracts"],
    );
    let pnl_raw = pick(
        headers,
        cells,
        &[
            "realized profit",
            "realized pnl",
            "closed p&l",
            "closed pnl",
            "closedpnl",
            "pnl",
            "profit",
            "net pnl",
        ],
    );
    let fee_raw = pick(headers, cells, &["fee", "fees", "commission", "trading fee"]);
    let time_raw = pick(
        headers,
        cells,
        &[
            "time",
            "date(utc)",
            "trade time",
            "create time",
            "timestamp",
            "date",
            "updated time",
        ],
    );
    let notes = pick(headers, cells, &["notes", "note", "remark"]);

    let Some(symbol_raw) = symbol_raw else {
        return BuiltRow::Error("missing symbol".to_string());
    };
    let Some(direction_raw) = direction_raw else {
        return BuiltRow::Error("missing side/direction".to_string());
    };
    let Some(direction) = normalize_direction(direction_raw) else {
        return BuiltRow::Error(format!("unrecognized direction \"{}\"", direction_raw));
    };
    let Some(pnl_raw) = pnl_raw else {
        return BuiltRow::Error("missing realized PnL".to_string());
    };
    let Some(time_raw) = time_raw else {
        return BuiltRow::Error("missing timestamp".to_string());
    };
    let Some(timestamp) = parse_timestamp(time_raw) else {
        return BuiltRow::Error(format!("unrecognized timestamp \"{}\"", time_raw));
    };
    let Some(gross) = number_from(Some(pnl_raw)) else {
        return BuiltRow::Error(format!("unrecognized PnL \"{}\"", pnl_raw));
    };
    let fee = number_from(fee_raw).unwrap_or(0.0).abs();
    let entry = number_from(entry_raw);
    let exit = number_from(exit_raw);
    let entry_price = if entry.is_some_and(|v| v > 0.0) {
        entry.unwrap()
    } else if exit.is_some_and(|v| v > 0.0) {
        exit.unwrap()
    } else {
        return BuiltRow::Error("missing entry/fill price".to_string());
    };
    let has_exit = exit.is_some_and(|v| v > 0.0);
    let exit_price = if has_exit { exit.unwrap() } else { entry_price };
    let qty = number_from(qty_raw);

    // Opening detection reads the realized PnL BEFORE the fee.
    if gross == 0.0 && !has_exit {
        return BuiltRow::SkipOpening;
    }
    let net = js_round((gross - fee) * 1e8) / 1e8;
    let outcome = if net > 0.0 {
        TradeOutcome::Win
    } else if net < 0.0 {
        TradeOutcome::Loss
    } else {
        TradeOutcome::Breakeven
    };
    let symbol = normalize_symbol(symbol_raw);
    let fingerprint = format!(
        "csv:{}:{}",
        venue_str(format),
        fnv1a(&format!(
            "{}|{}|{}|{}|{}|{}|{}",
            venue_str(format),
            symbol,
            direction_str(direction),
            timestamp,
            js_number_string(net),
            js_number_string(entry_price),
            js_number_string(exit_price)
        ))
    );
    let analysis = TradeAnalysis {
        coin_name: symbol.clone(),
        direction,
        trade_type: "scalp".to_string(),
        confidence: "Medium".to_string(),
        probability: 0.0,
        strategy: "Imported CSV fill".to_string(),
        active_strategies: Vec::new(),
        entry_points: vec![PriceLevel {
            description: "Imported fill".to_string(),
            price: js_number_string(entry_price),
        }],
        stop_loss: String::new(),
        take_profit: vec![TakeProfitLevel {
            price: js_number_string(exit_price),
        }],
        market_conditions: MarketConditions {
            pattern: "imported fill".to_string(),
            candle_behavior: "n/a".to_string(),
            timeframe_alignment: "n/a".to_string(),
            rsi: "n/a".to_string(),
            macd: "n/a".to_string(),
            sentiment: "n/a".to_string(),
        },
        historical_correlation: "imported CSV fill".to_string(),
        created_at: timestamp.clone(),
    };
    let investment_amount = if qty.is_some_and(|q| q > 0.0) && entry_price > 0.0 {
        Some(js_round(qty.unwrap() * entry_price * 1e8) / 1e8)
    } else {
        None
    };
    BuiltRow::Trade(Box::new(LoggedTrade {
        id: fingerprint,
        source: "imported_csv".to_string(),
        venue: Some(format),
        analysis,
        outcome,
        timestamp: timestamp.clone(),
        decided_at: Some(timestamp.clone()),
        outcome_resolved_at: Some(timestamp),
        investment_amount,
        pnl_amount: net,
        simulated: false,
        post_mortem: notes.map(str::to_string),
    }))
}

// ── import ────────────────────────────────────────────────────────────────

/// Rows the existing log already owns (by deterministic fingerprint).
pub fn dedupe_imported_trades(
    parsed_trades: &[LoggedTrade],
    existing_trade_log: &[LoggedTrade],
) -> (Vec<LoggedTrade>, usize) {
    let mut ids: HashSet<String> = existing_trade_log.iter().map(|t| t.id.clone()).collect();
    // The set grows with every accepted row, so two identical rows inside the
    // SAME file collapse to one.
    let mut new_rows: Vec<LoggedTrade> = Vec::new();
    for trade in parsed_trades {
        if ids.contains(&trade.id) {
            continue;
        }
        ids.insert(trade.id.clone());
        new_rows.push(trade.clone());
    }
    let duplicate_count = parsed_trades.len() - new_rows.len();
    (new_rows, duplicate_count)
}

/// Parse a CSV export and return a dry-run result; nothing is persisted here.
pub fn parse_exchange_fills_csv(text: &str, existing_trade_log: &[LoggedTrade]) -> CsvImportResult {
    let table = parse_csv_table(text);
    let mut errors = table.errors.clone();
    let detected_format = detect_format(&table.headers);
    let CsvImportFormat::Venue(format) = detected_format else {
        return CsvImportResult {
            detected_format,
            rows: Vec::new(),
            skipped_zero_pnl_openings: 0,
            duplicate_count: 0,
            errors: if errors.is_empty() {
                vec![CsvImportError {
                    line: 1,
                    reason: "CSV headers match no supported exchange export".to_string(),
                }]
            } else {
                errors
            },
        };
    };
    let mut parsed: Vec<LoggedTrade> = Vec::new();
    let mut skipped_zero_pnl_openings = 0usize;
    for row in &table.rows {
        match build_row(format, &table.headers, &row.cells) {
            BuiltRow::Error(reason) => errors.push(CsvImportError {
                line: row.line,
                reason,
            }),
            BuiltRow::SkipOpening => skipped_zero_pnl_openings += 1,
            BuiltRow::Trade(trade) => parsed.push(*trade),
        }
    }
    let (new_rows, duplicate_count) = dedupe_imported_trades(&parsed, existing_trade_log);
    errors.sort_by_key(|e| e.line);
    CsvImportResult {
        detected_format,
        rows: new_rows,
        skipped_zero_pnl_openings,
        duplicate_count,
        errors,
    }
}

// ── tests ─────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../tests/fixtures/paper_csv.json"))
            .expect("paper_csv fixture is valid JSON")
    }

    fn json_eq(a: &Value, b: &Value) -> bool {
        match (a, b) {
            (Value::Number(x), Value::Number(y)) => match (x.as_f64(), y.as_f64()) {
                (Some(x), Some(y)) => x == y || (x.is_nan() && y.is_nan()),
                _ => false,
            },
            (Value::Array(x), Value::Array(y)) => {
                x.len() == y.len() && x.iter().zip(y).all(|(x, y)| json_eq(x, y))
            }
            (Value::Object(x), Value::Object(y)) => {
                x.len() == y.len()
                    && x.iter()
                        .all(|(k, v)| y.get(k).map(|w| json_eq(v, w)).unwrap_or(false))
            }
            _ => a == b,
        }
    }

    #[test]
    fn exchange_fill_fixture_cases() {
        let fx = fixture();
        let cases = fx["cases"].as_array().expect("cases array");
        let mut checked = 0;
        for c in cases {
            let name = c["name"].as_str().unwrap();
            if !name.starts_with("csv-") {
                continue;
            }
            let input = c["input"].as_str().unwrap();
            let result = parse_exchange_fills_csv(input, &[]);
            let got = serde_json::to_value(&result).unwrap();
            assert!(
                json_eq(&got, &c["expected"]),
                "{name}: CSV import mismatch\n got: {got}\n expected: {}",
                c["expected"]
            );
            checked += 1;
        }
        assert_eq!(checked, 4, "all four CSV fixture cases ran");
    }

    #[test]
    fn duplicate_rows_collapse_within_one_file() {
        // The same fill twice in one export is one trade; a re-import is zero.
        let csv = "symbol,side,pnl,price,time\nBTCUSDT,BUY,10,100,2024-01-01 00:00:00\nBTCUSDT,BUY,10,100,2024-01-01 00:00:00";
        let first = parse_exchange_fills_csv(csv, &[]);
        assert_eq!(first.rows.len(), 1);
        assert_eq!(first.duplicate_count, 1);
        let again = parse_exchange_fills_csv(csv, &first.rows);
        assert_eq!(again.rows.len(), 0);
        assert_eq!(again.duplicate_count, 2);
    }

    #[test]
    fn row_errors_sort_by_line() {
        // Row 3 has a bad direction, row 2 a bad timestamp: sorted by line.
        let csv = "symbol,side,pnl,price,time\nBTCUSDT,BUY,1,100,not-a-time\nETHUSDT,MAYBE,1,100,2024-01-01 00:00:00";
        let result = parse_exchange_fills_csv(csv, &[]);
        assert_eq!(result.rows.len(), 0);
        let lines: Vec<usize> = result.errors.iter().map(|e| e.line).collect();
        assert_eq!(lines, vec![2, 3]);
        assert_eq!(result.errors[0].reason, "unrecognized timestamp \"not-a-time\"");
        assert_eq!(result.errors[1].reason, "unrecognized direction \"MAYBE\"");
    }
}
