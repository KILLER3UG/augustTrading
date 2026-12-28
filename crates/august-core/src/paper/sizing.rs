//! How large a trade may be.

use serde::Serialize;

use crate::js::js_number_to_string;

use super::account::PaperSide;
use super::config::PaperRiskLimits;
use super::numbers::{finite_positive, round2};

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
                js_number_to_string(round2(risk_usd)),
                js_number_to_string(limits.max_risk_per_trade_pct),
                js_number_to_string(round2(max_risk_usd))
            ),
        );
    }
    if margin_usd > input.free_margin_usd + 1e-9 {
        return sizing_refuse(
            "margin_insufficient",
            format!(
                "isolated margin ${} exceeds free margin ${}",
                js_number_to_string(round2(margin_usd)),
                js_number_to_string(round2(input.free_margin_usd))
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
