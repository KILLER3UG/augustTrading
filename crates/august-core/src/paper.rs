//! Port of `src/services/paper/paperCore.ts` — the deterministic core of the
//! local Paper Trading Broker.
//!
//! August places no real orders and holds no exchange keys. Every number here
//! is a SIMULATION of an execution, computed locally from public market data.
//! The core is pure: no network, no clock read, no persistence.
//!
//! Ported surface: config normalisation, funding slots, isolated liquidation,
//! sizing, quote → fill resolution, funding accrual and one-tick evaluation
//! (limit fills, exits, partial take-profits, kill-switch). `placePaperOrder`
//! and `paperAccountView` are not ported here.
//!
//! Invariants (never delegated to a model):
//!  - market fills cross the L2 ladder (or a FLAGGED conservative fallback);
//!  - resting limits fill on a STRICT cross — a touch is not a fill;
//!  - stop exits take taker fee + adverse slippage, resting TP takes maker;
//!  - liquidation is a MARK-price breach, never a wick of the last price;
//!  - funding accrues only at 00:00 / 08:00 / 16:00 UTC on full notional;
//!  - every refusal is a structured receipt with ZERO state mutation.
//!
//! Numbers are `f64` throughout, mirroring JavaScript's single number type;
//! `js_round` reproduces `Math.round` (half toward +∞) where Rust's
//! `f64::round` (half away from zero) would differ on negative halves.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

// ── constants ───────────────────────────────────────────────────────────────

/// Fees on FULL notional (qty × execPrice), in basis points.
pub const PAPER_MAKER_FEE_BPS: f64 = 2.0; // 0.02 %
pub const PAPER_TAKER_FEE_BPS: f64 = 5.0; // 0.05 %
/// Maintenance margin rate used for the isolated liquidation price (0.5 %).
pub const PAPER_MAINTENANCE_MARGIN_RATE: f64 = 0.005;
/// Adverse price slippage applied to a stop-market fill, in bps.
pub const PAPER_STOP_SLIPPAGE_BPS: f64 = 5.0;
/// Declared, capped liquidation slippage (10 bps): a liquidation exits at the
/// position's OWN isolated liquidation price, never at the gapped mark print.
pub const PAPER_LIQUIDATION_SLIPPAGE_BPS: f64 = 10.0;
/// Conservative spread+impact fallback when depth is unavailable.
pub const PAPER_FALLBACK_SPREAD_BPS: f64 = 4.0;
pub const PAPER_FALLBACK_IMPACT_BPS: f64 = 3.0;
/// 8-hour Binance funding cadence.
pub const FUNDING_INTERVAL_MS: f64 = 8.0 * 60.0 * 60.0 * 1000.0;
/// Legacy cap retained only as a documented constant. The authoritative closed
/// ledger is NEVER capped; a capped view belongs to the UI.
pub const PAPER_CLOSED_TRADE_CAP: usize = 250;

// ── numeric helpers that follow JavaScript semantics ───────────────────────

/// `Math.round`: ties round toward +∞, unlike Rust's `f64::round`.
fn js_round(x: f64) -> f64 {
    if x.is_finite() {
        (x + 0.5).floor()
    } else {
        x
    }
}

/// `Math.min` that propagates NaN like JavaScript.
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

/// `Math.max` that propagates NaN like JavaScript.
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

fn round2(n: f64) -> f64 {
    js_round(n * 100.0) / 100.0
}

fn round6(n: f64) -> f64 {
    js_round(n * 1e6) / 1e6
}

fn finite_positive(n: f64) -> bool {
    n.is_finite() && n > 0.0
}

fn finite_positive_opt(n: Option<f64>) -> Option<f64> {
    n.filter(|v| finite_positive(*v))
}

/// `String(n)` for the values that reach an audited line: shortest round-trip
/// digits, with JavaScript's exponent switch at 1e21 / 1e-6.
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

/// `n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })`.
fn grouped_fixed_2(n: f64) -> String {
    let fixed = format!("{:.2}", n);
    let (int_part, frac) = fixed.split_once('.').unwrap_or((fixed.as_str(), "00"));
    let mut grouped = String::new();
    let digits: Vec<char> = int_part.chars().collect();
    for (i, ch) in digits.iter().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            grouped.push(',');
        }
        grouped.push(*ch);
    }
    format!("{}.{}", grouped, frac)
}

fn signed_usd(n: f64) -> String {
    let sign = if n >= 0.0 { '+' } else { '-' };
    format!("{sign}${}", grouped_fixed_2(n.abs()))
}

/// `paperCore`'s `roundPrice` (two decimals) used in audited lines.
fn round_price(n: f64) -> f64 {
    round2(n)
}

// ── config ─────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperRiskLimits {
    pub starting_balance_usd: f64,
    pub maker_fee_bps: f64,
    pub taker_fee_bps: f64,
    pub max_risk_per_trade_pct: f64,
    pub max_leverage: f64,
    pub max_concurrent_positions: f64,
    pub daily_drawdown_kill_switch_pct: f64,
}

pub fn default_paper_risk_limits() -> PaperRiskLimits {
    PaperRiskLimits {
        starting_balance_usd: 10_000.0,
        maker_fee_bps: PAPER_MAKER_FEE_BPS,
        taker_fee_bps: PAPER_TAKER_FEE_BPS,
        max_risk_per_trade_pct: 1.0,
        max_leverage: 10.0,
        max_concurrent_positions: 3.0,
        daily_drawdown_kill_switch_pct: 3.0,
    }
}

/// The stored account config: risk limits plus the two switches.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperAccountConfig {
    /// Default ON for interactive chat. Settings-only mutation.
    pub enabled: bool,
    /// Default strictly OFF — the seat never watches orders on its own.
    pub allow_autonomous_watch: bool,
    #[serde(flatten)]
    pub limits: PaperRiskLimits,
}

pub fn default_paper_account_config() -> PaperAccountConfig {
    PaperAccountConfig {
        enabled: true,
        allow_autonomous_watch: false,
        limits: default_paper_risk_limits(),
    }
}

