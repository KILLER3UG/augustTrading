//! Open interest and funding. Twin of `src/services/market/derivativesCore.ts`: change both. The limits
//! are first guesses, not proven, so every result carries them.

use crate::math::js_round;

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

/// Price and open interest together, over the newest rows both have. A change inside the dead band is
/// flat. `None` with fewer than 3 rows.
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
    let quadrant = if (!price_up && !price_down) || (!oi_up && !oi_down) {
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

    // How many bars in a row, up to the newest, moved in opposite directions?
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

/// Where funding is now, against its own history. Drift compares the newest 3 payments with the oldest
/// 3. Times are in milliseconds, and the history may come in any order.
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
    let days = match (ordered.first(), ordered.last()) {
        (Some(a), Some(b)) if ordered.len() > 1 => js_round((b.t - a.t) / 8_640_000.0) / 10.0,
        _ => f64::NAN,
    };
    let depth = if days.is_finite() { format!(" ({days} days)") } else { String::new() };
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
            "funding history depth ≈ {} settlements{} — a percentile off this many points is coarse",
            rates.len(),
            depth
        ),
        thresholds: FundingThresholds { extreme_abs_rate, drift_points: 3 },
    }
}
