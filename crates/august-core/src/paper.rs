//! Paper trading: sizing, fills, funding and one price tick. Twin of `paperCore`, `paperSizing`,
//! `paperFundingCharge` and `paperTick` in `src/services/paper/`: change both. Placing an order and
//! the account view exist only in the TypeScript.
//!
//! Everything here is simulated from public prices. No network, no clock and no saving.
//!
//! The rules:
//!
//! - A market fill walks the order book, or uses a careful estimate that is marked as such.
//! - A limit order fills only when the price goes through it. A touch is not enough.
//! - A stop pays the taker fee and slippage. A target pays the maker fee.
//! - Liquidation uses the mark price, never a wick of the last price.
//! - Funding is charged at 00:00, 08:00 and 16:00 UTC on the full position.
//! - A refusal changes nothing.

mod account;
mod config;
mod fill;
mod funding;
mod numbers;
mod sizing;
#[cfg(test)]
mod tests;
mod tick;

pub use self::account::{
    create_paper_account, isolated_liquidation_price, paper_equity, paper_free_margin,
    paper_margin_used, paper_unrealized_pnl, utc_day_key, utc_funding_slots_between, PaperAccount,
    PaperExitReason, PaperPendingOrder, PaperPosition, PaperSettledTrade, PaperSide,
};
pub use self::config::{
    default_paper_account_config, default_paper_risk_limits, normalize_paper_config,
    PaperAccountConfig, PaperConfigInput, PaperRiskLimits,
};
pub use self::fill::{
    resolve_market_fill, BookLevel, FillSource, OrderBookDepth, PaperFillQuote, PaperQuote,
};
pub use self::funding::{accrue_paper_funding, PaperFundingFrame};
pub use self::sizing::{resolve_paper_sizing, SizingInput, SizingOutcome, SizingResult};
pub use self::tick::{evaluate_paper_tick, settle_position, PaperEvent, PaperTick, PaperTickOutcome};

/// Fees on FULL notional (qty × execPrice), in basis points.
pub const PAPER_MAKER_FEE_BPS: f64 = 2.0; // 0.02 %
/// The owner-approved taker tier, shared with the market and signal cores.
pub use crate::math::FEE_TAKER_BPS as PAPER_TAKER_FEE_BPS; // 0.05 %
/// Maintenance margin rate used for the isolated liquidation price (0.5 %).
pub const PAPER_MAINTENANCE_MARGIN_RATE: f64 = 0.005;
/// Adverse price slippage applied to a stop-market fill, in bps.
pub const PAPER_STOP_SLIPPAGE_BPS: f64 = 5.0;
/// Slippage of a liquidation (10 bps). It exits at the position's own liquidation price, not at the
/// mark price after a gap.
pub const PAPER_LIQUIDATION_SLIPPAGE_BPS: f64 = 10.0;
/// Conservative spread+impact fallback when depth is unavailable.
pub const PAPER_FALLBACK_SPREAD_BPS: f64 = 4.0;
pub const PAPER_FALLBACK_IMPACT_BPS: f64 = 3.0;
/// 8-hour Binance funding cadence.
pub const FUNDING_INTERVAL_MS: f64 = 8.0 * 60.0 * 60.0 * 1000.0;
/// For lists on screen only. The saved list of closed trades is never cut.
pub const PAPER_CLOSED_TRADE_CAP: usize = 250;