/// The untrusted stored shape handed to [`normalize_paper_config`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct PaperConfigInput {
    pub enabled: Option<bool>,
    pub allow_autonomous_watch: Option<bool>,
    pub starting_balance_usd: Option<f64>,
    pub maker_fee_bps: Option<f64>,
    pub taker_fee_bps: Option<f64>,
    pub max_risk_per_trade_pct: Option<f64>,
    pub max_leverage: Option<f64>,
    pub max_concurrent_positions: Option<f64>,
    pub daily_drawdown_kill_switch_pct: Option<f64>,
}

/// Clamp every stored field. Never trust the stored shape.
pub fn normalize_paper_config(input: Option<&PaperConfigInput>) -> PaperAccountConfig {
    let d = default_paper_account_config();
    let num = |v: Option<f64>, fallback: f64, min: f64, max: f64| -> f64 {
        match v {
            Some(x) if x.is_finite() => js_min(max, js_max(min, x)),
            _ => fallback,
        }
    };
    let get = |f: fn(&PaperConfigInput) -> Option<f64>| input.and_then(f);
    PaperAccountConfig {
        enabled: !matches!(input.and_then(|i| i.enabled), Some(false)),
        allow_autonomous_watch: matches!(input.and_then(|i| i.allow_autonomous_watch), Some(true)),
        limits: PaperRiskLimits {
            starting_balance_usd: num(
                get(|i| i.starting_balance_usd),
                d.limits.starting_balance_usd,
                100.0,
                10_000_000.0,
            ),
            maker_fee_bps: num(get(|i| i.maker_fee_bps), d.limits.maker_fee_bps, 0.0, 100.0),
            taker_fee_bps: num(get(|i| i.taker_fee_bps), d.limits.taker_fee_bps, 0.0, 100.0),
            max_risk_per_trade_pct: num(
                get(|i| i.max_risk_per_trade_pct),
                d.limits.max_risk_per_trade_pct,
                0.05,
                5.0,
            ),
            max_leverage: num(get(|i| i.max_leverage), d.limits.max_leverage, 1.0, 125.0)
                .floor(),
            max_concurrent_positions: num(
                get(|i| i.max_concurrent_positions),
                d.limits.max_concurrent_positions,
                1.0,
                20.0,
            )
            .floor(),
            daily_drawdown_kill_switch_pct: num(
                get(|i| i.daily_drawdown_kill_switch_pct),
                d.limits.daily_drawdown_kill_switch_pct,
                0.1,
                50.0,
            ),
        },
    }
}

// ── state vocabulary ───────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PaperSide {
    Long,
    Short,
}

impl PaperSide {
    fn is_long(self) -> bool {
        matches!(self, Self::Long)
    }

