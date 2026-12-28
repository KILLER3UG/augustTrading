//! The account settings, and their limits.

use serde::{Deserialize, Serialize};

use super::{PAPER_MAKER_FEE_BPS, PAPER_TAKER_FEE_BPS};
use super::numbers::{js_max, js_min};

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
