//! Port of the TypeScript market core (`src/services/market/`):
//! `tradeMathCore`, `derivativesCore` and `volumeProfileCore`.
//!
//! Every threshold is a declared starting parameter, exactly as in the TS
//! modules; the arithmetic is kept operation-for-operation identical so the
//! parity fixtures (`tests/fixtures/market_replay.json`) agree to the digit.
//! The one shared vocabulary type is [`Kline`] (the TS `types/message.Kline`).

use serde::{Deserialize, Serialize};

/// The owner's approved fee tier: 5 bps per side, taker (`netRiskReward.FEE_TAKER_BPS`).
pub const FEE_TAKER_BPS: f64 = 5.0;

/// One closed candle (`types/message.Kline`). `taker_buy_volume` is the
/// Binance kline field 9; older rows omit it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Kline {
    pub time: f64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taker_buy_volume: Option<f64>,
}

impl Kline {
    pub fn new(time: f64, open: f64, high: f64, low: f64, close: f64, volume: f64) -> Self {
        Self { time, open, high, low, close, volume, taker_buy_volume: None }
    }
}

// ─── JS number semantics ────────────────────────────────────────────────────

/// `Math.round`: half toward +∞ (Rust's `round` is half away from zero).
pub(crate) fn js_round(value: f64) -> f64 {
    if !value.is_finite() || value.abs() >= 4_503_599_627_370_496.0 {
        return value;
    }
    // Compare the fractional part instead of flooring `x + 0.5`: the addition
    // itself rounds, and `0.49999999999999994 + 0.5` would become exactly 1.
    let floor = value.floor();
    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// `Number(value.toPrecision(p))`: p significant digits, then parsed back.
pub(crate) fn to_precision(value: f64, precision: usize) -> f64 {
    if !value.is_finite() || value == 0.0 || precision == 0 {
        return value;
    }
    format!("{:.*e}", precision - 1, value)
        .parse::<f64>()
        .unwrap_or(value)
}

/// `parseFloat(value.toFixed(decimals))`.
pub(crate) fn js_to_fixed(value: f64, decimals: usize) -> f64 {
    format!("{:.*}", decimals, value).parse::<f64>().unwrap_or(value)
}

// ─── chartIndicators (the part the market core composes) ────────────────────

/// Wilder ATR series, bar-aligned (`chartIndicators.atrSeries`).
pub(crate) fn atr_series(highs: &[f64], lows: &[f64], closes: &[f64], period: usize) -> Vec<Option<f64>> {
    let mut out = vec![None; closes.len()];
    if period == 0 || closes.len() <= period {
        return out;
    }
    let true_range = |i: usize| -> f64 {
        if i == 0 {
            highs[0] - lows[0]
        } else {
            (highs[i] - lows[i])
                .max((highs[i] - closes[i - 1]).abs())
                .max((lows[i] - closes[i - 1]).abs())
        }
    };
    let mut prev = 0.0;
    for i in 1..=period {
        prev += true_range(i);
    }
    prev /= period as f64;
    out[period] = Some(prev);
    for (i, slot) in out.iter_mut().enumerate().skip(period + 1) {
        prev = (prev * (period as f64 - 1.0) + true_range(i)) / period as f64;
        *slot = Some(prev);
    }
    out
}

/// The last non-null value of an ATR series (`denseSeries(...)` then tail).
pub(crate) fn current_atr(candles: &[Kline], period: usize) -> Option<f64> {
    let highs: Vec<f64> = candles.iter().map(|c| c.high).collect();
    let lows: Vec<f64> = candles.iter().map(|c| c.low).collect();
    let closes: Vec<f64> = candles.iter().map(|c| c.close).collect();
    atr_series(&highs, &lows, &closes, period).into_iter().flatten().last()
}

// ─── riskReward / levelOrder / netRiskReward (the composed arithmetic) ──────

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

/// `riskReward.SignedPlannedRiskReward`.
#[derive(Debug, Clone, PartialEq)]
pub struct SignedPlannedRiskReward {
    pub ratio: f64,
    pub risk: f64,
    pub reward: f64,
    pub inverted: bool,
    pub ordering_valid: bool,
    pub fixes: Vec<String>,
}

/// `levelOrder.LevelOrderingResult`.
#[derive(Debug, Clone, PartialEq)]
pub struct LevelOrderingResult {
    pub ok: bool,
    pub corrected_stop_loss: Option<f64>,
    pub corrected_take_profits: Vec<Option<f64>>,
    pub fixes: Vec<String>,
}

fn finite(value: f64) -> bool {
    value.is_finite()
}

fn fmt_level(value: Option<f64>) -> String {
    match value {
        None => "missing".to_string(),
        Some(v) => format!("{v}"),
    }
}

/// Direction-aware TP/SL ordering gate (`utils/levelOrder.sanitizeLevelOrdering`).
pub fn sanitize_level_ordering(
    direction: Direction,
    entry: Option<f64>,
    stop_loss: Option<f64>,
    take_profit_levels: &[Option<f64>],
) -> LevelOrderingResult {
    let passthrough_stop = stop_loss.filter(|v| finite(*v));
    let passthrough_tps: Vec<Option<f64>> = take_profit_levels
        .iter()
        .map(|tp| tp.filter(|v| finite(*v)))
        .collect();
    let entry = match entry.filter(|v| finite(*v)) {
        Some(e) if e > 0.0 => e,
        _ => {
            return LevelOrderingResult {
                ok: true,
                corrected_stop_loss: passthrough_stop,
                corrected_take_profits: passthrough_tps,
                fixes: Vec::new(),
            }
        }
    };

    let mut fixes: Vec<String> = Vec::new();
    let is_long = direction.is_long();

    // Stop loss: must sit on the risk side of the entry.
    let mut corrected_stop_loss = passthrough_stop;
    if let Some(stop) = corrected_stop_loss {
        let on_risk_side = if is_long { stop < entry } else { stop > entry };
        if !on_risk_side {
            if stop == entry {
                fixes.push(format!(
                    "{} stop loss sits exactly on the {} entry — zero risk distance; cannot be mirrored, plan left as-is and flagged.",
                    direction_word(direction), fmt_level(Some(entry))
                ));
            } else {
                let mirrored = js_to_fixed(2.0 * entry - stop, 10);
                fixes.push(format!(
                    "{} stop loss {} is on the wrong side of the {} entry (a {} stop must sit {}) — mirrored to {}.",
                    direction_word(direction), fmt_level(Some(stop)), fmt_level(Some(entry)),
                    if is_long { "long" } else { "short" }, if is_long { "below" } else { "above" },
                    fmt_level(Some(mirrored))
                ));
                corrected_stop_loss = Some(mirrored);
            }
        }
    }

    // Take profits: must sit strictly on the reward side of the entry.
    let mut corrected_take_profits: Vec<Option<f64>> = passthrough_tps
        .iter()
        .map(|tp| {
            let tp = (*tp)?;
            let on_reward_side = if is_long { tp > entry } else { tp < entry };
            if on_reward_side {
                return Some(tp);
            }
            if tp == entry {
                fixes.push(format!(
                    "{} take-profit sits exactly on the {} entry — zero reward distance; cannot be mirrored, plan left as-is and flagged.",
                    direction_word(direction), fmt_level(Some(entry))
                ));
                return Some(tp);
            }
            let mirrored = js_to_fixed(2.0 * entry - tp, 10);
            fixes.push(format!(
                "{} take-profit {} is on the wrong side of the {} entry (a {} target must sit {}) — mirrored to {}.",
                direction_word(direction), fmt_level(Some(tp)), fmt_level(Some(entry)),
                if is_long { "long" } else { "short" }, if is_long { "above" } else { "below" },
                fmt_level(Some(mirrored))
            ));
            Some(mirrored)
        })
        .collect();

    // TP ladder: TP1..TPn must move progressively into profit.
    let present: Vec<(usize, f64)> = corrected_take_profits
        .iter()
        .enumerate()
        .filter_map(|(index, tp)| tp.map(|v| (index, v)))
        .collect();
    let ladder_broken = present.iter().enumerate().any(|(i, (_, tp))| {
        i > 0 && (if is_long { *tp < present[i - 1].1 } else { *tp > present[i - 1].1 })
    });
    if ladder_broken {
        let mut sorted_values: Vec<f64> = present.iter().map(|(_, tp)| *tp).collect();
        sorted_values.sort_by(|a, b| if is_long { a.total_cmp(b) } else { b.total_cmp(a) });
        for (k, (index, _)) in present.iter().enumerate() {
            corrected_take_profits[*index] = Some(sorted_values[k]);
        }
        let ladder = present.iter().map(|(_, tp)| fmt_level(Some(*tp))).collect::<Vec<_>>().join(" → ");
        fixes.push(format!(
            "{} take-profit ladder was not monotonic ({}) — re-sorted so TP1..TP3 {} away from entry.",
            direction_word(direction), ladder, if is_long { "ascend" } else { "descend" }
        ));
    }

    LevelOrderingResult {
        ok: fixes.is_empty(),
        corrected_stop_loss,
        corrected_take_profits,
        fixes,
    }
}

fn direction_word(direction: Direction) -> &'static str {
    match direction {
        Direction::Long => "Long",
        Direction::Short => "Short",
    }
}