    fn as_upper(self) -> &'static str {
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
    fn as_str(self) -> &'static str {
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
    /// Cumulative 8h funding PAID, SIGNED: positive = paid by the position,
    /// negative = received by a short. Missing means 0 in stored data.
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

/// `new Date(nowMs).toISOString().slice(0, 10)`. A non-finite timestamp yields
/// an empty key (the JS original throws a RangeError instead).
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

// ── derived numbers ────────────────────────────────────────────────────────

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

// ── deterministic quote → fill ─────────────────────────────────────────────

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

/// Walk the L2 ladder best-first and return the VWAP fill for an exact
/// notional, or `None` when the visible depth cannot carry it. Mirrors
/// `estimateBookSlippage` in `MarketDataService`: the VWAP is rounded to eight
/// decimals and `available` means the notional was fully consumed.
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

/// Resolve a market fill from a quote. L2 is authoritative when it can carry
/// the notional; a thin/absent book falls back to spread+impact with an
/// explicit flag — never an unflagged "live" price.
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

// ── sizing ─────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy)]
pub struct SizingInput {
    pub entry_price: f64,
    pub stop_loss: f64,
    pub side: PaperSide,
    pub equity_usd: f64,
    pub free_margin_usd: f64,
    pub risk_pct: Option<f64>,
    pub notional_usd: Option<f64>,
    pub leverage: Option<f64>,
    pub limits: PaperRiskLimits,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SizingResult {
    pub qty: f64,
    pub notional_usd: f64,
    pub risk_usd: f64,
    pub leverage: f64,
    pub margin_usd: f64,
}

/// Pure sizing + risk-wall check. A refusal is a value, never a panic.
#[derive(Debug, Clone, PartialEq)]
pub enum SizingOutcome {
    Ok(SizingResult),
    Refused { error: &'static str, reason: String },
}

fn sizing_refuse(error: &'static str, reason: impl Into<String>) -> SizingOutcome {
    SizingOutcome::Refused {
        error,
        reason: reason.into(),
    }
}

pub fn resolve_paper_sizing(input: SizingInput) -> SizingOutcome {
    let limits = input.limits;
    if !finite_positive(input.entry_price) || !finite_positive(input.stop_loss) {
        return sizing_refuse(
            "invalid_levels",
            "entry and stop must be finite positive prices",
        );
    }
    if !finite_positive(input.equity_usd) {
        return sizing_refuse(
            "account_unavailable",
            "equity is not a finite positive number",
        );
    }
    let distance = (input.entry_price - input.stop_loss).abs();
    // NaN-aware guard: `!(distance > 0.0)` rejects a NaN distance, `distance <= 0.0` would not.
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    if !(distance > 0.0) {
        return sizing_refuse("invalid_geometry", "stop must be away from entry");
    }
    if input.side.is_long() && input.stop_loss >= input.entry_price {
        return sizing_refuse("inverted_stop", "a long stop must be below entry");
    }
    if !input.side.is_long() && input.stop_loss <= input.entry_price {
        return sizing_refuse("inverted_stop", "a short stop must be above entry");
    }
    let leverage = match input.leverage {
        Some(l) if l.is_finite() => l.floor(),
        _ => 1.0,
    };
    if !leverage.is_finite() || leverage < 1.0 || leverage > limits.max_leverage {
        return sizing_refuse(
            "leverage_exceeded",
            format!("leverage {}x exceeds the {}x cap", leverage, limits.max_leverage),
        );
    }
    let qty = if let Some(notional) = input.notional_usd {
        if !finite_positive(notional) {
            return sizing_refuse(
                "invalid_notional",
                "notional_usd must be a finite positive amount",
            );
        }
        notional / input.entry_price
    } else if let Some(risk_pct) = input.risk_pct {
        if !finite_positive(risk_pct) {
            return sizing_refuse("invalid_risk", "risk_pct must be a finite positive percent");
        }
        let risk_budget = input.equity_usd * (risk_pct / 100.0);
        risk_budget / distance
    } else {
        return sizing_refuse(
            "missing_size",
            "supply risk_pct or notional_usd — size is never invented",
        );
    };
    if !finite_positive(qty) {
        return sizing_refuse(
            "invalid_size",
            "the computed quantity is not finite and positive",
        );
    }
    let notional_usd = qty * input.entry_price;
    let risk_usd = distance * qty;
    let margin_usd = notional_usd / leverage;
    let max_risk_usd = input.equity_usd * (limits.max_risk_per_trade_pct / 100.0);
    if risk_usd > max_risk_usd * (1.0 + 1e-9) {
        return sizing_refuse(
            "risk_exceeded",
            format!(
                "risk ${} exceeds the {}% cap (${})",
                js_number_string(round2(risk_usd)),
                js_number_string(limits.max_risk_per_trade_pct),
                js_number_string(round2(max_risk_usd))
            ),
        );
    }
    if margin_usd > input.free_margin_usd + 1e-9 {
        return sizing_refuse(
            "margin_insufficient",
            format!(
                "isolated margin ${} exceeds free margin ${}",
                js_number_string(round2(margin_usd)),
                js_number_string(round2(input.free_margin_usd))
            ),
        );
    }
    SizingOutcome::Ok(SizingResult {
        qty,
        notional_usd,
        risk_usd,
        leverage,
        margin_usd,
    })
}

// ── settlement ────────────────────────────────────────────────────────────

pub fn settle_position(
    position: &PaperPosition,
    exit_price: f64,
    exit_fee_usd: f64,
    exit_reason: PaperExitReason,
    now_ms: f64,
) -> PaperSettledTrade {
    let signed_move = if position.side.is_long() {
        exit_price - position.entry_price
    } else {
        position.entry_price - exit_price
    };
    let gross_pnl_usd = signed_move * position.qty;
    let fees_usd = position.entry_fee_usd + exit_fee_usd;
    let funding_paid_usd = position.funding_paid_usd;
    let net_pnl_usd = gross_pnl_usd - fees_usd - funding_paid_usd;
    let r_multiple = if position.risk_usd > 0.0 {
        net_pnl_usd / position.risk_usd
    } else {
        0.0
    };
    PaperSettledTrade {
        position_id: position.id.clone(),
        symbol: position.symbol.clone(),
        side: position.side,
        qty: round6(position.qty),
        closed_qty: round6(position.qty),
        entry_price: position.entry_price,
        exit_price,
        gross_pnl_usd: round2(gross_pnl_usd),
        fees_usd: round2(fees_usd),
        funding_paid_usd: round2(funding_paid_usd),
        net_pnl_usd: round2(net_pnl_usd),
        r_multiple: js_round(r_multiple * 10_000.0) / 10_000.0,
        exit_reason,
        stop_loss: Some(position.stop_loss),
        take_profits: Some(position.take_profits.clone()),
        opened_at: position.opened_at,
        closed_at: now_ms,
        leverage: position.leverage,
        skill_slug: position.skill_slug.clone(),
        thesis: position.thesis.clone(),
    }
}

// ── events ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub struct PaperEvent {
    /// `entry_fill | pending_fill | sl | tp | liquidation | manual_close |
    /// funding | modify | cancel | kill_switch`.
    pub event_type: String,
    pub symbol: String,
    pub position_id: Option<String>,
    pub order_id: Option<String>,
    pub price: Option<f64>,
    pub amount_usd: Option<f64>,
    pub at: f64,
    /// Audited line the UI renders verbatim.
    pub line: String,
}

// ── funding ───────────────────────────────────────────────────────────────

/// One funding observation bucketed to its UTC 8h settlement slot.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperFundingFrame {
    pub slot_ms: f64,
    pub rate: f64,
    /// Mark observed in that slot; the notional is qty × mark.
    pub mark_price: Option<f64>,
}

/// Settle every crossed 8h funding slot for EVERY open position, in place.
/// Shared by the tick sweep AND the manual-close path.
pub fn accrue_paper_funding(
    account: &mut PaperAccount,
    now_ms: f64,
    rate: Option<f64>,
    frames: Option<&[PaperFundingFrame]>,
    reference_mark: Option<f64>,
    events: &mut Vec<PaperEvent>,
    symbol: Option<&str>,
) {
    if account.positions.is_empty() {
        return;
    }
    let target_symbol = symbol
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_uppercase());
    // Mirrors `Map.set`: for a repeated slot the LAST frame wins, so search
    // from the back.
    let usable_frames: Vec<&PaperFundingFrame> = frames
        .map(|list| {
            list.iter()
                .filter(|f| f.slot_ms.is_finite() && f.rate.is_finite())
                .collect()
        })
        .unwrap_or_default();
    let has_frame = !usable_frames.is_empty();
    let fallback_rate = rate.filter(|r| r.is_finite());
    if !has_frame && fallback_rate.is_none() {
        return;
    }
    let reference_mark = finite_positive_opt(reference_mark);
    // Wallet debits are replayed in position order after the loop so the
    // floating-point sequence matches the JS `cash -= payment` per position.
    let mut payments: Vec<f64> = Vec::new();
    for position in account.positions.iter_mut() {
        if let Some(target) = &target_symbol {
            if &position.symbol.to_uppercase() != target {
                continue;
            }
        }
        let slots = utc_funding_slots_between(position.last_funding_slot_ms, now_ms);
        if slots.is_empty() {
            continue;
        }
        let mut payment = 0.0;
        let mut settled_any = false;
        for slot in &slots {
            let frame = usable_frames.iter().rev().find(|f| f.slot_ms == *slot);
            let slot_rate = match frame {
                Some(f) => Some(f.rate),
                None => fallback_rate,
            };
            let Some(slot_rate) = slot_rate else {
                continue;
            };
            settled_any = true;
            let notional_mark = frame
                .and_then(|f| finite_positive_opt(f.mark_price))
                .or(reference_mark)
                .unwrap_or(position.entry_price);
            let slot_payment = position.qty
                * notional_mark
                * slot_rate
                * if position.side.is_long() { 1.0 } else { -1.0 };
            payment += slot_payment;
            // One event PER SLOT: a two-slot crossing is two auditable lines.
            events.push(PaperEvent {
                event_type: "funding".to_string(),
                symbol: position.symbol.clone(),
                position_id: Some(position.id.clone()),
                order_id: None,
                price: None,
                amount_usd: Some(slot_payment),
                at: *slot,
                line: format!(
                    "Paper funding {} · {:.4}% @ {} · {}",
                    position.symbol,
                    slot_rate * 100.0,
                    js_number_string(round_price(notional_mark)),
                    signed_usd(slot_payment)
                ),
            });
        }
        if !settled_any {
            continue;
        }
        // SIGNED: a short receiving positive funding gets a NEGATIVE
        // fundingPaidUsd. Never clamp to zero.
        position.funding_paid_usd = round6(position.funding_paid_usd + payment);
        position.last_funding_slot_ms = *slots.last().unwrap();
        payments.push(payment);
    }
    for payment in payments {
        account.cash_balance_usd -= payment; // negative payment CREDITS the wallet
    }
}

