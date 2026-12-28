//! What an import returns: journal rows and the errors, as the TypeScript writes them.

use serde::{Serialize, Serializer};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CsvVenue {
    Binance,
    Bybit,
    Okx,
    Hyperliquid,
    Generic,
}

impl CsvVenue {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            CsvVenue::Binance => "binance",
            CsvVenue::Bybit => "bybit",
            CsvVenue::Okx => "okx",
            CsvVenue::Hyperliquid => "hyperliquid",
            CsvVenue::Generic => "generic",
        }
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

impl TradeDirection {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            TradeDirection::Long => "Long",
            TradeDirection::Short => "Short",
        }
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