/// The take-profit nearest the entry, or `None` (`riskReward.nearestTargetPrice`).
pub fn nearest_target_price(entry: f64, take_profits: &[Option<f64>]) -> Option<f64> {
    let mut best: Option<f64> = None;
    let mut best_distance = f64::INFINITY;
    for raw in take_profits {
        let tp = match raw {
            Some(v) if finite(*v) && *v > 0.0 => *v,
            _ => continue,
        };
        let distance = (tp - entry).abs();
        if distance <= 0.0 || distance >= best_distance {
            continue;
        }
        best_distance = distance;
        best = Some(tp);
    }
    best
}

/// The signed, direction-aware planned R:R (`riskReward.plannedRiskRewardSigned`).
pub fn planned_risk_reward_signed(
    direction: Direction,
    entry: f64,
    stop_loss: f64,
    take_profits: &[Option<f64>],
) -> SignedPlannedRiskReward {
    if !finite(entry) || !finite(stop_loss) {
        return SignedPlannedRiskReward {
            ratio: 0.0,
            risk: 0.0,
            reward: 0.0,
            inverted: false,
            ordering_valid: true,
            fixes: Vec::new(),
        };
    }
    let usable_values: Vec<Option<f64>> = take_profits
        .iter()
        .map(|tp| tp.filter(|v| finite(*v) && *v > 0.0))
        .collect();
    let target = nearest_target_price(entry, &usable_values);
    let is_long = direction.is_long();

    let risk = if is_long { entry - stop_loss } else { stop_loss - entry };
    let reward = match target {
        Some(t) => if is_long { t - entry } else { entry - t },
        None => 0.0,
    };
    let risk_magnitude = risk.abs();
    let reward_magnitude = reward.abs();

    let chosen: Vec<Option<f64>> = match target {
        Some(t) => vec![Some(t)],
        None => usable_values,
    };
    let order = sanitize_level_ordering(direction, Some(entry), Some(stop_loss), &chosen);
    let inverted = !order.ok;

    let ratio = if !inverted && risk_magnitude > 0.0 && reward_magnitude > 0.0 {
        js_round((reward_magnitude / risk_magnitude) * 100.0) / 100.0
    } else {
        0.0
    };

    SignedPlannedRiskReward {
        ratio,
        risk: risk_magnitude,
        reward: reward_magnitude,
        inverted,
        ordering_valid: order.ok,
        fixes: order.fixes,
    }
}

/// `netRiskReward.RoundTripCost`.
#[derive(Debug, Clone, PartialEq)]
pub struct RoundTripCost {
    pub cost_r: Option<f64>,
    pub known: bool,
}

/// The round-trip taker cost in R (`netRiskReward.roundTripCostR`).
pub fn round_trip_cost_r(stop_distance_pct: f64) -> RoundTripCost {
    if !finite(stop_distance_pct) || stop_distance_pct <= 0.0 {
        return RoundTripCost { cost_r: None, known: false };
    }
    let stop_distance_fraction = stop_distance_pct / 100.0;
    let cost_fraction = (FEE_TAKER_BPS * 2.0) / 10_000.0;
    RoundTripCost {
        cost_r: Some(js_round((cost_fraction / stop_distance_fraction) * 10_000.0) / 10_000.0),
        known: true,
    }
}

/// The win rate at which a plan breaks even after the round trip, in percent
/// (`netRiskReward.breakEvenWinRate`).
pub fn break_even_win_rate(reward_ratio: f64, cost_r: Option<f64>) -> Option<f64> {
    if !finite(reward_ratio) || reward_ratio <= -1.0 {
        return None;
    }
    let cost = match cost_r {
        Some(c) if finite(c) => c,
        _ => 0.0,
    };
    let win = (1.0 + cost) / (1.0 + reward_ratio);
    if !finite(win) {
        return None;
    }
    Some(js_round(win * 100.0 * 10_000.0) / 10_000.0)
}

// ─── tradeMathCore ─────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct TradeMathInput {
    pub direction: Direction,
    pub entry: f64,
    pub stop_loss: f64,
    /// `Array<number | null | undefined>` in the TS module.
    pub take_profits: Vec<Option<f64>>,
    pub equity_usd: Option<f64>,
    /// Risk as a percent of equity (TS default 1).
    pub risk_percent: Option<f64>,
    /// Fixed dollar risk budget — overrides `risk_percent` of equity (O-170).
    pub risk_amount_usd: Option<f64>,
    /// Leverage for the liquidation estimate (TS default 10).
    pub leverage: Option<f64>,
    /// Optional per-TP scaling weights (normalised to sum to 1).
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
    /// Always false: slippage is not modelled, and the field says so.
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
    /// Always true: an isolated-margin approximation, not a venue quote.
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

/// The trade's arithmetic as a tool (`tradeMathCore.computeTradeMath`).
pub fn compute_trade_math(input: &TradeMathInput, candles: &[Kline]) -> Option<TradeMathRead> {
    let (entry, stop_loss) = (input.entry, input.stop_loss);
    if !finite(entry) || !finite(stop_loss) || entry <= 0.0 || stop_loss <= 0.0 {
        return None;
    }
    for tp in input.take_profits.iter().flatten() {
        if !finite(*tp) || *tp <= 0.0 {
            return None;
        }
    }

    let signed = planned_risk_reward_signed(
        input.direction,
        entry,
        stop_loss,
        &input.take_profits,
    );
    let stop_distance_pct = ((entry - stop_loss).abs() / entry) * 100.0;
    let cost = round_trip_cost_r(stop_distance_pct);
    let gross_reward_r = if signed.risk > 0.0 && !signed.inverted {
        signed.reward / signed.risk
    } else {
        0.0
    };
    let net_reward_r = if !signed.inverted && cost.known {
        cost.cost_r
            .map(|c| js_round((gross_reward_r - c) * 10_000.0) / 10_000.0)
    } else {
        None
    };
    let break_even = break_even_win_rate(signed.ratio, cost.cost_r);

    let atr = current_atr(candles, 14);

    // Sizing: fixed dollar risk budget (when set) or risk% of equity over the stop distance.
    let risk_pct = input.risk_percent.unwrap_or(1.0);
    let equity = match input.equity_usd {
        Some(eq) if finite(eq) && eq > 0.0 => eq,
        _ => 0.0,
    };
    let fixed_risk = match input.risk_amount_usd {
        Some(r) if finite(r) && r > 0.0 => r,
        _ => 0.0,
    };
    // NaN-aware guard (`!(x > 0.0)`) kept as the TS source writes it: it must
    // reject NaN, which `x <= 0.0` would let through.
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    let sizing = if equity <= 0.0 && fixed_risk <= 0.0 {
        SizingRead {
            available: false,
            reason: Some(
                "equity not provided — sizing needs an equity number, never a default".to_string(),
            ),
            risk_usd: None,
            qty: None,
            notional_usd: None,
            leverage_needed: None,
        }
    } else if !(stop_distance_pct > 0.0) {
        SizingRead {
            available: false,
            reason: Some("stop distance not measurable".to_string()),
            risk_usd: None,
            qty: None,
            notional_usd: None,
            leverage_needed: None,
        }
    } else {
        let risk_usd = if fixed_risk > 0.0 {
            fixed_risk
        } else {
            equity * (risk_pct / 100.0)
        };
        let qty = risk_usd / (entry - stop_loss).abs();
        let notional_usd = qty * entry;
        SizingRead {
            available: true,
            reason: None,
            risk_usd: Some(js_round(risk_usd * 100.0) / 100.0),
            qty: Some(to_precision(qty, 6)),
            notional_usd: Some(js_round(notional_usd * 100.0) / 100.0),
            leverage_needed: if equity > 0.0 {
                Some(js_round((notional_usd / equity) * 100.0) / 100.0)
            } else {
                None
            },
        }
    };

    // Liquidation: the isolated approximation, named. MMR ignored.
    let leverage = input.leverage.unwrap_or(10.0);
    let liquidation = if leverage > 0.0 {
        let is_long = input.direction.is_long();
        let liq = if is_long {
            entry * (1.0 - 1.0 / leverage)
        } else {
            entry * (1.0 + 1.0 / leverage)
        };
        Some(LiquidationRead {
            price: to_precision(liq, 8),
            model: format!(
                "isolated-margin approximation (1/{}, maintenance margin ignored)",
                format_js_number(leverage)
            ),
            distance_atr: match atr {
                Some(a) if a > 0.0 => Some(to_precision((entry - liq).abs() / a, 4)),
                _ => None,
            },
            estimate: true,
        })
    } else {
        None
    };

    // Optional blended multi-TP R:R alongside the canonical nearest-TP ratio.
    let valid_tps: Vec<f64> = input
        .take_profits
        .iter()
        .flatten()
        .copied()
        .filter(|tp| finite(*tp) && *tp > 0.0)
        .collect();
    let blended_multi_tp = if !signed.inverted && signed.risk > 0.0 && valid_tps.len() > 1 {
        let is_long = input.direction.is_long();
        let mut ordered_tps = valid_tps.clone();
        ordered_tps.sort_by(|a, b| if is_long { a.total_cmp(b) } else { b.total_cmp(a) });
        let raw_weights = match &input.tp_weights {
            Some(w)
                if w.len() == ordered_tps.len() && w.iter().all(|x| finite(*x) && *x > 0.0) =>
            {
                w.clone()
            }
            _ => vec![1.0; ordered_tps.len()],
        };
        let weight_sum: f64 = raw_weights.iter().sum();
        let weights: Vec<f64> = raw_weights
            .iter()
            .map(|w| js_round((w / weight_sum) * 10_000.0) / 10_000.0)
            .collect();
        let blended_reward: f64 = ordered_tps
            .iter()
            .enumerate()
            .map(|(idx, tp)| {
                let dist = if is_long { tp - entry } else { entry - tp };
                dist.max(0.0) * (raw_weights[idx] / weight_sum)
            })
            .sum();
        let gross_ratio = js_round((blended_reward / signed.risk) * 100.0) / 100.0;
        let blended_net_r = cost
            .cost_r
            .map(|c| js_round((gross_ratio - c) * 10_000.0) / 10_000.0);
        Some(BlendedMultiTp {
            targets_count: ordered_tps.len(),
            weights,
            gross_ratio,
            net_reward_r: blended_net_r,
        })
    } else {
        None
    };

    Some(TradeMathRead {
        gross: GrossRead {
            ratio: signed.ratio,
            risk: signed.risk,
            reward: signed.reward,
            inverted: signed.inverted,
        },
        costs: CostsRead {
            cost_r: cost.cost_r,
            net_reward_r,
            break_even_win_rate_pct: break_even,
            slippage_modeled: false,
        },
        sizing,
        liquidation,
        blended_multi_tp,
        atr,
    })
}