// ── tick evaluation ───────────────────────────────────────────────────────

#[derive(Debug, Clone, Default)]
pub struct PaperTick {
    pub symbol: String,
    pub timestamp: f64,
    pub price: Option<f64>,
    pub high: Option<f64>,
    pub low: Option<f64>,
    pub open: Option<f64>,
    /// Mark price for liquidation — NEVER substituted with a candle wick.
    pub mark_price: Option<f64>,
    /// Live/cached funding rate. `None` (null/undefined in JS) = no accrual.
    pub funding_rate: Option<f64>,
    /// One observed funding frame per crossed 8h slot.
    pub funding_frames: Option<Vec<PaperFundingFrame>>,
    /// Live marks for all held symbols.
    pub mark_prices: Option<HashMap<String, f64>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PaperTickOutcome {
    pub account: PaperAccount,
    pub events: Vec<PaperEvent>,
    pub settlements: Vec<PaperSettledTrade>,
}

fn day_rollover(account: &mut PaperAccount, now_ms: f64, mark_prices: &HashMap<String, f64>) {
    let key = utc_day_key(now_ms);
    if key != account.day_key {
        account.day_key = key;
        // The drawdown window is measured from EQUITY, never cash alone.
        account.day_start_equity_usd = paper_equity(account, mark_prices);
        account.kill_switch_active = false;
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_exit(
    account: &mut PaperAccount,
    position: &PaperPosition,
    exit_price: f64,
    fee_bps: f64,
    reason: PaperExitReason,
    now_ms: f64,
    events: &mut Vec<PaperEvent>,
    settlements: &mut Vec<PaperSettledTrade>,
    label: &str,
) {
    let exit_notional = exit_price * position.qty;
    let exit_fee_usd = exit_notional * (fee_bps / 10_000.0);
    let settled = settle_position(position, exit_price, exit_fee_usd, reason, now_ms);
    // The wallet is debited ONCE per cost: entry fee at entry, funding at each
    // accrual boundary. The close adds only the price move minus EXIT fee.
    account.cash_balance_usd += settled.gross_pnl_usd - exit_fee_usd;
    account.positions.retain(|p| p.id != position.id);
    // Authoritative ledger: NEVER cap.
    account.closed_trades.insert(0, settled.clone());
    settlements.push(settled.clone());
    events.push(PaperEvent {
        event_type: reason.as_str().to_string(),
        symbol: position.symbol.clone(),
        position_id: Some(position.id.clone()),
        order_id: None,
        price: Some(exit_price),
        amount_usd: Some(settled.net_pnl_usd),
        at: now_ms,
        line: format!(
            "{} {} · {} @ {} · net {}",
            label,
            position.symbol,
            js_number_string(position.qty),
            js_number_string(round_price(exit_price)),
            signed_usd(settled.net_pnl_usd)
        ),
    });
}

/// Scale out at ONE resting target. The nearest crossed target is filled
/// first; when targets remain the position stays open with reduced qty.
fn apply_partial_tp(
    account: &mut PaperAccount,
    position: &PaperPosition,
    hit_tp: f64,
    now_ms: f64,
    events: &mut Vec<PaperEvent>,
    settlements: &mut Vec<PaperSettledTrade>,
) {
    let remaining_tps: Vec<f64> = position
        .take_profits
        .iter()
        .copied()
        .filter(|tp| *tp != hit_tp)
        .collect();
    if remaining_tps.is_empty() || position.qty <= 0.0 {
        let maker_fee_bps = account.config.limits.maker_fee_bps;
        apply_exit(
            account,
            position,
            hit_tp,
            maker_fee_bps,
            PaperExitReason::Tp,
            now_ms,
            events,
            settlements,
            "Paper TP",
        );
        return;
    }
    let slice_qty = position.qty / (remaining_tps.len() as f64 + 1.0);
    let fraction = slice_qty / position.qty;
    let slice = PaperPosition {
        qty: slice_qty,
        closed_qty: slice_qty,
        entry_fee_usd: position.entry_fee_usd * fraction,
        funding_paid_usd: position.funding_paid_usd * fraction,
        risk_usd: position.risk_usd * fraction,
        margin_usd: position.margin_usd * fraction,
        take_profits: vec![hit_tp],
        ..position.clone()
    };
    let exit_fee_usd = slice_qty * hit_tp * (account.config.limits.maker_fee_bps / 10_000.0);
    let settled = settle_position(&slice, hit_tp, exit_fee_usd, PaperExitReason::Tp, now_ms);
    account.cash_balance_usd += settled.gross_pnl_usd - exit_fee_usd;
    account.closed_trades.insert(0, settled.clone());
    settlements.push(settled.clone());
    events.push(PaperEvent {
        event_type: "tp".to_string(),
        symbol: position.symbol.clone(),
        position_id: Some(position.id.clone()),
        order_id: None,
        price: Some(hit_tp),
        amount_usd: Some(settled.net_pnl_usd),
        at: now_ms,
        line: format!(
            "Paper TP {} · {} @ {} · net {} · partial",
            position.symbol,
            js_number_string(round6(slice_qty)),
            js_number_string(round_price(hit_tp)),
            signed_usd(settled.net_pnl_usd)
        ),
    });
    let rest = PaperPosition {
        qty: position.qty - slice_qty,
        closed_qty: round6(position.closed_qty + slice_qty),
        entry_fee_usd: position.entry_fee_usd - slice.entry_fee_usd,
        funding_paid_usd: position.funding_paid_usd - slice.funding_paid_usd,
        risk_usd: position.risk_usd - slice.risk_usd,
        margin_usd: position.margin_usd - slice.margin_usd,
        take_profits: remaining_tps,
        ..position.clone()
    };
    for p in account.positions.iter_mut() {
        if p.id == position.id {
            *p = rest.clone();
        }
    }
}

/// Nearest crossed target by distance from entry, NOT first array element.
fn nearest_crossed_tp(position: &PaperPosition, low: f64, high: f64) -> Option<f64> {
    let mut best: Option<f64> = None;
    let mut best_distance = f64::INFINITY;
    for tp in &position.take_profits {
        let crossed = if position.side.is_long() {
            high > *tp
        } else {
            low < *tp
        };
        if !crossed {
            continue;
        }
        let distance = (tp - position.entry_price).abs();
        if distance < best_distance {
            best = Some(*tp);
            best_distance = distance;
        }
    }
    best
}

/// Evaluate one mark/tick against the account. Pure: returns a NEW account.
pub fn evaluate_paper_tick(account: &PaperAccount, tick: &PaperTick) -> PaperTickOutcome {
    let mut next = account.clone();
    let mut events: Vec<PaperEvent> = Vec::new();
    let mut settlements: Vec<PaperSettledTrade> = Vec::new();
    if !account.config.enabled {
        return PaperTickOutcome {
            account: next,
            events,
            settlements,
        };
    }
    let now_ms = tick.timestamp;
    if !now_ms.is_finite() {
        return PaperTickOutcome {
            account: next,
            events,
            settlements,
        };
    }
    let tick_mark = finite_positive_opt(tick.mark_price).or(tick.price);
    let mut tick_marks: HashMap<String, f64> = tick.mark_prices.clone().unwrap_or_default();
    // A frame with no usable price must not CLOBBER a live mark to 0.
    if let Some(mark) = finite_positive_opt(tick_mark) {
        tick_marks.insert(tick.symbol.clone(), mark);
    }
    day_rollover(&mut next, now_ms, &tick_marks);

    // 1. Resting entry limits — strict cross, maker fee. The kill-switch halts
    //    ENTRIES: a resting limit is left resting, never canceled.
    if !next.kill_switch_active {
        for order in next.pending_orders.clone() {
            if order.symbol != tick.symbol {
                continue;
            }
            let low = tick.low.filter(|v| v.is_finite()).or(tick.price);
            let high = tick.high.filter(|v| v.is_finite()).or(tick.price);
            let (Some(low), Some(high)) = (low, high) else {
                continue;
            };
            if !finite_positive(low) || !finite_positive(high) {
                continue;
            }
            let crosses = if order.side.is_long() {
                low < order.limit_price
            } else {
                high > order.limit_price
            };
            if !crosses {
                continue; // a mere touch never fills
            }
            if next.positions.len() as f64 >= next.config.limits.max_concurrent_positions {
                continue;
            }
            // The fill can never be worse than the limit for a maker order.
            let fill_price = order.limit_price;
            let qty = order.qty;
            let notional = qty * fill_price;
            let entry_fee_usd = notional * (next.config.limits.maker_fee_bps / 10_000.0);
            let position = PaperPosition {
                id: order
                    .id
                    .strip_prefix("ord-")
                    .map(|rest| format!("pos-{}", rest))
                    .unwrap_or_else(|| order.id.clone()),
                symbol: order.symbol.clone(),
                side: order.side,
                qty,
                entry_price: fill_price,
                liquidation_price: isolated_liquidation_price(
                    fill_price,
                    order.side,
                    order.leverage,
                ),
                stop_loss: order.stop_loss,
                take_profits: order.take_profits.clone(),
                leverage: order.leverage,
                margin_usd: notional / order.leverage,
                risk_usd: order.risk_usd,
                entry_fee_usd,
                opened_at: now_ms,
                funding_paid_usd: 0.0,
                last_funding_slot_ms: now_ms,
                closed_qty: 0.0,
                skill_slug: order.skill_slug.clone(),
                thesis: order.thesis.clone(),
            };
            next.cash_balance_usd -= entry_fee_usd;
            next.positions.push(position.clone());
            next.pending_orders.retain(|o| o.id != order.id);
            events.push(PaperEvent {
                event_type: "pending_fill".to_string(),
                symbol: order.symbol.clone(),
                position_id: Some(position.id.clone()),
                order_id: Some(order.id.clone()),
                price: Some(fill_price),
                amount_usd: None,
                at: now_ms,
                line: format!(
                    "Paper {} {} · {} @ {} · LIMIT",
                    position.side.as_upper(),
                    position.symbol,
                    js_number_string(qty),
                    js_number_string(round_price(fill_price))
                ),
            });
        }
    }

    // 2. Funding accrual — every crossed slot, before exits so a settled
    //    receipt includes every payment owed up to the close.
    accrue_paper_funding(
        &mut next,
        now_ms,
        tick.funding_rate,
        tick.funding_frames.as_deref(),
        finite_positive_opt(tick.mark_price),
        &mut events,
        Some(&tick.symbol),
    );

    // 3. Open position exits. Liquidation is checked on MARK only, never a wick.
    for position in account.positions.clone() {
        if position.symbol != tick.symbol {
            continue;
        }
        let mark = finite_positive_opt(tick.mark_price);
        let liquidated = mark.is_some_and(|mark| {
            if position.side.is_long() {
                mark <= position.liquidation_price
            } else {
                mark >= position.liquidation_price
            }
        });
        if let (true, Some(_)) = (liquidated, mark) {
            // Exit at the position's OWN liquidation level with only a DECLARED
            // capped slippage — NEVER at the gapped mark print.
            let slip = PAPER_LIQUIDATION_SLIPPAGE_BPS / 10_000.0;
            let exit_price = if position.side.is_long() {
                position.liquidation_price * (1.0 - slip)
            } else {
                position.liquidation_price * (1.0 + slip)
            };
            let taker_fee_bps = next.config.limits.taker_fee_bps;
            apply_exit(
                &mut next,
                &position,
                exit_price,
                taker_fee_bps,
                PaperExitReason::Liquidation,
                now_ms,
                &mut events,
                &mut settlements,
                "Paper LIQUIDATION",
            );
            continue;
        }
        let low = tick.low.filter(|v| v.is_finite()).or(tick.price);
        let high = tick.high.filter(|v| v.is_finite()).or(tick.price);
        let (Some(low), Some(high)) = (low, high) else {
            continue;
        };
        if !finite_positive(low) || !finite_positive(high) {
            continue;
        }

        let stop_hit = if position.side.is_long() {
            low <= position.stop_loss
        } else {
            high >= position.stop_loss
        };
        if stop_hit {
            // Realistic stop fill: adverse reference, then adverse slippage.
            let adverse = if position.side.is_long() {
                low.min(position.stop_loss)
            } else {
                high.max(position.stop_loss)
            };
            let open = finite_positive_opt(tick.open);
            let fill_price = paper_stop_fill_price(
                position.side.is_long(),
                adverse,
                open,
                PAPER_STOP_SLIPPAGE_BPS,
            );
            let taker_fee_bps = next.config.limits.taker_fee_bps;
            apply_exit(
                &mut next,
                &position,
                fill_price,
                taker_fee_bps,
                PaperExitReason::Sl,
                now_ms,
                &mut events,
                &mut settlements,
                "Paper SL",
            );
            continue;
        }

        // Resting TP limits: maker fee, strict cross only. Nearest first.
        if let Some(hit_tp) = nearest_crossed_tp(&position, low, high) {
            apply_partial_tp(&mut next, &position, hit_tp, now_ms, &mut events, &mut settlements);
        }
    }

    // 4. Daily drawdown kill-switch — halts ENTRIES only, never an exit.
    let equity = paper_equity(&next, &tick_marks);
    let day_start = next.day_start_equity_usd;
    let drawdown_pct = if day_start > 0.0 {
        ((day_start - equity) / day_start) * 100.0
    } else {
        0.0
    };
    if drawdown_pct >= next.config.limits.daily_drawdown_kill_switch_pct {
        next.kill_switch_active = true;
    }

    PaperTickOutcome {
        account: next,
        events,
        settlements,
    }
}

/// `paperExecution`'s `roundPrice`, used for simulated exit fills.
fn paper_execution_round_price(n: f64) -> f64 {
    if !n.is_finite() {
        return 0.0;
    }
    let abs = n.abs();
    if abs >= 100.0 {
        js_round(n * 100.0) / 100.0
    } else if abs >= 1.0 {
        js_round(n * 10_000.0) / 10_000.0
    } else {
        // Number(n.toPrecision(6))
        if n == 0.0 {
            return 0.0;
        }
        let exponent = n.abs().log10().floor() as i32;
        let decimals = (5 - exponent).max(0) as usize;
        format!("{:.*}", decimals, n)
            .parse::<f64>()
            .unwrap_or(n)
    }
}

/// The part of `paperExecution.computePaperExitFill` a stop exit uses:
/// `exitKind: 'sl'` with `spreadBps: 0`, so the friction is slippage alone,
/// applied exactly once against the adverse reference (gap-open aware).
fn paper_stop_fill_price(
    is_long: bool,
    reference_price: f64,
    bar_open: Option<f64>,
    slippage_bps: f64,
) -> f64 {
    let open = bar_open.filter(|v| v.is_finite() && *v > 0.0);
    let base = match open {
        Some(open) if (is_long && open < reference_price) || (!is_long && open > reference_price) => {
            open
        }
        _ => reference_price,
    };
    let slip_factor = slippage_bps / 10_000.0;
    let raw_fill = if is_long {
        base * (1.0 - slip_factor)
    } else {
        base * (1.0 + slip_factor)
    };
    paper_execution_round_price(raw_fill)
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

    fn case<'a>(fx: &'a Value, name: &str) -> &'a Value {
        fx["cases"]
            .as_array()
            .expect("cases array")
            .iter()
            .find(|c| c["name"] == Value::String(name.to_string()))
            .unwrap_or_else(|| panic!("fixture case {name} exists"))
    }

    /// Numeric-aware JSON equality: the fixture stores JS integers (640) while
    /// serde renders the same f64 as 640.0.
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

    fn fixture_case_json(c: &Value) -> String {
        serde_json::to_string(c).expect("case serializes")
    }

    #[test]
    fn normalize_config_clamps() {
        let fx = fixture();
        let c = case(&fx, "normalize-config-clamps");
        // The generator's input (scripts/export-rust-parity-fixtures.ts):
        // { startingBalanceUsd: 50, maxLeverage: 12.9,
        //   maxConcurrentPositions: NaN, makerFeeBps: 999, enabled: false }
        let input = PaperConfigInput {
            enabled: Some(false),
            starting_balance_usd: Some(50.0),
            max_leverage: Some(12.9),
            max_concurrent_positions: Some(f64::NAN),
            maker_fee_bps: Some(999.0),
            ..Default::default()
        };
        let got = serde_json::to_value(normalize_paper_config(Some(&input))).unwrap();
        assert!(json_eq(&got, &c["expected"]), "config mismatch: {}", fixture_case_json(c));
    }

    #[test]
    fn funding_slots() {
        let fx = fixture();
        for name in ["funding-slots-boundaries", "funding-slots-empty"] {
            let c = case(&fx, name);
            let input = c["input"].as_array().expect("pair");
            let from = input[0].as_f64().unwrap();
            let to = input[1].as_f64().unwrap();
            let got: Vec<f64> = utc_funding_slots_between(from, to);
            let expected: Vec<f64> = c["expected"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_f64().unwrap())
                .collect();
            assert_eq!(got, expected, "funding slots mismatch: {name}");
        }
    }

    #[test]
    fn isolated_liquidation() {
        let fx = fixture();
        for name in [
            "isolated-liquidation-long-10x",
            "isolated-liquidation-short-10x",
        ] {
            let c = case(&fx, name);
            let input = c["input"].as_array().unwrap();
            let entry = input[0].as_f64().unwrap();
            let side = match input[1].as_str().unwrap() {
                "long" => PaperSide::Long,
                "short" => PaperSide::Short,
                other => panic!("unknown side {other}"),
            };
            let leverage = input[2].as_f64().unwrap();
            let got = isolated_liquidation_price(entry, side, leverage);
            let expected = c["expected"].as_f64().unwrap();
            assert_eq!(got, expected, "liquidation mismatch: {name}");
        }
    }

    #[test]
    fn sizing() {
        let fx = fixture();
        let limits = default_paper_risk_limits();
        for name in [
            "sizing-notional",
            "sizing-risk-exceeded",
            "sizing-invalid-geometry",
        ] {
            let c = case(&fx, name);
            let over = &c["input"];
            // The fixture stores only the case's overrides over the generator's
            // base input; the base below reproduces it.
            let mut input = SizingInput {
                entry_price: 100.0,
                stop_loss: 99.0,
                side: PaperSide::Long,
                equity_usd: 10_000.0,
                free_margin_usd: 10_000.0,
                risk_pct: None,
                notional_usd: None,
                leverage: Some(5.0),
                limits,
            };
            if let Some(v) = over.get("entryPrice").and_then(Value::as_f64) {
                input.entry_price = v;
            }
            if let Some(v) = over.get("stopLoss").and_then(Value::as_f64) {
                input.stop_loss = v;
            }
            if let Some(v) = over.get("side").and_then(Value::as_str) {
                input.side = if v == "long" {
                    PaperSide::Long
                } else {
                    PaperSide::Short
                };
            }
            if let Some(v) = over.get("equityUsd").and_then(Value::as_f64) {
                input.equity_usd = v;
            }
            if let Some(v) = over.get("freeMarginUsd").and_then(Value::as_f64) {
                input.free_margin_usd = v;
            }
            if let Some(v) = over.get("riskPct").and_then(Value::as_f64) {
                input.risk_pct = Some(v);
            }
            if let Some(v) = over.get("notionalUsd").and_then(Value::as_f64) {
                input.notional_usd = Some(v);
            }
            if let Some(v) = over.get("leverage").and_then(Value::as_f64) {
                input.leverage = Some(v);
            }
            if over.get("limits").is_some() {
                input.limits = serde_json::from_value(over["limits"].clone()).unwrap();
            }

            let expected = &c["expected"];
            match resolve_paper_sizing(input) {
                SizingOutcome::Ok(value) => {
                    assert_eq!(expected["ok"], Value::Bool(true), "{name}: expected refusal");
                    let got = serde_json::to_value(value).unwrap();
                    assert!(
                        json_eq(&got, &expected["value"]),
                        "{name}: sizing value mismatch: {}",
                        fixture_case_json(c)
                    );
                }
                SizingOutcome::Refused { error, reason } => {
                    assert_eq!(expected["ok"], Value::Bool(false), "{name}: expected ok");
                    assert_eq!(error, expected["error"].as_str().unwrap(), "{name}: error");
                    assert_eq!(reason, expected["reason"].as_str().unwrap(), "{name}: reason");
                }
            }
        }
    }

    #[test]
    fn market_fill_l2_walk() {
        let fx = fixture();
        let c = case(&fx, "fill-l2-walk");
        let notional = c["input"]["notionalUsd"].as_f64().unwrap();
        let quote: PaperQuote = serde_json::from_value(c["input"]["quote"].clone()).unwrap();
        let fill = resolve_market_fill(PaperSide::Long, notional, &quote).expect("l2 fill");
        assert_eq!(fill.price, c["expected"]["price"].as_f64().unwrap());
        assert_eq!(fill.source, FillSource::L2);
        assert!(!fill.fallback);
    }

    #[test]
    fn kill_switch_arms_on_equity_drawdown() {
        let fx = fixture();
        let c = case(&fx, "kill-switch-arms-on-equity-drawdown");
        let account: PaperAccount = serde_json::from_value(c["input"]["account"].clone()).unwrap();
        let mut mark_prices = HashMap::new();
        mark_prices.insert("BTCUSDT".to_string(), 100.0);
        let tick = PaperTick {
            symbol: "BTCUSDT".to_string(),
            timestamp: 2_000_000_000_000.0, // T0, the day the account's dayKey names
            price: Some(100.0),
            mark_price: Some(100.0),
            mark_prices: Some(mark_prices),
            ..Default::default()
        };
        let outcome = evaluate_paper_tick(&account, &tick);
        assert_eq!(
            outcome.account.kill_switch_active,
            c["expected"]["active"].as_bool().unwrap()
        );
        assert_eq!(
            outcome.events.len() as u64,
            c["expected"]["events"].as_u64().unwrap()
        );
    }

    #[test]
    fn market_fill_fallbacks() {
        // No depth, two-sided book: flagged spread fallback.
        let quote = PaperQuote {
            best_bid: Some(99.9),
            best_ask: Some(100.1),
            ..Default::default()
        };
        let long = resolve_market_fill(PaperSide::Long, 500.0, &quote).unwrap();
        assert_eq!(long.source, FillSource::SpreadFallback);
        assert!(long.fallback);
        assert_eq!(long.note.as_deref(), Some("order book unavailable"));
        assert!((long.price - 100.1 * 1.0005).abs() < 1e-12);
        let short = resolve_market_fill(PaperSide::Short, 500.0, &quote).unwrap();
        assert!((short.price - 99.9 * 0.9995).abs() < 1e-12);

        // Depth too thin for the notional: still a flagged spread fallback.
        let thin = PaperQuote {
            best_bid: Some(99.9),
            best_ask: Some(100.1),
            depth: Some(OrderBookDepth {
                bids: vec![BookLevel { price: 99.9, qty: 0.1 }],
                asks: vec![BookLevel { price: 100.1, qty: 0.1 }],
            }),
            ..Default::default()
        };
        let thin_fill = resolve_market_fill(PaperSide::Long, 500.0, &thin).unwrap();
        assert_eq!(thin_fill.source, FillSource::SpreadFallback);
        assert_eq!(
            thin_fill.note.as_deref(),
            Some("order book too thin for this notional")
        );

        // Last-only: price fallback.
        let last_only = PaperQuote {
            last: Some(100.0),
            ..Default::default()
        };
        let last = resolve_market_fill(PaperSide::Long, 500.0, &last_only).unwrap();
        assert_eq!(last.source, FillSource::PriceFallback);
        assert!((last.price - 100.05).abs() < 1e-12);

        // No price at all, or a non-positive notional: no fill.
        assert!(resolve_market_fill(PaperSide::Long, 500.0, &PaperQuote::default()).is_none());
        assert!(resolve_market_fill(PaperSide::Long, 0.0, &quote).is_none());
    }

    #[test]
    fn funding_is_signed_and_per_slot() {
        let mut account = create_paper_account(None, 2_000_000_000_000.0);
        let slot = ((2_000_000_000_000.0 / FUNDING_INTERVAL_MS).floor() + 1.0) * FUNDING_INTERVAL_MS;
        account.positions.push(PaperPosition {
            id: "pos-1".to_string(),
            symbol: "BTCUSDT".to_string(),
            side: PaperSide::Short,
            qty: 1.0,
            entry_price: 100.0,
            liquidation_price: 100.0,
            stop_loss: 200.0,
            take_profits: vec![],
            leverage: 10.0,
            margin_usd: 10.0,
            risk_usd: 10.0,
            entry_fee_usd: 0.0,
            opened_at: 2_000_000_000_000.0,
            funding_paid_usd: 0.0,
            last_funding_slot_ms: slot - 1.0,
            closed_qty: 0.0,
            skill_slug: None,
            thesis: None,
        });
        let cash_before = account.cash_balance_usd;
        let mut events = Vec::new();
        accrue_paper_funding(
            &mut account,
            slot,
            Some(0.001),
            None,
            Some(100.0),
            &mut events,
            Some("BTCUSDT"),
        );
        assert_eq!(events.len(), 1);
        // A short receiving positive funding has NEGATIVE fundingPaidUsd and a
        // cash CREDIT.
        assert!((account.positions[0].funding_paid_usd + 0.1).abs() < 1e-12);
        assert!((account.cash_balance_usd - (cash_before + 0.1)).abs() < 1e-12);
        assert_eq!(account.positions[0].last_funding_slot_ms, slot);
    }

    #[test]
    fn tick_fills_limit_scales_out_and_stops() {
        let now = 2_000_000_000_000.0;
        let mut account = create_paper_account(None, now);
        account.pending_orders.push(PaperPendingOrder {
            id: "ord-abc".to_string(),
            symbol: "BTCUSDT".to_string(),
            side: PaperSide::Long,
            limit_price: 100.0,
            qty: 1.0,
            stop_loss: 90.0,
            take_profits: vec![110.0, 120.0],
            leverage: 10.0,
            risk_usd: 10.0,
            created_at: now,
            skill_slug: None,
            thesis: None,
        });
        let tick = |low: f64, high: f64, mark: f64| PaperTick {
            symbol: "BTCUSDT".to_string(),
            timestamp: now,
            price: Some(mark),
            low: Some(low),
            high: Some(high),
            mark_price: Some(mark),
            ..Default::default()
        };

        // A touch at the limit does NOT fill; a strict cross does.
        let touched = evaluate_paper_tick(&account, &tick(100.0, 101.0, 100.0));
        assert_eq!(touched.account.positions.len(), 0);
        assert_eq!(touched.account.pending_orders.len(), 1);
        let filled = evaluate_paper_tick(&account, &tick(99.0, 101.0, 100.0));
        assert_eq!(filled.account.positions.len(), 1);
        assert_eq!(filled.account.pending_orders.len(), 0);
        assert_eq!(filled.account.positions[0].id, "pos-abc");
        account = filled.account;

        // Nearest crossed TP scales out: qty halves, level 110 is gone.
        let scaled = evaluate_paper_tick(&account, &tick(105.0, 115.0, 105.0));
        assert_eq!(scaled.settlements.len(), 1);
        assert_eq!(scaled.account.positions.len(), 1);
        assert!((scaled.account.positions[0].qty - 0.5).abs() < 1e-12);
        assert_eq!(scaled.account.positions[0].take_profits, vec![120.0]);
        account = scaled.account;

        // The stop closes the rest (mark stays above the liquidation price).
        let stopped = evaluate_paper_tick(&account, &tick(85.0, 96.0, 95.0));
        assert_eq!(stopped.settlements.len(), 1);
        assert_eq!(stopped.settlements[0].exit_reason, PaperExitReason::Sl);
        assert_eq!(stopped.account.positions.len(), 0);
        assert_eq!(stopped.account.closed_trades.len(), 2);
    }
}
