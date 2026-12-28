//! Trade math, derivatives reads and the volume profile. Twin of `tradeMathCore`, `derivativesCore`
//! and `volumeProfileCore` in `src/services/market/`: change both. The operations are in the same
//! order, so the results match to the last digit (`tests/fixtures/market_replay.json`).

mod candle;
mod costs;
mod derivatives;
mod positioning;
#[cfg(test)]
mod tests;
mod trade_math;
mod volume_profile;

pub use self::candle::Kline;
pub(crate) use self::candle::{atr_series, current_atr, to_precision};
pub use self::costs::*;
pub use self::derivatives::*;
pub use self::positioning::*;
pub use self::trade_math::*;
pub use self::volume_profile::*;