/// JS `String(number)` for the values that reach the model string (integers
/// print without a trailing `.0`).
fn format_js_number(value: f64) -> String {
    if value.is_finite() && value.fract() == 0.0 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

#[derive(Debug, Clone)]
pub struct FundingDragInput {
    /// The TS type requires a direction, but callers bypass it; an absent
    /// direction reads as the short sign (`direction === 'Long'` is false).
    pub direction: Option<Direction>,
    pub entry: f64,
    pub stop_loss: f64,
    /// The CURRENT per-settlement funding rate (decimal).
    pub funding_rate: f64,
    /// How many funding settlements fall inside the expected hold.
    pub settlements: f64,
}

/// Funding carry in R (`tradeMathCore.computeFundingDrag`). A LONG pays a
/// positive rate; a SHORT receives it. Pure and pinned.
pub fn compute_funding_drag(input: &FundingDragInput) -> f64 {
    let stop_distance = (input.entry - input.stop_loss).abs();
    // NaN-aware guard (`!(x > 0.0)`) kept as the TS source writes it: it must
    // reject NaN, which `x <= 0.0` would let through.
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    if !(stop_distance > 0.0) || input.entry <= 0.0 {
        return 0.0;
    }
    if !finite(input.funding_rate) || !finite(input.settlements) || input.settlements <= 0.0 {
        return 0.0;
    }
    let notional_per_risk = input.entry / stop_distance;
    let direction_sign = if input.direction == Some(Direction::Long) { 1.0 } else { -1.0 };
    let raw = js_round(direction_sign * input.funding_rate * input.settlements * notional_per_risk * 10_000.0)
        / 10_000.0;
    if raw == 0.0 {
        0.0
    } else {
        raw
    }
}

// ─── derivativesCore ──────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PriceRow {
    pub t: f64,
    pub close: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OiRow {
    pub t: f64,
    pub oi: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FundingRow {
    pub t: f64,
    pub rate: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OiPriceQuadrant {
    NewLongs,
    NewShorts,
    ShortCovering,
    LongLiquidation,
    Flat,
}

impl OiPriceQuadrant {
    pub fn as_str(self) -> &'static str {
        match self {
            OiPriceQuadrant::NewLongs => "new_longs",
            OiPriceQuadrant::NewShorts => "new_shorts",
            OiPriceQuadrant::ShortCovering => "short_covering",
            OiPriceQuadrant::LongLiquidation => "long_liquidation",
            OiPriceQuadrant::Flat => "flat",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DivergenceKind {
    PriceUpOiDown,
    PriceDownOiUp,
}

impl DivergenceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            DivergenceKind::PriceUpOiDown => "price_up_oi_down",
            DivergenceKind::PriceDownOiUp => "price_down_oi_up",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OiDivergence {
    pub kind: Option<DivergenceKind>,
    pub consecutive_bars: usize,
    pub persistence_required: usize,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OiChange {
    pub h1: Option<f64>,
    pub h4: Option<f64>,
    pub h24: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OiPriceThresholds {
    pub deadband_pct: f64,
    pub persistence_bars: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OiPriceState {
    pub quadrant: OiPriceQuadrant,
    pub price_change_pct: f64,
    pub oi_change_pct: f64,
    pub oi_change: OiChange,
    pub divergence: OiDivergence,
    pub aligned_bars: usize,
    pub thresholds: OiPriceThresholds,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct OiPriceOptions {
    pub deadband_pct: Option<f64>,
    pub persistence_bars: Option<usize>,
}

fn pct(a: f64, b: f64) -> f64 {
    if b != 0.0 {
        ((a - b) / b) * 100.0
    } else {
        0.0
    }
}

fn bar_dir(a: f64, b: f64) -> i32 {
    if b - a > 0.0 {
        1
    } else if b - a < 0.0 {
        -1
    } else {
        0
    }
}

/// The price/OI quadrant read (`derivativesCore.oiPriceState`).
pub fn oi_price_state(prices: &[PriceRow], oi: &[OiRow], options: OiPriceOptions) -> Option<OiPriceState> {
    let deadband_pct = options.deadband_pct.unwrap_or(0.1);
    let persistence_bars = options.persistence_bars.unwrap_or(3);
    if prices.len() < 3 || oi.len() < 3 {
        return None;
    }

    let n = prices.len().min(oi.len());
    let p = &prices[prices.len() - n..];
    let o = &oi[oi.len() - n..];

    let price_change_pct = pct(p[p.len() - 1].close, p[0].close);
    let oi_change_pct = pct(o[o.len() - 1].oi, o[0].oi);
    let price_up = price_change_pct > deadband_pct;
    let price_down = price_change_pct < -deadband_pct;
    let oi_up = oi_change_pct > deadband_pct;
    let oi_down = oi_change_pct < -deadband_pct;
    let quadrant = if !price_up && !price_down {
        OiPriceQuadrant::Flat
    } else if price_up && oi_up {
        OiPriceQuadrant::NewLongs
    } else if price_down && oi_up {
        OiPriceQuadrant::NewShorts
    } else if price_up && oi_down {
        OiPriceQuadrant::ShortCovering
    } else {
        OiPriceQuadrant::LongLiquidation
    };

    let oi_at = |back: usize| -> Option<f64> {
        if o.len() > back {
            Some(o[o.len() - 1 - back].oi)
        } else {
            None
        }
    };
    let last = o[o.len() - 1].oi;
    let round2 = |v: f64| js_round(v * 100.0) / 100.0;
    let oi_change = OiChange {
        h1: oi_at(1).map(|v| round2(pct(last, v))),
        h4: oi_at(4).map(|v| round2(pct(last, v))),
        h24: oi_at(24).map(|v| round2(pct(last, v))),
    };

    let mut consecutive = 0usize;
    let mut i = n - 1;
    while i >= 1 {
        let pd = bar_dir(p[i - 1].close, p[i].close);
        let od = bar_dir(o[i - 1].oi, o[i].oi);
        if pd == 0 || od == 0 || pd == od {
            break;
        }
        consecutive += 1;
        i -= 1;
    }
    let kind = if consecutive >= persistence_bars {
        Some(if p[p.len() - 1].close >= p[0].close {
            DivergenceKind::PriceUpOiDown
        } else {
            DivergenceKind::PriceDownOiUp
        })
    } else {
        None
    };

    Some(OiPriceState {
        quadrant,
        price_change_pct: round2(price_change_pct),
        oi_change_pct: round2(oi_change_pct),
        oi_change,
        divergence: OiDivergence { kind, consecutive_bars: consecutive, persistence_required: persistence_bars },
        aligned_bars: n,
        thresholds: OiPriceThresholds { deadband_pct, persistence_bars },
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FundingDivergence {
    PriceUpFundingFalling,
    PriceDownFundingRising,
}

impl FundingDivergence {
    pub fn as_str(self) -> &'static str {
        match self {
            FundingDivergence::PriceUpFundingFalling => "price_up_funding_falling",
            FundingDivergence::PriceDownFundingRising => "price_down_funding_rising",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FundingThresholds {
    pub extreme_abs_rate: f64,
    pub drift_points: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FundingState {
    pub current: Option<f64>,
    pub percentile: Option<f64>,
    pub extreme: bool,
    pub drift: Option<f64>,
    pub divergence: Option<FundingDivergence>,
    pub minutes_to_settlement: Option<f64>,
    pub history_points: usize,
    pub note: String,
    pub thresholds: FundingThresholds,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct FundingOptions {
    pub extreme_abs_rate: Option<f64>,
}

/// The funding read (`derivativesCore.fundingState`). Rows are re-sorted
/// oldest-first when they carry usable timestamps.
pub fn funding_state(
    history: &[FundingRow],
    current: Option<f64>,
    prices: &[PriceRow],
    next_funding_time: Option<f64>,
    now: f64,
    options: FundingOptions,
) -> FundingState {
    let extreme_abs_rate = options.extreme_abs_rate.unwrap_or(0.0005);
    let ordered: Vec<FundingRow> = if history.len() > 1 && history.iter().all(|h| h.t.is_finite()) {
        let mut rows = history.to_vec();
        rows.sort_by(|a, b| a.t.total_cmp(&b.t));
        rows
    } else {
        history.to_vec()
    };
    let rates: Vec<f64> = ordered.iter().map(|h| h.rate).filter(|r| r.is_finite()).collect();
    let rate = current.or_else(|| rates.last().copied());
    let percentile = match rate {
        Some(r) if rates.len() >= 5 => {
            let below = rates.iter().filter(|x| **x <= r).count();
            Some(js_round((below as f64 / rates.len() as f64) * 100.0))
        }
        _ => None,
    };
    let extreme = match rate {
        Some(r) => r.abs() >= extreme_abs_rate,
        None => false,
    };

    let mut drift: Option<f64> = None;
    let mut divergence: Option<FundingDivergence> = None;
    if rates.len() >= 6 {
        let k = 3;
        let recent = rates[rates.len() - k..].iter().sum::<f64>() / k as f64;
        let older = rates[..k].iter().sum::<f64>() / k as f64;
        drift = Some(js_round((recent - older) * 1e6) / 1e6);
        if prices.len() >= 3 {
            let price_up = prices[prices.len() - 1].close > prices[0].close;
            if price_up && recent < older {
                divergence = Some(FundingDivergence::PriceUpFundingFalling);
            }
            if !price_up && recent > older {
                divergence = Some(FundingDivergence::PriceDownFundingRising);
            }
        }
    }

    let minutes_to_settlement = match next_funding_time {
        Some(t) if t != 0.0 && t > now => Some(js_round((t - now) / 60_000.0)),
        _ => None,
    };

    FundingState {
        current: rate,
        percentile,
        extreme,
        drift,
        divergence,
        minutes_to_settlement,
        history_points: rates.len(),
        note: format!(
            "funding history depth ≈ {} settlements (~7 days at 8h) — a percentile off this many points is coarse",
            rates.len()
        ),
        thresholds: FundingThresholds { extreme_abs_rate, drift_points: 3 },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RatioTrend {
    Up,
    Down,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PositioningRow {
    pub ratio: Option<f64>,
    pub read: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PositioningState {
    pub taker: PositioningRow,
    pub top_traders: PositioningRow,
    pub retail: PositioningRow,
    pub trend: Option<RatioTrend>,
    pub note: String,
}

#[derive(Debug, Clone, Copy)]
pub struct PositioningParts {
    pub taker_ratio: Option<f64>,
    pub top_trader_ratio: Option<f64>,
    pub long_short_ratio: Option<f64>,
}

/// The positioning snapshot (`derivativesCore.positioningState`).
pub fn positioning_state(parts: PositioningParts, prices: &[PriceRow]) -> PositioningState {
    let trend = if prices.len() >= 2 {
        Some(if prices[prices.len() - 1].close >= prices[0].close { RatioTrend::Up } else { RatioTrend::Down })
    } else {
        None
    };
    let with_trend = |ratio: Option<f64>, long_side: bool| -> String {
        let (ratio, trend) = match (ratio, trend) {
            (Some(r), Some(t)) => (r, t),
            _ => return "no trend context".to_string(),
        };
        let leaning = if long_side { ratio > 1.0 } else { ratio < 1.0 };
        match (leaning, trend) {
            (true, RatioTrend::Up) => "long-heavy WITH the uptrend",
            (true, RatioTrend::Down) => "short-heavy WITH the downtrend",
            (false, RatioTrend::Up) => "short-heavy AGAINST the uptrend",
            (false, RatioTrend::Down) => "long-heavy AGAINST the downtrend",
        }
        .to_string()
    };
    PositioningState {
        taker: PositioningRow { ratio: parts.taker_ratio, read: with_trend(parts.taker_ratio, true) },
        top_traders: PositioningRow { ratio: parts.top_trader_ratio, read: with_trend(parts.top_trader_ratio, true) },
        retail: PositioningRow { ratio: parts.long_short_ratio, read: with_trend(parts.long_short_ratio, true) },
        trend,
        note: "each ratio is a single 5m sample (no history) — a snapshot, not a build-up; treat accordingly".to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DominantSide {
    Longs,
    Shorts,
    Balanced,
}

impl DominantSide {
    pub fn as_str(self) -> &'static str {
        match self {
            DominantSide::Longs => "longs",
            DominantSide::Shorts => "shorts",
            DominantSide::Balanced => "balanced",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiquidationUnavailableReason {
    SourceRetired,
    FetchFailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiquidationBand {
    Normal,
    Stressed,
    Cascade,
}

impl LiquidationBand {
    pub fn as_str(self) -> &'static str {
        match self {
            LiquidationBand::Normal => "normal",
            LiquidationBand::Stressed => "stressed",
            LiquidationBand::Cascade => "cascade",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct LiquidationParts {
    pub liquidations_usd: Option<f64>,
    pub oi_usd: Option<f64>,
    pub dominant_side: Option<DominantSide>,
    pub unavailable_reason: Option<LiquidationUnavailableReason>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct LiquidationOptions {
    pub stressed_pct: Option<f64>,
    pub cascade_pct: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LiquidationThresholds {
    pub stressed_pct: f64,
    pub cascade_pct: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LiquidationRisk {
    pub available: bool,
    pub reason: Option<String>,
    pub intensity_pct: Option<f64>,
    pub band: Option<LiquidationBand>,
    pub dominant_side: Option<DominantSide>,
    pub thresholds: LiquidationThresholds,
}

/// Liquidation/OI intensity in the declared bands
/// (`derivativesCore.liquidationRisk`).
pub fn liquidation_risk(parts: LiquidationParts, options: LiquidationOptions) -> LiquidationRisk {
    let stressed_pct = options.stressed_pct.unwrap_or(2.0);
    let cascade_pct = options.cascade_pct.unwrap_or(5.0);
    let unavailable = parts.unavailable_reason.is_some()
        || parts.liquidations_usd.is_none()
        || match parts.oi_usd {
            None => true,
            Some(oi) => oi <= 0.0,
        };
    if unavailable {
        return LiquidationRisk {
            available: false,
            reason: Some(match parts.unavailable_reason {
                Some(LiquidationUnavailableReason::SourceRetired) => "the exchange retired the public liquidation feed — no liquidation figure exists, and \"quiet\" would be a lie".to_string(),
                _ => "liquidation or open-interest value unavailable".to_string(),
            }),
            intensity_pct: None,
            band: None,
            dominant_side: None,
            thresholds: LiquidationThresholds { stressed_pct, cascade_pct },
        };
    }
    let liquidations = parts.liquidations_usd.unwrap();
    let oi = parts.oi_usd.unwrap();
    let intensity_pct = (liquidations / oi) * 100.0;
    LiquidationRisk {
        available: true,
        reason: None,
        intensity_pct: Some(js_round(intensity_pct * 100.0) / 100.0),
        band: Some(if intensity_pct >= cascade_pct {
            LiquidationBand::Cascade
        } else if intensity_pct >= stressed_pct {
            LiquidationBand::Stressed
        } else {
            LiquidationBand::Normal
        }),
        dominant_side: parts.dominant_side,
        thresholds: LiquidationThresholds { stressed_pct, cascade_pct },
    }
}

// ─── volumeProfileCore ────────────────────────────────────────────────────

/// 6 significant digits — display rounding that survives both a six-figure
/// instrument and a sub-cent one.
fn sig6(v: f64) -> f64 {
    to_precision(v, 6)
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProfileBin {
    pub price_low: f64,
    pub price_high: f64,
    pub volume: f64,
    /// Present only when every contributing candle carried `taker_buy_volume`.
    pub buy_volume: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProfileNode {
    pub price: f64,
    pub volume: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DevelopingPoc {
    pub early: f64,
    pub now: f64,
    pub migration: Migration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Migration {
    Up,
    Down,
    Flat,
}

impl Migration {
    pub fn as_str(self) -> &'static str {
        match self {
            Migration::Up => "up",
            Migration::Down => "down",
            Migration::Flat => "flat",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct VolumeProfileRead {
    pub bins: Vec<ProfileBin>,
    pub poc: f64,
    pub value_area_high: f64,
    pub value_area_low: f64,
    /// Contiguous high-volume nodes, strongest first (≤3).
    pub hvn: Vec<ProfileNode>,
    /// Interior low-volume valleys, weakest first (≤3).
    pub lvn: Vec<ProfileNode>,
    /// POC of the first half vs the whole window.
    pub developing_poc: Option<DevelopingPoc>,
    pub total_volume: f64,
    /// True when every candle carried `taker_buy_volume`.
    pub buy_sell_known: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct VolumeProfileOptions {
    pub bins: Option<usize>,
}

fn bin_index_for(min: f64, bin_height: f64, bin_count: usize, price: f64) -> usize {
    let raw = ((price - min) / bin_height).floor();
    let clamped = raw.max(0.0).min(bin_count as f64 - 1.0);
    clamped as usize
}

#[derive(Debug, Clone, Copy)]
struct Run {
    first: usize,
    last: usize,
}

fn bin_mid(min: f64, bin_height: f64, run: Run) -> f64 {
    min + ((run.first + run.last) as f64 / 2.0 + 0.5) * bin_height
}

fn peak_volume(vols: &[f64], run: Run) -> f64 {
    let mut peak: f64 = 0.0;
    for v in &vols[run.first..=run.last] {
        if *v > peak {
            peak = *v;
        }
    }
    peak
}

fn contiguous_runs(vols: &[f64], predicate: impl Fn(f64) -> bool) -> Vec<Run> {
    let mut runs = Vec::new();
    let mut start: Option<usize> = None;
    for i in 0..=vols.len() {
        let hit = i < vols.len() && predicate(vols[i]);
        if hit && start.is_none() {
            start = Some(i);
        }
        if !hit {
            if let Some(s) = start {
                runs.push(Run { first: s, last: i - 1 });
                start = None;
            }
        }
    }
    runs
}

fn prefix_poc(min: f64, bin_height: f64, bin_count: usize, candles: &[Kline]) -> Option<f64> {
    if candles.is_empty() {
        return None;
    }
    let mut vols = vec![0.0; bin_count];
    for c in candles {
        let span = c.high - c.low;
        if span <= 0.0 {
            vols[bin_index_for(min, bin_height, bin_count, c.close)] += c.volume;
            continue;
        }
        let first = bin_index_for(min, bin_height, bin_count, c.low);
        let last = bin_index_for(min, bin_height, bin_count, (c.high - 1e-12).max(c.low));
        for (i, vol) in vols.iter_mut().enumerate().take(last + 1).skip(first) {
            let bin_low = min + i as f64 * bin_height;
            let bin_high = bin_low + bin_height;
            let overlap = c.high.min(bin_high) - c.low.max(bin_low);
            if overlap > 0.0 {
                *vol += c.volume * (overlap / span);
            }
        }
    }
    let mut poc_idx = 0usize;
    for i in 1..bin_count {
        if vols[i] > vols[poc_idx] {
            poc_idx = i;
        }
    }
    Some(min + (poc_idx as f64 + 0.5) * bin_height)
}

/// Build the profile for one anchor window (`volumeProfileCore.buildVolumeProfile`).
pub fn build_volume_profile(
    candles: &[Kline],
    options: VolumeProfileOptions,
) -> Option<VolumeProfileRead> {
    if candles.len() < 5 {
        return None;
    }
    let bin_count = options.bins.unwrap_or(48).clamp(8, 200);

    let mut min = f64::INFINITY;
    let mut max = f64::NEG_INFINITY;
    for c in candles {
        if c.low < min {
            min = c.low;
        }
        if c.high > max {
            max = c.high;
        }
    }
    // NaN-aware guard (`!(max > min)`): a window with no finite span has no
    // profile, and `max <= min` would not reject NaN.
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    if !(max > min) {
        return None;
    }

    let bin_height = (max - min) / bin_count as f64;
    let mut vols = vec![0.0; bin_count];
    let mut buys = vec![0.0; bin_count];
    let buy_known = candles
        .iter()
        .all(|c| matches!(c.taker_buy_volume, Some(v) if v >= 0.0));

    for c in candles {
        let span = c.high - c.low;
        let buy = if buy_known { c.taker_buy_volume.unwrap_or(0.0) } else { 0.0 };
        if span <= 0.0 {
            let idx = bin_index_for(min, bin_height, bin_count, c.close);
            vols[idx] += c.volume;
            buys[idx] += buy;
            continue;
        }
        let first = bin_index_for(min, bin_height, bin_count, c.low);
        let last = bin_index_for(min, bin_height, bin_count, (c.high - 1e-12).max(c.low));
        for i in first..=last {
            let bin_low = min + i as f64 * bin_height;
            let bin_high = bin_low + bin_height;
            let overlap = c.high.min(bin_high) - c.low.max(bin_low);
            if overlap <= 0.0 {
                continue;
            }
            let share = overlap / span;
            vols[i] += c.volume * share;
            buys[i] += buy * share;
        }
    }

    let total_volume: f64 = vols.iter().sum();
    if total_volume <= 0.0 {
        return None;
    }

    // POC: argmax, ties to the lower price bin.
    let mut poc_idx = 0usize;
    for i in 1..bin_count {
        if vols[i] > vols[poc_idx] {
            poc_idx = i;
        }
    }

    // Value area: expand from the POC to the richer neighbour until ≥70%.
    let target = total_volume * 0.7;
    let mut lo = poc_idx;
    let mut hi = poc_idx;
    let mut area = vols[poc_idx];
    while area < target && (lo > 0 || hi < bin_count - 1) {
        let below = if lo > 0 { vols[lo - 1] } else { -1.0 };
        let above = if hi < bin_count - 1 { vols[hi + 1] } else { -1.0 };
        if above >= below {
            hi += 1;
            area += vols[hi];
        } else {
            lo -= 1;
            area += vols[lo];
        }
    }

    let bins: Vec<ProfileBin> = (0..bin_count)
        .map(|i| ProfileBin {
            price_low: sig6(min + i as f64 * bin_height),
            price_high: sig6(min + (i + 1) as f64 * bin_height),
            volume: js_round(vols[i] * 100.0) / 100.0,
            buy_volume: if buy_known { Some(js_round(buys[i] * 100.0) / 100.0) } else { None },
        })
        .filter(|b| b.volume > 0.0)
        .collect();

    let max_vol = vols[poc_idx];
    let mut hvn_runs = contiguous_runs(&vols, |v| v >= max_vol * 0.66);
    hvn_runs.sort_by(|a, b| peak_volume(&vols, *b).total_cmp(&peak_volume(&vols, *a)));
    let hvn: Vec<ProfileNode> = hvn_runs
        .iter()
        .take(3)
        .map(|run| ProfileNode {
            price: sig6(bin_mid(min, bin_height, *run)),
            volume: js_round(peak_volume(&vols, *run) * 100.0) / 100.0,
        })
        .collect();

    let mut lvn_runs: Vec<Run> = contiguous_runs(&vols, |v| v <= max_vol * 0.15)
        .into_iter()
        .filter(|run| run.first > 0 && run.last < bin_count - 1)
        .collect();
    lvn_runs.sort_by(|a, b| peak_volume(&vols, *a).total_cmp(&peak_volume(&vols, *b)));
    let lvn: Vec<ProfileNode> = lvn_runs
        .iter()
        .take(3)
        .map(|run| ProfileNode {
            price: sig6(bin_mid(min, bin_height, *run)),
            volume: js_round(peak_volume(&vols, *run) * 100.0) / 100.0,
        })
        .collect();

    let half = (candles.len() / 2).max(1);
    let early_profile = prefix_poc(min, bin_height, vols.len(), &candles[..half]);
    let now_poc = min + (poc_idx as f64 + 0.5) * bin_height;
    let migration = match early_profile {
        None => Migration::Flat,
        Some(early) if early < now_poc - bin_height => Migration::Up,
        Some(early) if early > now_poc + bin_height => Migration::Down,
        _ => Migration::Flat,
    };

    Some(VolumeProfileRead {
        bins,
        poc: sig6(now_poc),
        value_area_high: sig6(min + (hi + 1) as f64 * bin_height),
        value_area_low: sig6(min + lo as f64 * bin_height),
        hvn,
        lvn,
        developing_poc: early_profile.map(|early| DevelopingPoc { early: sig6(early), now: sig6(now_poc), migration }),
        total_volume: js_round(total_volume * 100.0) / 100.0,
        buy_sell_known: buy_known,
    })
}

/// Where price sits relative to a built profile
/// (`volumeProfileCore.pricePositionVsValue`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValuePosition {
    AboveValue,
    BelowValue,
    InsideValue,
}

impl ValuePosition {
    pub fn as_str(self) -> &'static str {
        match self {
            ValuePosition::AboveValue => "above_value",
            ValuePosition::BelowValue => "below_value",
            ValuePosition::InsideValue => "inside_value",
        }
    }
}

pub fn price_position_vs_value(value_area_high: f64, value_area_low: f64, price: f64) -> ValuePosition {
    if price > value_area_high {
        ValuePosition::AboveValue
    } else if price < value_area_low {
        ValuePosition::BelowValue
    } else {
        ValuePosition::InsideValue
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SessionPoc {
    pub label: String,
    pub start_ms: f64,
    pub end_ms: f64,
    pub poc: f64,
    /// Volume-weighted: how dominant the POC bin was (0–1).
    pub poc_share: f64,
}

/// The POC of each window, computed over the candles inside it
/// (`volumeProfileCore.sessionPocs`). The window is half-open:
/// `start <= time < end`, so a candle at exactly `end` is excluded.
pub fn session_pocs(
    windows: &[(String, f64, f64)],
    candles: &[Kline],
    bins: usize,
) -> Vec<SessionPoc> {
    let mut out = Vec::new();
    for (label, start_ms, end_ms) in windows {
        let in_window: Vec<Kline> = candles
            .iter()
            .copied()
            .filter(|c| c.time >= *start_ms && c.time < *end_ms)
            .collect();
        if in_window.len() < 5 {
            continue;
        }
        let profile = match build_volume_profile(&in_window, VolumeProfileOptions { bins: Some(bins) }) {
            Some(p) => p,
            None => continue,
        };
        let poc_share = if profile.total_volume > 0.0 {
            let top = profile.hvn.first().map(|h| h.volume).unwrap_or(0.0);
            js_round((top / profile.total_volume) * 100.0) / 100.0
        } else {
            0.0
        };
        out.push(SessionPoc {
            label: label.clone(),
            start_ms: *start_ms,
            end_ms: *end_ms,
            poc: profile.poc,
            poc_share,
        });
    }
    out
}

#[derive(Debug, Clone, PartialEq)]
pub struct NakedPoc {
    pub label: String,
    pub start_ms: f64,
    pub end_ms: f64,
    pub poc: f64,
    pub poc_share: f64,
    /// ATR units from the reference price to the level.
    pub distance_atr: Option<f64>,
}

/// A POC is NAKED when no candle AFTER its session closed window traded
/// through its price (`volumeProfileCore.nakedPocs`).
pub fn naked_pocs(pocs: &[SessionPoc], candles_after: &[Kline], asof_ms: f64) -> Vec<NakedPoc> {
    pocs
        .iter()
        .filter(|p| p.end_ms <= asof_ms)
        .filter(|p| {
            !candles_after
                .iter()
                .any(|c| c.time >= p.end_ms && c.low <= p.poc && c.high >= p.poc)
        })
        .map(|p| NakedPoc {
            label: p.label.clone(),
            start_ms: p.start_ms,
            end_ms: p.end_ms,
            poc: p.poc,
            poc_share: p.poc_share,
            distance_atr: None,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const FIXTURE: &str = include_str!("../tests/fixtures/market_replay.json");

    fn fixture() -> Value {
        serde_json::from_str(FIXTURE).expect("market_replay.json parses")
    }

    fn case<'a>(root: &'a Value, name: &str) -> &'a Value {
        root["cases"]
            .as_array()
            .expect("cases array")
            .iter()
            .find(|c| c["name"] == name)
            .unwrap_or_else(|| panic!("fixture case {name} missing"))
    }

    fn expected<'a>(root: &'a Value, name: &str) -> &'a Value {
        &case(root, name)["expected"]
    }

    fn num(expected: &Value, key: &str) -> f64 {
        expected[key].as_f64().unwrap_or_else(|| panic!("{key} is a number"))
    }

    fn opt_num(expected: &Value, key: &str) -> Option<f64> {
        expected[key].as_f64()
    }

    fn kline(time: f64, open: f64, high: f64, low: f64, close: f64, volume: f64) -> Kline {
        Kline::new(time, open, high, low, close, volume)
    }

    /// The generator's deterministic tape: 40 flat candles at 100.
    fn flat() -> Vec<Kline> {
        (0..40).map(|i| kline(i as f64 * 900_000.0, 100.0, 100.0, 100.0, 100.0, 10.0)).collect()
    }

    fn trade_input() -> TradeMathInput {
        TradeMathInput {
            direction: Direction::Long,
            entry: 100.0,
            stop_loss: 98.0,
            take_profits: vec![Some(104.0), Some(108.0)],
            equity_usd: Some(10_000.0),
            risk_percent: Some(1.0),
            risk_amount_usd: None,
            leverage: Some(5.0),
            tp_weights: Some(vec![0.5, 0.5]),
        }
    }

    fn assert_trade_math(case_name: &str, input: &TradeMathInput, candles: &[Kline]) {
        let root = fixture();
        let exp = expected(&root, case_name);
        if exp.is_null() {
            assert_eq!(compute_trade_math(input, candles), None, "{case_name}");
            return;
        }
        let read = compute_trade_math(input, candles).unwrap_or_else(|| panic!("{case_name} produced a read"));

        assert_eq!(read.gross.ratio, num(&exp["gross"], "ratio"));
        assert_eq!(read.gross.risk, num(&exp["gross"], "risk"));
        assert_eq!(read.gross.reward, num(&exp["gross"], "reward"));
        assert_eq!(read.gross.inverted, exp["gross"]["inverted"].as_bool().unwrap());

        assert_eq!(read.costs.cost_r, opt_num(&exp["costs"], "costR"));
        assert_eq!(read.costs.net_reward_r, opt_num(&exp["costs"], "netRewardR"));
        assert_eq!(read.costs.break_even_win_rate_pct, opt_num(&exp["costs"], "breakEvenWinRatePct"));
        assert!(!read.costs.slippage_modeled);

        let sz = &exp["sizing"];
        assert_eq!(read.sizing.available, sz["available"].as_bool().unwrap());
        assert_eq!(read.sizing.risk_usd, opt_num(sz, "riskUsd"));
        assert_eq!(read.sizing.qty, opt_num(sz, "qty"));
        assert_eq!(read.sizing.notional_usd, opt_num(sz, "notionalUsd"));
        assert_eq!(read.sizing.leverage_needed, opt_num(sz, "leverageNeeded"));

        let liq = read.liquidation.expect("liquidation estimate");
        assert_eq!(liq.price, num(&exp["liquidation"], "price"));
        assert_eq!(liq.model, exp["liquidation"]["model"].as_str().unwrap());
        assert_eq!(liq.distance_atr, opt_num(&exp["liquidation"], "distanceAtr"));
        assert!(liq.estimate);

        match (&read.blended_multi_tp, &exp["blendedMultiTp"]) {
            (Some(blended), exp_b) if !exp_b.is_null() => {
                assert_eq!(blended.targets_count, exp_b["targetsCount"].as_u64().unwrap() as usize);
                let weights: Vec<f64> = exp_b["weights"].as_array().unwrap().iter().map(|w| w.as_f64().unwrap()).collect();
                assert_eq!(blended.weights, weights);
                assert_eq!(blended.gross_ratio, num(exp_b, "grossRatio"));
                assert_eq!(blended.net_reward_r, opt_num(exp_b, "netRewardR"));
            }
            (None, exp_b) => assert!(exp_b.is_null()),
            _ => panic!("{case_name}: blendedMultiTp presence mismatch"),
        }

        assert_eq!(read.atr, opt_num(exp, "atr"));
    }

    #[test]
    fn trade_math_fixture_cases() {
        assert_trade_math("trade-math-blended", &trade_input(), &flat());

        assert_trade_math(
            "trade-math-refuse-nan",
            &TradeMathInput { entry: f64::NAN, ..trade_input() },
            &flat(),
        );
        assert_trade_math(
            "trade-math-refuse-negative-stop",
            &TradeMathInput { stop_loss: -1.0, ..trade_input() },
            &flat(),
        );
        assert_trade_math(
            "trade-math-inverted",
            &TradeMathInput { stop_loss: 101.0, take_profits: vec![Some(99.0)], ..trade_input() },
            &flat(),
        );

        let fixed = compute_trade_math(
            &TradeMathInput {
                equity_usd: None,
                risk_amount_usd: Some(50.0),
                stop_loss: 95.0,
                take_profits: vec![Some(115.0)],
                ..trade_input()
            },
            &flat(),
        )
        .expect("fixed risk_amount_usd sizes even when equity is absent");
        assert!(fixed.sizing.available);
        assert_eq!(fixed.sizing.risk_usd, Some(50.0));
        assert_eq!(fixed.sizing.qty, Some(10.0));
        assert_eq!(fixed.sizing.leverage_needed, None);
    }

    #[test]
    fn funding_drag_fixture_cases() {
        let root = fixture();
        let zero = compute_funding_drag(&FundingDragInput {
            direction: None,
            entry: 100.0,
            stop_loss: 105.0,
            funding_rate: 0.0,
            settlements: 3.0,
        });
        assert_eq!(zero, expected(&root, "funding-drag-zero-short").as_f64().unwrap());
        assert!(zero.is_sign_positive(), "a zero drag is +0, never -0");

        let long = compute_funding_drag(&FundingDragInput {
            direction: None, // the fixture passes `side`, so the TS sign falls to Short
            entry: 100.0,
            stop_loss: 95.0,
            funding_rate: 0.0001,
            settlements: 3.0,
        });
        let exp = expected(&root, "funding-drag-long").as_f64().unwrap();
        assert_eq!(long, exp);
        // With an explicit Long direction the same rate is a cost.
        let explicit_long = compute_funding_drag(&FundingDragInput {
            direction: Some(Direction::Long),
            entry: 100.0,
            stop_loss: 95.0,
            funding_rate: 0.0001,
            settlements: 3.0,
        });
        assert_eq!(explicit_long, 0.006);
    }

    #[test]
    fn funding_state_fixture_case() {
        let root = fixture();
        let exp = expected(&root, "funding-ascending-sort");
        let history = vec![
            FundingRow { t: 1000.0, rate: 0.0001 },
            FundingRow { t: 1001.0, rate: 0.0001 },
            FundingRow { t: 1002.0, rate: 0.0001 },
            FundingRow { t: 1003.0, rate: 0.0005 },
            FundingRow { t: 1004.0, rate: 0.0005 },
            FundingRow { t: 1005.0, rate: 0.0005 },
        ];
        let prices = vec![
            PriceRow { t: 1.0, close: 100.0 },
            PriceRow { t: 2.0, close: 101.0 },
            PriceRow { t: 3.0, close: 102.0 },
        ];
        let read = funding_state(&history, None, &prices, None, 2000.0, FundingOptions::default());
        assert_eq!(read.current, opt_num(exp, "current"));
        assert_eq!(read.percentile, opt_num(exp, "percentile"));
        assert_eq!(read.extreme, exp["extreme"].as_bool().unwrap());
        assert_eq!(read.drift, opt_num(exp, "drift"));
        assert_eq!(read.divergence.map(|d| d.as_str()), exp["divergence"].as_str());
        assert_eq!(read.minutes_to_settlement, opt_num(exp, "minutesToSettlement"));
        assert_eq!(read.history_points, exp["historyPoints"].as_u64().unwrap() as usize);
        assert_eq!(read.note, exp["note"].as_str().unwrap());
        assert_eq!(read.thresholds.extreme_abs_rate, num(&exp["thresholds"], "extremeAbsRate"));
        assert_eq!(read.thresholds.drift_points, exp["thresholds"]["driftPoints"].as_u64().unwrap() as usize);
    }

    #[test]
    fn funding_state_sorts_newest_first_inputs_and_reads_divergence() {
        // Newest-first rows must be re-sorted before drift is read: the
        // newest rates are the low ones, so funding is falling.
        let history = vec![
            FundingRow { t: 1005.0, rate: 0.0001 },
            FundingRow { t: 1004.0, rate: 0.0001 },
            FundingRow { t: 1003.0, rate: 0.0001 },
            FundingRow { t: 1002.0, rate: 0.0005 },
            FundingRow { t: 1001.0, rate: 0.0005 },
            FundingRow { t: 1000.0, rate: 0.0005 },
        ];
        let prices = vec![
            PriceRow { t: 1.0, close: 100.0 },
            PriceRow { t: 2.0, close: 101.0 },
            PriceRow { t: 3.0, close: 102.0 },
        ];
        let read = funding_state(&history, None, &prices, Some(2000.0 + 90_000.0), 2000.0, FundingOptions::default());
        assert_eq!(read.drift, Some(-0.0004));
        // Price up while funding falls.
        assert_eq!(read.divergence, Some(FundingDivergence::PriceUpFundingFalling));
        // 90 000 ms away, rounded to whole minutes (Math.round(1.5) === 2).
        assert_eq!(read.minutes_to_settlement, Some(2.0));
    }

    #[test]
    fn oi_price_fixture_case() {
        let root = fixture();
        let exp = expected(&root, "oi-price-divergence");
        let prices = vec![
            PriceRow { t: 1.0, close: 100.0 },
            PriceRow { t: 2.0, close: 101.0 },
            PriceRow { t: 3.0, close: 102.0 },
            PriceRow { t: 4.0, close: 103.0 },
        ];
        let oi = vec![
            OiRow { t: 1.0, oi: 1000.0 },
            OiRow { t: 2.0, oi: 990.0 },
            OiRow { t: 3.0, oi: 980.0 },
            OiRow { t: 4.0, oi: 970.0 },
        ];
        let read = oi_price_state(&prices, &oi, OiPriceOptions::default()).unwrap();
        assert_eq!(read.quadrant.as_str(), exp["quadrant"].as_str().unwrap());
        assert_eq!(read.price_change_pct, num(exp, "priceChangePct"));
        assert_eq!(read.oi_change_pct, num(exp, "oiChangePct"));
        assert_eq!(read.oi_change.h1, opt_num(&exp["oiChange"], "1h"));
        assert_eq!(read.oi_change.h4, opt_num(&exp["oiChange"], "4h"));
        assert_eq!(read.oi_change.h24, opt_num(&exp["oiChange"], "24h"));
        assert_eq!(read.divergence.kind.map(|k| k.as_str()), exp["divergence"]["kind"].as_str());
        assert_eq!(read.divergence.consecutive_bars, exp["divergence"]["consecutiveBars"].as_u64().unwrap() as usize);
        assert_eq!(read.divergence.persistence_required, exp["divergence"]["persistenceRequired"].as_u64().unwrap() as usize);
        assert_eq!(read.aligned_bars, exp["alignedBars"].as_u64().unwrap() as usize);
        assert_eq!(read.thresholds.deadband_pct, num(&exp["thresholds"], "deadbandPct"));
        assert_eq!(read.thresholds.persistence_bars, exp["thresholds"]["persistenceBars"].as_u64().unwrap() as usize);
    }

    #[test]
    fn oi_price_quadrants_and_short_series() {
        let base = [100.0, 101.0, 102.0, 103.0];
        let prices: Vec<PriceRow> = base.iter().enumerate().map(|(i, c)| PriceRow { t: i as f64, close: *c }).collect();
        let rising = vec![
            OiRow { t: 0.0, oi: 1000.0 },
            OiRow { t: 1.0, oi: 1010.0 },
            OiRow { t: 2.0, oi: 1020.0 },
            OiRow { t: 3.0, oi: 1030.0 },
        ];
        assert_eq!(oi_price_state(&prices, &rising, OiPriceOptions::default()).unwrap().quadrant, OiPriceQuadrant::NewLongs);
        let falling_prices: Vec<PriceRow> = [103.0, 102.0, 101.0, 100.0].iter().enumerate().map(|(i, c)| PriceRow { t: i as f64, close: *c }).collect();
        assert_eq!(oi_price_state(&falling_prices, &rising, OiPriceOptions::default()).unwrap().quadrant, OiPriceQuadrant::NewShorts);
        let falling_oi = vec![
            OiRow { t: 0.0, oi: 1030.0 },
            OiRow { t: 1.0, oi: 1020.0 },
            OiRow { t: 2.0, oi: 1010.0 },
            OiRow { t: 3.0, oi: 1000.0 },
        ];
        assert_eq!(oi_price_state(&prices, &falling_oi, OiPriceOptions::default()).unwrap().quadrant, OiPriceQuadrant::ShortCovering);
        assert_eq!(oi_price_state(&falling_prices, &falling_oi, OiPriceOptions::default()).unwrap().quadrant, OiPriceQuadrant::LongLiquidation);
        let flat_prices: Vec<PriceRow> = [100.0, 100.0, 100.0].iter().enumerate().map(|(i, c)| PriceRow { t: i as f64, close: *c }).collect();
        let flat_oi = vec![OiRow { t: 0.0, oi: 1000.0 }, OiRow { t: 1.0, oi: 1000.0 }, OiRow { t: 2.0, oi: 1000.0 }];
        assert_eq!(oi_price_state(&flat_prices, &flat_oi, OiPriceOptions::default()).unwrap().quadrant, OiPriceQuadrant::Flat);
        assert_eq!(oi_price_state(&flat_prices[..2], &flat_oi, OiPriceOptions::default()), None);
    }

    #[test]
    fn positioning_labels_against_the_trend() {
        let prices = vec![PriceRow { t: 0.0, close: 100.0 }, PriceRow { t: 1.0, close: 110.0 }];
        let read = positioning_state(
            PositioningParts { taker_ratio: Some(1.2), top_trader_ratio: Some(0.8), long_short_ratio: None },
            &prices,
        );
        assert_eq!(read.trend, Some(RatioTrend::Up));
        assert_eq!(read.taker.read, "long-heavy WITH the uptrend");
        assert_eq!(read.top_traders.read, "short-heavy AGAINST the uptrend");
        assert_eq!(read.retail.read, "no trend context");
        assert_eq!(read.retail.ratio, None);
    }

    #[test]
    fn liquidation_fixture_cases() {
        let root = fixture();

        let stressed = liquidation_risk(
            LiquidationParts { liquidations_usd: Some(30.0), oi_usd: Some(1000.0), dominant_side: Some(DominantSide::Longs), unavailable_reason: None },
            LiquidationOptions::default(),
        );
        let exp = expected(&root, "liquidation-bands-stressed");
        assert!(stressed.available);
        assert_eq!(stressed.intensity_pct, opt_num(exp, "intensityPct"));
        assert_eq!(stressed.band.map(|b| b.as_str()), exp["band"].as_str());
        assert_eq!(stressed.dominant_side.map(|s| s.as_str()), exp["dominantSide"].as_str());
        assert_eq!(stressed.thresholds.stressed_pct, num(&exp["thresholds"], "stressedPct"));
        assert_eq!(stressed.thresholds.cascade_pct, num(&exp["thresholds"], "cascadePct"));

        let cascade = liquidation_risk(
            LiquidationParts { liquidations_usd: Some(60.0), oi_usd: Some(1000.0), dominant_side: Some(DominantSide::Shorts), unavailable_reason: None },
            LiquidationOptions::default(),
        );
        let exp = expected(&root, "liquidation-bands-cascade");
        assert_eq!(cascade.intensity_pct, opt_num(exp, "intensityPct"));
        assert_eq!(cascade.band.map(|b| b.as_str()), exp["band"].as_str());
        assert_eq!(cascade.dominant_side.map(|s| s.as_str()), exp["dominantSide"].as_str());

        let unavailable = liquidation_risk(
            LiquidationParts { liquidations_usd: Some(10.0), oi_usd: Some(0.0), dominant_side: None, unavailable_reason: None },
            LiquidationOptions::default(),
        );
        let exp = expected(&root, "liquidation-unavailable");
        assert!(!unavailable.available);
        assert_eq!(unavailable.reason.as_deref(), exp["reason"].as_str());
        assert_eq!(unavailable.intensity_pct, None);
        assert_eq!(unavailable.band, None);
        assert_eq!(unavailable.dominant_side, None);

        let retired = liquidation_risk(
            LiquidationParts { liquidations_usd: None, oi_usd: None, dominant_side: None, unavailable_reason: Some(LiquidationUnavailableReason::SourceRetired) },
            LiquidationOptions::default(),
        );
        assert!(retired.reason.as_deref().unwrap().contains("retired"));
    }

    fn profile_candles() -> Vec<Kline> {
        vec![
            kline(0.0, 100.0, 101.0, 99.0, 100.0, 5.0),
            kline(1.0, 101.0, 102.0, 100.0, 101.0, 5.0),
            kline(2.0, 102.0, 103.0, 101.0, 102.0, 5.0),
            kline(3.0, 103.0, 104.0, 102.0, 103.0, 5.0),
            kline(4.0, 104.0, 105.0, 103.0, 104.0, 5.0),
        ]
    }

    #[test]
    fn volume_profile_fixture_case() {
        let root = fixture();
        let exp = expected(&root, "volume-profile-tie");
        let read = build_volume_profile(&profile_candles(), VolumeProfileOptions { bins: Some(8) }).unwrap();

        let exp_bins = exp["bins"].as_array().unwrap();
        assert_eq!(read.bins.len(), exp_bins.len());
        for (bin, exp_bin) in read.bins.iter().zip(exp_bins) {
            assert_eq!(bin.price_low, num(exp_bin, "priceLow"));
            assert_eq!(bin.price_high, num(exp_bin, "priceHigh"));
            assert_eq!(bin.volume, num(exp_bin, "volume"));
            assert_eq!(bin.buy_volume, None);
        }
        assert_eq!(read.poc, num(exp, "poc"));
        assert_eq!(read.value_area_high, num(exp, "valueAreaHigh"));
        assert_eq!(read.value_area_low, num(exp, "valueAreaLow"));

        let exp_hvn = exp["hvn"].as_array().unwrap();
        assert_eq!(read.hvn.len(), exp_hvn.len());
        for (node, exp_node) in read.hvn.iter().zip(exp_hvn) {
            assert_eq!(node.price, num(exp_node, "price"));
            assert_eq!(node.volume, num(exp_node, "volume"));
        }
        assert!(read.lvn.is_empty());

        let developing = read.developing_poc.unwrap();
        let exp_dev = &exp["developingPoc"];
        assert_eq!(developing.early, num(exp_dev, "early"));
        assert_eq!(developing.now, num(exp_dev, "now"));
        assert_eq!(developing.migration.as_str(), exp_dev["migration"].as_str().unwrap());

        assert_eq!(read.total_volume, num(exp, "totalVolume"));
        assert_eq!(read.buy_sell_known, exp["buySellKnown"].as_bool().unwrap());
    }

    #[test]
    fn volume_profile_buy_volume_only_when_every_candle_has_it() {
        let mut candles = profile_candles();
        for (i, c) in candles.iter_mut().enumerate() {
            c.taker_buy_volume = Some(2.0 + i as f64);
        }
        let read = build_volume_profile(&candles, VolumeProfileOptions { bins: Some(8) }).unwrap();
        assert!(read.buy_sell_known);
        assert!(read.bins.iter().all(|b| b.buy_volume.is_some()));

        candles[2].taker_buy_volume = None;
        let read = build_volume_profile(&candles, VolumeProfileOptions { bins: Some(8) }).unwrap();
        assert!(!read.buy_sell_known);
        assert!(read.bins.iter().all(|b| b.buy_volume.is_none()));

        // Fewer than five candles, or a degenerate one-price window: no read.
        assert_eq!(build_volume_profile(&candles[..4], VolumeProfileOptions::default()), None);
        let flat: Vec<Kline> = (0..5).map(|i| kline(i as f64, 100.0, 100.0, 100.0, 100.0, 1.0)).collect();
        assert_eq!(build_volume_profile(&flat, VolumeProfileOptions::default()), None);
    }

    #[test]
    fn session_pocs_fixture_case_and_strict_window() {
        let root = fixture();
        let exp = expected(&root, "session-pocs-previous-day");
        let candles = vec![
            kline(500.0, 100.0, 102.0, 98.0, 101.0, 3.0),
            kline(600.0, 101.0, 103.0, 99.0, 102.0, 3.0),
            kline(700.0, 102.0, 104.0, 100.0, 103.0, 3.0),
            kline(800.0, 103.0, 105.0, 101.0, 104.0, 3.0),
            kline(900.0, 104.0, 106.0, 102.0, 105.0, 3.0),
            // At exactly endMs: excluded by the half-open window.
            kline(1000.0, 105.0, 107.0, 103.0, 106.0, 3.0),
        ];
        let windows = vec![("previous_utc_day".to_string(), 0.0, 1000.0)];
        let read = session_pocs(&windows, &candles, 48);
        let exp_arr = exp.as_array().unwrap();
        assert_eq!(read.len(), exp_arr.len());
        let first = &read[0];
        assert_eq!(first.label, exp_arr[0]["label"].as_str().unwrap());
        assert_eq!(first.start_ms, num(&exp_arr[0], "startMs"));
        assert_eq!(first.end_ms, num(&exp_arr[0], "endMs"));
        assert_eq!(first.poc, num(&exp_arr[0], "poc"));
        assert_eq!(first.poc_share, num(&exp_arr[0], "pocShare"));

        // The candle at exactly 1000 alone must not complete the window.
        let only_boundary = session_pocs(&windows, &candles[5..], 48);
        assert!(only_boundary.is_empty());
    }

    #[test]
    fn naked_pocs_fixture_case_and_visits() {
        let root = fixture();
        let exp = expected(&root, "naked-pocs");
        let pocs = vec![SessionPoc { label: "w".to_string(), start_ms: 0.0, end_ms: 1000.0, poc: 100.0, poc_share: 0.5 }];
        let after = vec![kline(2000.0, 100.0, 101.0, 99.0, 100.0, 1.0)];
        assert_eq!(naked_pocs(&pocs, &after, 1500.0), Vec::<NakedPoc>::new());
        assert_eq!(exp.as_array().unwrap().len(), 0);

        // A session that has not closed yet is not a candidate; an untouched
        // POC stays naked with a null ATR distance.
        let open_session = vec![SessionPoc { label: "later".to_string(), start_ms: 0.0, end_ms: 2000.0, poc: 100.0, poc_share: 0.5 }];
        assert!(naked_pocs(&open_session, &after, 1500.0).is_empty());
        let naked = naked_pocs(&pocs, &[kline(2000.0, 103.0, 104.0, 102.0, 103.0, 1.0)], 2500.0);
        assert_eq!(naked.len(), 1);
        assert_eq!(naked[0].poc, 100.0);
        assert_eq!(naked[0].distance_atr, None);
    }

    #[test]
    fn price_position_against_value() {
        assert_eq!(price_position_vs_value(105.0, 95.0, 106.0), ValuePosition::AboveValue);
        assert_eq!(price_position_vs_value(105.0, 95.0, 94.0), ValuePosition::BelowValue);
        assert_eq!(price_position_vs_value(105.0, 95.0, 100.0), ValuePosition::InsideValue);
        // The edges belong to the value area.
        assert_eq!(price_position_vs_value(105.0, 95.0, 105.0), ValuePosition::InsideValue);
        assert_eq!(price_position_vs_value(105.0, 95.0, 95.0), ValuePosition::InsideValue);
    }

    #[test]
    fn js_number_helpers() {
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(js_round(0.49999999999999994), 0.0);
        assert_eq!(to_precision(123_456.789, 6), 123_457.0);
        assert_eq!(to_precision(0.000123456789, 6), 0.000123457);
        assert_eq!(js_to_fixed(2.0 * 100.0 - 99.123456789012, 10), 100.876543211);
    }
}
