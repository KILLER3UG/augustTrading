//! The numbers of a trade: reward against risk, costs, size, liquidation and funding. Twin of
//! `src/services/market/tradeMathCore.ts`: change both.

use super::candle::{current_atr, to_precision, Kline};
use super::costs::{break_even_win_rate, round_trip_cost_r, RoundTripCost};
use crate::math::{js_round, planned_risk_reward_signed, PlannedRiskDirection, SignedPlannedRiskReward};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Long,
    Short,
}

impl Direction {
    fn is_long(self) -> bool {
        self == Direction::Long
    }
}

#[derive(Debug, Clone)]
pub struct TradeMathInput {
    pub direction: Direction,
    pub entry: f64,
    pub stop_loss: f64,
    pub take_profits: Vec<Option<f64>>,
    pub equity_usd: Option<f64>,
    /// Risk as a percent of equity (default 1).
    pub risk_percent: Option<f64>,
    /// A fixed risk in dollars. Wins over `risk_percent` of equity.
    pub risk_amount_usd: Option<f64>,
    /// Leverage for the liquidation estimate (default 10).
    pub leverage: Option<f64>,
    /// How much to close at each target, nearest first. Any positive numbers; the default is equal parts.
    pub tp_weights: Option<Vec<f64>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GrossRead {
    pub ratio: f64,
    pub risk: f64,
    pub reward: f64,
    pub inverted: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CostsRead {
    pub cost_r: Option<f64>,
    pub net_reward_r: Option<f64>,
    pub break_even_win_rate_pct: Option<f64>,
    /// Always false: slippage is not in the cost.
    pub slippage_modeled: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SizingRead {
    pub available: bool,
    pub reason: Option<String>,
    pub risk_usd: Option<f64>,
    pub qty: Option<f64>,
    pub notional_usd: Option<f64>,
    pub leverage_needed: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LiquidationRead {
    pub price: f64,
    pub model: String,
    pub distance_atr: Option<f64>,
    /// Always true: an estimate, not the exchange's own price.
    pub estimate: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BlendedMultiTp {
    pub targets_count: usize,
    pub weights: Vec<f64>,
    pub gross_ratio: f64,
    pub net_reward_r: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TradeMathRead {
    pub gross: GrossRead,
    pub costs: CostsRead,
    pub sizing: SizingRead,
    pub liquidation: Option<LiquidationRead>,
    pub blended_multi_tp: Option<BlendedMultiTp>,
    pub atr: Option<f64>,
}

/// Share of the position value that must stay as margin (0.5%). An exchange sets its own for each
/// coin and size, so the real liquidation can be closer.
const MAINTENANCE_MARGIN_RATE: f64 = 0.005;

/// The leverage a position can really have: whole numbers from 1 to 125.
fn isolated_leverage(leverage: f64) -> f64 {
    leverage.floor().clamp(1.0, 125.0)
}

/// How far the price can move against an isolated position before it is liquidated, as a fraction of
/// the entry price. Twin of `isolatedLiquidationMove` in `src/utils/liquidation.ts`: change both.
fn isolated_liquidation_move(leverage: f64) -> f64 {
    1.0 / isolated_leverage(leverage) - MAINTENANCE_MARGIN_RATE
}

/// `None` when a price is missing or not positive. A bad target stops the whole calculation, because
/// leaving it out would give wrong numbers.
pub fn compute_trade_math(input: &TradeMathInput, candles: &[Kline]) -> Option<TradeMathRead> {
    let (entry, stop_loss) = (input.entry, input.stop_loss);
    let usable = |price: f64| price.is_finite() && price > 0.0;
    if !usable(entry) || !usable(stop_loss) || !input.take_profits.iter().flatten().all(|tp| usable(*tp)) {
        return None;
    }

    let direction = match input.direction {
        Direction::Long => PlannedRiskDirection::Long,
        Direction::Short => PlannedRiskDirection::Short,
    };
    let signed = planned_risk_reward_signed(entry, stop_loss, &input.take_profits, direction);
    let stop_distance_pct = ((entry - stop_loss).abs() / entry) * 100.0;
    let cost = round_trip_cost_r(stop_distance_pct);
    let atr = current_atr(candles, 14);

    Some(TradeMathRead {
        costs: costs_read(&signed, &cost),
        sizing: sizing_read(input, stop_distance_pct),
        liquidation: liquidation_read(input, atr),
        blended_multi_tp: blended_read(input, &signed, &cost),
        gross: GrossRead {
            ratio: signed.ratio,
            risk: signed.risk,
            reward: signed.reward,
            inverted: signed.inverted,
        },
        atr,
    })
}

/// The profit at the nearest target after costs. A plan with its levels on the wrong side gets none.
fn costs_read(signed: &SignedPlannedRiskReward, cost: &RoundTripCost) -> CostsRead {
    let gross_reward_r =
        if signed.risk > 0.0 && !signed.inverted { signed.reward / signed.risk } else { 0.0 };
    CostsRead {
        cost_r: cost.cost_r,
        net_reward_r: if signed.inverted { None } else { net_of_cost(gross_reward_r, cost) },
        break_even_win_rate_pct: break_even_win_rate(signed.ratio, cost.cost_r),
        slippage_modeled: false,
    }
}

fn net_of_cost(reward_r: f64, cost: &RoundTripCost) -> Option<f64> {
    cost.cost_r.map(|c| js_round((reward_r - c) * 10_000.0) / 10_000.0)
}

/// The size: a fixed amount to risk, or a percent of equity, over the stop distance.
fn sizing_read(input: &TradeMathInput, stop_distance_pct: f64) -> SizingRead {
    let unavailable = |reason: &str| SizingRead {
        available: false,
        reason: Some(reason.to_string()),
        risk_usd: None,
        qty: None,
        notional_usd: None,
        leverage_needed: None,
    };
    let positive = |value: Option<f64>| value.filter(|v| v.is_finite() && *v > 0.0);
    let equity = positive(input.equity_usd);
    let risk_usd = match (positive(input.risk_amount_usd), equity) {
        (Some(fixed), _) => fixed,
        (None, Some(equity)) => equity * (input.risk_percent.unwrap_or(1.0) / 100.0),
        (None, None) => {
            return unavailable("equity not provided — sizing needs an equity number, never a default")
        }
    };
    if stop_distance_pct.is_nan() || stop_distance_pct <= 0.0 {
        return unavailable("stop distance not measurable");
    }

    let cents = |v: f64| js_round(v * 100.0) / 100.0;
    let qty = risk_usd / (input.entry - input.stop_loss).abs();
    let notional_usd = qty * input.entry;
    SizingRead {
        available: true,
        reason: None,
        risk_usd: Some(cents(risk_usd)),
        qty: Some(to_precision(qty, 6)),
        notional_usd: Some(cents(notional_usd)),
        leverage_needed: equity.map(|equity| cents(notional_usd / equity)),
    }
}

fn liquidation_read(input: &TradeMathInput, atr: Option<f64>) -> Option<LiquidationRead> {
    let entry = input.entry;
    let leverage = input.leverage.unwrap_or(10.0);
    if leverage.is_nan() || leverage <= 0.0 {
        return None;
    }
    let move_to_liquidation = isolated_liquidation_move(leverage);
    let price = if input.direction.is_long() {
        entry * (1.0 - move_to_liquidation)
    } else {
        entry * (1.0 + move_to_liquidation)
    };
    Some(LiquidationRead {
        price: to_precision(price, 8),
        model: format!(
            "isolated-margin estimate (1/{} less {}% maintenance margin)",
            format_js_number(isolated_leverage(leverage)),
            format_js_number(MAINTENANCE_MARGIN_RATE * 100.0)
        ),
        distance_atr: atr.filter(|a| *a > 0.0).map(|a| to_precision((entry - price).abs() / a, 4)),
        estimate: true,
    })
}

/// The reward over all targets together, when there are at least two. The other figures use only the
/// nearest target.
fn blended_read(
    input: &TradeMathInput,
    signed: &SignedPlannedRiskReward,
    cost: &RoundTripCost,
) -> Option<BlendedMultiTp> {
    let mut targets: Vec<f64> = input.take_profits.iter().flatten().copied().collect();
    if signed.inverted || signed.risk <= 0.0 || targets.len() < 2 {
        return None;
    }
    let is_long = input.direction.is_long();
    targets.sort_by(|a, b| if is_long { a.total_cmp(b) } else { b.total_cmp(a) });

    let raw_weights = match &input.tp_weights {
        Some(w) if w.len() == targets.len() && w.iter().all(|x| x.is_finite() && *x > 0.0) => w.clone(),
        _ => vec![1.0; targets.len()],
    };
    let weight_sum: f64 = raw_weights.iter().sum();
    let blended_reward: f64 = targets
        .iter()
        .zip(&raw_weights)
        .map(|(tp, weight)| {
            let distance = if is_long { tp - input.entry } else { input.entry - tp };
            distance.max(0.0) * (weight / weight_sum)
        })
        .sum();
    let gross_ratio = js_round((blended_reward / signed.risk) * 100.0) / 100.0;
    Some(BlendedMultiTp {
        targets_count: targets.len(),
        weights: raw_weights.iter().map(|w| js_round((w / weight_sum) * 10_000.0) / 10_000.0).collect(),
        gross_ratio,
        net_reward_r: net_of_cost(gross_ratio, cost),
    })
}

/// A number as JavaScript prints it: a whole number has no `.0`.
fn format_js_number(value: f64) -> String {
    if value.is_finite() && value.fract() == 0.0 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

#[derive(Debug, Clone)]
pub struct FundingDragInput {
    /// A missing direction counts as short, as in the TypeScript.
    pub direction: Option<Direction>,
    pub entry: f64,
    pub stop_loss: f64,
    /// The current rate per payment, as a fraction (0.0001 is 0.01%).
    pub funding_rate: f64,
    /// How many funding payments fall inside the expected hold.
    pub settlements: f64,
}

/// Funding cost in R. With a positive rate, a long pays and a short receives.
pub fn compute_funding_drag(input: &FundingDragInput) -> f64 {
    let stop_distance = (input.entry - input.stop_loss).abs();
    if stop_distance.is_nan() || stop_distance <= 0.0 || input.entry <= 0.0 {
        return 0.0;
    }
    if !input.funding_rate.is_finite() || !input.settlements.is_finite() || input.settlements <= 0.0 {
        return 0.0;
    }
    let notional_per_risk = input.entry / stop_distance;
    let direction_sign = if input.direction == Some(Direction::Long) { 1.0 } else { -1.0 };
    let raw = js_round(direction_sign * input.funding_rate * input.settlements * notional_per_risk * 10_000.0)
        / 10_000.0;
    // Never -0, which the TypeScript does not give either.
    if raw == 0.0 {
        0.0
    } else {
        raw
    }
}
