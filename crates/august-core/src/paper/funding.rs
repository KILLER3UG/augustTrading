//! Funding, charged at 00:00, 08:00 and 16:00 UTC.

use serde::Deserialize;

use crate::js::js_number_to_string;

use super::account::{utc_funding_slots_between, PaperAccount};
use super::numbers::{finite_positive_opt, round6, round_price, signed_usd};
use super::tick::PaperEvent;

/// One funding observation bucketed to its UTC 8h settlement slot.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperFundingFrame {
    pub slot_ms: f64,
    pub rate: f64,
    /// Mark observed in that slot; the notional is qty × mark.
    pub mark_price: Option<f64>,
}

/// Charge every open position for the funding times it has passed. The tick and a manual close both
/// use this.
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
    // Take the payments out in the order of the positions, as the TypeScript does, so that rounding
    // matches.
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
                    js_number_to_string(round_price(notional_mark)),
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
