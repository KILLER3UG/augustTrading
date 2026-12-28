//! Long/short ratios and liquidations. Twin of `src/services/market/derivativesCore.ts`: change both.

use super::derivatives::PriceRow;
use crate::math::js_round;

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

/// Each side's long/short ratio, read against the price trend.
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

/// Recent liquidations as a percent of open interest. Without either number the result says why, and
/// never reads as "quiet".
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
