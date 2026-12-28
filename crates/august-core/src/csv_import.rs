//! Turns an exchange's fills export into journal rows, offline. Twin of
//! `src/services/tracking/csvFillImportCore.ts`: change both.
//!
//! Opening fills have no realized profit. They are counted, not saved as break-even trades. A
//! fingerprint of each row (FNV-1a) lets an overlapping export be imported twice without
//! duplicates.

mod row;
mod table;
#[cfg(test)]
mod tests;
mod time;
mod types;

use std::collections::HashSet;

use self::row::build_row;
pub use self::table::{parse_csv_table, ParsedTable, TableRow, CSV_MAX_BYTES, CSV_MAX_ROWS};
pub use self::types::{
    CsvImportError, CsvImportFormat, CsvImportResult, CsvVenue, LoggedTrade, MarketConditions,
    PriceLevel, TakeProfitLevel, TradeAnalysis, TradeDirection, TradeOutcome,
};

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

/// Drops rows that are already in the journal, and counts them.
pub fn dedupe_imported_trades(
    parsed_trades: &[LoggedTrade],
    existing_trade_log: &[LoggedTrade],
) -> (Vec<LoggedTrade>, usize) {
    let mut ids: HashSet<String> = existing_trade_log.iter().map(|t| t.id.clone()).collect();
    // Accepted rows join the set, so a fill repeated inside the same file counts once.
    let new_rows: Vec<LoggedTrade> =
        parsed_trades.iter().filter(|trade| ids.insert(trade.id.clone())).cloned().collect();
    let duplicate_count = parsed_trades.len() - new_rows.len();
    (new_rows, duplicate_count)
}

/// Reads a CSV export and returns what would be imported. Nothing is saved here.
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
            Err(reason) => errors.push(CsvImportError { line: row.line, reason }),
            Ok(None) => skipped_zero_pnl_openings += 1,
            Ok(Some(trade)) => parsed.push(trade),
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
