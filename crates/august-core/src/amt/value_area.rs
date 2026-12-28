//! The value area, and the high and low volume nodes above a price.

use crate::market::{build_volume_profile, Kline, VolumeProfileOptions, VolumeProfileRead};

use super::{high_of, low_of};

/// The value area covers this many setup bars.
pub const VA_LOOKBACK: usize = 48;
pub const VA_VOLUME_PCT: f64 = 0.70;
pub const VA_BINS: usize = 48;
/// Below this overlap the market is in a new auction. From it on, the price is accepted.
pub const VA_OVERLAP_MIN_PCT: f64 = 60.0;

/// Where 70 % of the volume traded, with the busiest price in it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ValueArea {
    pub val: f64,
    pub poc: f64,
    pub vah: f64,
}

/// The value area of `bars`, from the shared `market::build_volume_profile`.
pub fn value_area(bars: &[Kline]) -> Option<ValueArea> {
    if bars.len() < 5 {
        return None;
    }
    debug_assert!(
        (VA_VOLUME_PCT - 0.70).abs() < 1e-12,
        "market::build_volume_profile expands the value area to 70% of total volume"
    );
    let profile = build_volume_profile(bars, VolumeProfileOptions { bins: Some(VA_BINS) })?;
    // The shared profile rounds its prices for display. A sweep is a strict comparison, so put the
    // levels back on the exact half-bin grid.
    let min = low_of(bars);
    let half_bin = (high_of(bars) - min) / VA_BINS as f64 / 2.0;
    let exact = |price: f64| min + ((price - min) / half_bin).round() * half_bin;
    Some(ValueArea {
        val: exact(profile.value_area_low),
        poc: exact(profile.poc),
        vah: exact(profile.value_area_high),
    })
}

/// How much of two value areas is shared, in percent of what they cover together. Same as
/// `va_overlap_pct` in `quant/amt_backtest.py`.
pub fn va_overlap_pct(prev_val: f64, prev_vah: f64, cur_val: f64, cur_vah: f64) -> f64 {
    if ![prev_val, prev_vah, cur_val, cur_vah].iter().all(|v| v.is_finite()) {
        return 0.0;
    }
    let shared = (prev_vah.min(cur_vah) - prev_val.max(cur_val)).max(0.0);
    let covered = prev_vah.max(cur_vah) - prev_val.min(cur_val);
    if covered <= 0.0 {
        0.0
    } else {
        100.0 * shared / covered
    }
}

/// `discount` below the POC, `premium` above it, `equilibrium` exactly at it.
pub fn zone_of(price: f64, poc: f64) -> &'static str {
    if price < poc {
        "discount"
    } else if price > poc {
        "premium"
    } else {
        "equilibrium"
    }
}

/// The largest bin volume. The high and low volume thresholds are ratios of it.
fn max_bin_volume(profile: &VolumeProfileRead) -> f64 {
    profile.bins.iter().map(|b| b.volume).fold(0.0, f64::max)
}

/// All bins of the profile as `(price_low, price_high, volume)`, sorted by price, with the empty
/// ones put back. `bins`, `min` and `max` must be the values the profile was built with.
fn dense_bins(profile: &VolumeProfileRead, bins: usize, min: f64, max: f64) -> Vec<(f64, f64, f64)> {
    let count = bins.max(1);
    if !min.is_finite() || !max.is_finite() || !(max > min) {
        return Vec::new();
    }
    let height = (max - min) / count as f64;
    let mut vols = vec![0.0; count];
    for bin in &profile.bins {
        // `price_low` is rounded for display, so round to the nearest bin.
        let index = ((bin.price_low - min) / height).round().clamp(0.0, (count - 1) as f64);
        vols[index as usize] += bin.volume;
    }
    (0..count)
        .map(|i| (min + i as f64 * height, min + (i + 1) as f64 * height, vols[i]))
        .collect()
}

/// Runs of neighbouring bins whose volume matches `predicate`, as `(low, high)` from the lowest
/// price up.
fn bin_runs(grid: &[(f64, f64, f64)], predicate: impl Fn(f64) -> bool) -> Vec<(f64, f64)> {
    grid.chunk_by(|a, b| predicate(a.2) == predicate(b.2))
        .filter(|run| predicate(run[0].2))
        .map(|run| (run[0].0, run[run.len() - 1].1))
        .collect()
}

/// The next high-volume node above `price`: the middle of the first run of bins that hold at least
/// 66 % of the peak volume. `None` when there is none.
pub(super) fn next_hvn_above(profile: &VolumeProfileRead, price: f64, bins: usize, min: f64, max: f64) -> Option<f64> {
    let threshold = max_bin_volume(profile) * 0.66;
    bin_runs(&dense_bins(profile, bins, min, max), |v| v >= threshold)
        .into_iter()
        .map(|(lo, hi)| (lo + hi) / 2.0)
        .find(|middle| *middle > price)
}

/// The next low-volume zone `[lo, hi]` above `price`: the first run of bins that hold at most 15 %
/// of the peak volume. A run at the edge of the profile does not count.
pub(super) fn next_lvn_above(profile: &VolumeProfileRead, price: f64, bins: usize, min: f64, max: f64) -> Option<[f64; 2]> {
    let grid = dense_bins(profile, bins, min, max);
    let (bottom, top) = (grid.first()?.0, grid.last()?.1);
    let threshold = max_bin_volume(profile) * 0.15;
    bin_runs(&grid, |v| v <= threshold)
        .into_iter()
        .find(|(lo, hi)| *lo > bottom && *hi < top && *lo >= price)
        .map(|(lo, hi)| [lo, hi])
}
