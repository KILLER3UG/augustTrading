//! What a market order would pay.

use serde::{Deserialize, Serialize};

use crate::math::js_round;

use super::{PAPER_FALLBACK_IMPACT_BPS, PAPER_FALLBACK_SPREAD_BPS};
use super::account::PaperSide;
use super::numbers::{finite_positive, finite_positive_opt};

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct BookLevel {
    pub price: f64,
    pub qty: f64,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct OrderBookDepth {
    pub bids: Vec<BookLevel>,
    pub asks: Vec<BookLevel>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperQuote {
    pub best_bid: Option<f64>,
    pub best_ask: Option<f64>,
    pub last: Option<f64>,
    /// Existing L2 snapshot; walked best-first.
    pub depth: Option<OrderBookDepth>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum FillSource {
    #[serde(rename = "l2")]
    L2,
    #[serde(rename = "spread_fallback")]
    SpreadFallback,
    #[serde(rename = "price_fallback")]
    PriceFallback,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PaperFillQuote {
    pub price: f64,
    pub source: FillSource,
    pub fallback: bool,
    pub note: Option<String>,
}

/// The average price of filling this amount from the order book, or `None` when the visible book is
/// too thin. Same as `estimateBookSlippage` in the TypeScript, with eight decimals.
fn l2_vwap(
    bids: &[BookLevel],
    asks: &[BookLevel],
    side: PaperSide,
    notional_usd: f64,
) -> Option<f64> {
    if !notional_usd.is_finite() || notional_usd <= 0.0 {
        return None;
    }
    let ladder = if side.is_long() { asks } else { bids };
    let best = ladder.first().map(|l| l.price).unwrap_or(0.0);
    // NaN-aware guard: `!(best > 0.0)` rejects a NaN best, `best <= 0.0` would not.
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    if !(best > 0.0) {
        return None;
    }
    let mut remaining = notional_usd;
    let mut cost = 0.0;
    let mut qty_filled = 0.0;
    for level in ladder {
        if remaining <= 0.0 {
            break;
        }
        let level_usd = level.price * level.qty;
        let take_usd = level_usd.min(remaining);
        let take_qty = take_usd / level.price;
        cost += take_usd;
        qty_filled += take_qty;
        remaining -= take_usd;
    }
    if remaining > 0.0 || qty_filled <= 0.0 {
        return None;
    }
    let vwap = cost / qty_filled;
    if !finite_positive(vwap) {
        return None;
    }
    Some(js_round(vwap * 1e8) / 1e8)
}

/// The fill of a market order. Uses the order book when it is deep enough, else spread and impact,
/// marked as an estimate.
pub fn resolve_market_fill(
    side: PaperSide,
    notional_usd: f64,
    quote: &PaperQuote,
) -> Option<PaperFillQuote> {
    if !finite_positive(notional_usd) {
        return None;
    }
    if let Some(depth) = &quote.depth {
        if let Some(price) = l2_vwap(&depth.bids, &depth.asks, side, notional_usd) {
            return Some(PaperFillQuote {
                price,
                source: FillSource::L2,
                fallback: false,
                note: None,
            });
        }
    }
    let bid = finite_positive_opt(quote.best_bid);
    let ask = finite_positive_opt(quote.best_ask);
    if let (Some(bid), Some(ask)) = (bid, ask) {
        if ask >= bid {
            let reference = if side.is_long() { ask } else { bid };
            let friction =
                (PAPER_FALLBACK_SPREAD_BPS / 2.0 + PAPER_FALLBACK_IMPACT_BPS) / 10_000.0;
            let price = if side.is_long() {
                reference * (1.0 + friction)
            } else {
                reference * (1.0 - friction)
            };
            return Some(PaperFillQuote {
                price,
                source: FillSource::SpreadFallback,
                fallback: true,
                note: Some(
                    if quote.depth.is_some() {
                        "order book too thin for this notional"
                    } else {
                        "order book unavailable"
                    }
                    .to_string(),
                ),
            });
        }
    }
    if let Some(last) = finite_positive_opt(quote.last) {
        let friction = (PAPER_FALLBACK_SPREAD_BPS / 2.0 + PAPER_FALLBACK_IMPACT_BPS) / 10_000.0;
        let price = if side.is_long() {
            last * (1.0 + friction)
        } else {
            last * (1.0 - friction)
        };
        return Some(PaperFillQuote {
            price,
            source: FillSource::PriceFallback,
            fallback: true,
            note: Some(
                "no two-sided book — priced from last trade with conservative spread+impact"
                    .to_string(),
            ),
        });
    }
    None
}
