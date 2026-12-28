//! Tests a chart setup on past candles. Twin of `src/services/market/setupReplayCore.ts`: change
//! both.
//!
//! The rules that keep the result honest:
//!
//! 1. Bar `i` sees only the bars up to `i`.
//! 2. A trigger on bar `i` enters at the open of bar `i+1`.
//! 3. When a bar touches both stop and target, it is a loss.
//! 4. One trade at a time. The search goes on after the exit bar.
//! 5. Every trade pays the taker fees of both sides.
//!
//! The detectors below are the parts of `playbooksCore`, `regimeCore`, `swingStructureCore`,
//! `wyckoffCore`, `orderFlowCore`, `vwapCore`, `zonesCore` and `structure/` that decide a
//! trigger. Texts and zones for the screen are left out.

mod engine;
mod order_flow;
mod playbooks;
mod regime;
mod setups;
mod swings;
#[cfg(test)]
mod tests;
mod types;
mod vwap;
mod wyckoff;
mod zones;

use crate::market::{current_atr, Kline};

pub use self::engine::run_setup_replay;
pub(crate) use self::swings::read_structure;
pub use self::swings::{StructureBreak, StructureRead, SweepSide};
pub use self::types::{
    ExitReason, ReplayDirection, ReplayErrorKind, ReplaySetupName, SetupReplayError,
    SetupReplayInput, SetupReplayOccurrence, SetupReplayResult, SetupReplaySuccess, TradeSide,
    WilsonInterval, REPLAY_SUPPORTED_SETUPS,
};

/// `atr14`: Wilder ATR over completed candles, 0 during warm-up.
pub(crate) fn atr14(klines: &[Kline]) -> f64 {
    let ks = &klines[..klines.len().saturating_sub(1)];
    if ks.len() <= 14 {
        return 0.0;
    }
    current_atr(ks, 14).filter(|v| v.is_finite()).unwrap_or(0.0)
}
