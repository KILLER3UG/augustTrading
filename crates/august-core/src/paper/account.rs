//! The paper account, and the numbers that follow from it.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::math::js_round;

use super::{FUNDING_INTERVAL_MS, PAPER_MAINTENANCE_MARGIN_RATE};
use super::config::{normalize_paper_config, PaperAccountConfig, PaperConfigInput};
use super::numbers::{finite_positive_opt, js_max, js_min};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PaperSide {
    Long,
    Short,
}

impl PaperSide {
    pub(super) fn is_long(self) -> bool {
        matches!(self, Self::Long)
    }

    pub(super) fn as_upper(self) -> &'static str {
        match self {
            Self::Long => "LONG",
            Self::Short => "SHORT",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PaperExitReason {
    Sl,
    Tp,
    ManualClose,
    Liquidation,
}

impl PaperExitReason {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Sl => "sl",
            Self::Tp => "tp",
            Self::ManualClose => "manual_close",
            Self::Liquidation => "liquidation",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperPosition {
    pub id: String,
    pub symbol: String,
    pub side: PaperSide,
    pub qty: f64,
    pub entry_price: f64,
    /// Isolated liquidation price from the ORIGINAL leverage.
    pub liquidation_price: f64,
    pub stop_loss: f64,
    pub take_profits: Vec<f64>,
    pub leverage: f64,
    pub margin_usd: f64,
    pub risk_usd: f64,
    pub entry_fee_usd: f64,
    pub opened_at: f64,
    /// Funding so far: positive is paid, negative is received. Missing means 0.
    pub funding_paid_usd: f64,
    /// Last UTC funding slot already settled (exclusive boundary).
    pub last_funding_slot_ms: f64,
    /// Qty already closed by partial TP scale-outs.
    pub closed_qty: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skill_slug: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thesis: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperPendingOrder {
    pub id: String,
    pub symbol: String,
    pub side: PaperSide,
    pub limit_price: f64,
    pub qty: f64,
    pub stop_loss: f64,
    pub take_profits: Vec<f64>,
    pub leverage: f64,
    pub risk_usd: f64,
    pub created_at: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skill_slug: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thesis: Option<String>,
}

/// A settled paper trade: the broker facts a journal row carries.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperSettledTrade {
    pub position_id: String,
    pub symbol: String,
    pub side: PaperSide,
    pub qty: f64,
    pub entry_price: f64,
    pub exit_price: f64,
    /// Qty closed by THIS settlement.
    pub closed_qty: f64,
    pub gross_pnl_usd: f64,
    pub fees_usd: f64,
    pub funding_paid_usd: f64,
    pub net_pnl_usd: f64,
    pub r_multiple: f64,
    pub exit_reason: PaperExitReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_loss: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub take_profits: Option<Vec<f64>>,
    pub opened_at: f64,
    pub closed_at: f64,
    pub leverage: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skill_slug: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thesis: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperAccount {
    pub version: u32,
    pub config: PaperAccountConfig,
    /// Realized wallet: starting balance + net PnL − fees − funding.
    pub cash_balance_usd: f64,
    pub positions: Vec<PaperPosition>,
    pub pending_orders: Vec<PaperPendingOrder>,
    /// Authoritative closed ledger, newest first.
    pub closed_trades: Vec<PaperSettledTrade>,
    /// UTC day (YYYY-MM-DD) the kill-switch window starts from.
    pub day_key: String,
    pub day_start_equity_usd: f64,
    pub kill_switch_active: bool,
}

pub fn create_paper_account(config: Option<&PaperConfigInput>, now_ms: f64) -> PaperAccount {
    let cfg = normalize_paper_config(config);
    PaperAccount {
        version: 1,
        config: cfg,
        cash_balance_usd: cfg.limits.starting_balance_usd,
        positions: Vec::new(),
        pending_orders: Vec::new(),
        closed_trades: Vec::new(),
        day_key: utc_day_key(now_ms),
        day_start_equity_usd: cfg.limits.starting_balance_usd,
        kill_switch_active: false,
    }
}

/// Days since 1970-01-01 for a proleptic Gregorian civil date (Howard Hinnant).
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

/// The UTC day, `YYYY-MM-DD`. Empty for a time that is not a finite number.
pub fn utc_day_key(now_ms: f64) -> String {
    if !now_ms.is_finite() {
        return String::new();
    }
    let days = (now_ms / 86_400_000.0).floor() as i64;
    let (y, m, d) = civil_from_days(days);
    format!("{:04}-{:02}-{:02}", y, m, d)
}

/// UTC funding slots strictly AFTER `from_ms` and <= `to_ms`.
pub fn utc_funding_slots_between(from_ms: f64, to_ms: f64) -> Vec<f64> {
    if !from_ms.is_finite() || !to_ms.is_finite() || to_ms <= from_ms {
        return Vec::new();
    }
    let first = ((from_ms / FUNDING_INTERVAL_MS).floor() + 1.0) * FUNDING_INTERVAL_MS;
    let mut slots = Vec::new();
    let mut t = first;
    while t <= to_ms {
        slots.push(t);
        t += FUNDING_INTERVAL_MS;
    }
    slots
}

pub fn paper_unrealized_pnl(position: &PaperPosition, mark_price: f64) -> f64 {
    if !mark_price.is_finite() || mark_price <= 0.0 {
        return 0.0;
    }
    let movement = if position.side.is_long() {
        mark_price - position.entry_price
    } else {
        position.entry_price - mark_price
    };
    movement * position.qty
}

pub fn paper_margin_used(account: &PaperAccount) -> f64 {
    account.positions.iter().map(|p| p.margin_usd).sum()
}

pub fn paper_equity(account: &PaperAccount, mark_prices: &HashMap<String, f64>) -> f64 {
    let unrealized: f64 = account
        .positions
        .iter()
        .map(|p| {
            // A zero/NaN mark is an ABSENT mark, not a price.
            let mark = mark_prices.get(&p.symbol).copied();
            let mark = finite_positive_opt(mark).unwrap_or(p.entry_price);
            paper_unrealized_pnl(p, mark)
        })
        .sum();
    account.cash_balance_usd + unrealized
}

pub fn paper_free_margin(account: &PaperAccount) -> f64 {
    account.cash_balance_usd - paper_margin_used(account)
}

/// Isolated liquidation price from entry price, side and leverage.
pub fn isolated_liquidation_price(entry_price: f64, side: PaperSide, leverage: f64) -> f64 {
    let safe_leverage = js_max(1.0, js_min(125.0, leverage.floor()));
    let raw = if side.is_long() {
        entry_price * (1.0 - 1.0 / safe_leverage + PAPER_MAINTENANCE_MARGIN_RATE)
    } else {
        entry_price * (1.0 + 1.0 / safe_leverage - PAPER_MAINTENANCE_MARGIN_RATE)
    };
    js_max(0.0, js_round(raw * 1e8) / 1e8)
}
