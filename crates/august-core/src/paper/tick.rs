//! One price tick: funding, stops, targets, liquidation and waiting orders.

use std::collections::HashMap;

use crate::js::{js_number_to_string, js_round};
use crate::paper_execution::round_price as paper_execution_round_price;

use super::{PAPER_LIQUIDATION_SLIPPAGE_BPS, PAPER_STOP_SLIPPAGE_BPS};
use super::account::{
    isolated_liquidation_price, paper_equity, utc_day_key, PaperAccount, PaperExitReason,
    PaperPosition, PaperSettledTrade,
};
use super::funding::{accrue_paper_funding, PaperFundingFrame};
use super::numbers::{finite_positive, finite_positive_opt, round2, round6, round_price, signed_usd};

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
    // Each cost is taken once: the entry fee at entry, funding when it is due. So the close adds
    // only the price move minus the exit fee.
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
            js_number_to_string(position.qty),
            js_number_to_string(round_price(exit_price)),
            signed_usd(settled.net_pnl_usd)
        ),
    });
}

/// Close a part at one target, the nearest one that was reached. The position stays open while
/// targets remain.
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
            js_number_to_string(round6(slice_qty)),
            js_number_to_string(round_price(hit_tp)),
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

    // 1. Limit entries: the price must go through, maker fee. The kill switch stops new entries,
    //    and leaves the order in place.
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
                    js_number_to_string(qty),
                    js_number_to_string(round_price(fill_price))
                ),
            });
        }
    }

    // 2. Funding, before the exits, so that a closed trade includes all it owed.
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

/// The price of a stop exit: slippage once, and no spread, from the worse of the stop and the bar's
/// open. Same as `paperExecution.computePaperExitFill`.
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
