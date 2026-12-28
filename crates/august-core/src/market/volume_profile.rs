//! Volume by price, from closed candles. Twin of `src/services/market/volumeProfileCore.ts`: change
//! both. A candle's volume is spread evenly over its range, which is an estimate, because single trades
//! are not loaded. With equal volumes the lower price wins.

use super::candle::{to_precision, Kline};
use crate::math::js_round;

/// 6 significant digits, which fits both large and very small prices.
fn sig6(v: f64) -> f64 {
    to_precision(v, 6)
}

fn round2(v: f64) -> f64 {
    js_round(v * 100.0) / 100.0
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProfileBin {
    pub price_low: f64,
    pub price_high: f64,
    pub volume: f64,
    /// `None` unless every candle has `taker_buy_volume`.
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
    /// Price areas with much volume, strongest first (at most 3).
    pub hvn: Vec<ProfileNode>,
    /// Price areas with little volume between them, weakest first (at most 3).
    pub lvn: Vec<ProfileNode>,
    /// The POC of the first half of the candles against that of all of them.
    pub developing_poc: Option<DevelopingPoc>,
    pub total_volume: f64,
    /// True when every candle has `taker_buy_volume`.
    pub buy_sell_known: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct VolumeProfileOptions {
    pub bins: Option<usize>,
}

/// The price range of a window, cut into steps of equal height.
#[derive(Debug, Clone, Copy)]
struct PriceBins {
    min: f64,
    height: f64,
    count: usize,
}

impl PriceBins {
    /// `None` when the candles have no price range.
    fn covering(candles: &[Kline], count: usize) -> Option<Self> {
        let min = candles.iter().map(|c| c.low).fold(f64::INFINITY, f64::min);
        let max = candles.iter().map(|c| c.high).fold(f64::NEG_INFINITY, f64::max);
        (max > min).then(|| PriceBins { min, height: (max - min) / count as f64, count })
    }

    fn index_of(&self, price: f64) -> usize {
        let raw = ((price - self.min) / self.height).floor();
        raw.max(0.0).min(self.count as f64 - 1.0) as usize
    }

    /// The lower edge of a step. One past the last gives the top of the range.
    fn edge(&self, index: usize) -> f64 {
        self.min + index as f64 * self.height
    }

    fn middle(&self, index: usize) -> f64 {
        self.min + (index as f64 + 0.5) * self.height
    }

    /// Volume, and what buyers took of it, in each step. A candle gives each step the share of its
    /// range that lies inside. One without a range goes to its close.
    fn volumes(&self, candles: &[Kline]) -> (Vec<f64>, Vec<f64>) {
        let mut volumes = vec![0.0; self.count];
        let mut buys = vec![0.0; self.count];
        for c in candles {
            let span = c.high - c.low;
            let buy = c.taker_buy_volume.unwrap_or(0.0);
            if span <= 0.0 {
                let index = self.index_of(c.close);
                volumes[index] += c.volume;
                buys[index] += buy;
                continue;
            }
            // Just under the high, so a high on an edge does not reach into the next step.
            let last = self.index_of((c.high - 1e-12).max(c.low));
            for index in self.index_of(c.low)..=last {
                let low = self.edge(index);
                let overlap = c.high.min(low + self.height) - c.low.max(low);
                if overlap <= 0.0 {
                    continue;
                }
                let share = overlap / span;
                volumes[index] += c.volume * share;
                buys[index] += buy * share;
            }
        }
        (volumes, buys)
    }
}

/// The step with the most volume. With equal volumes the lower price wins.
fn poc_index(volumes: &[f64]) -> usize {
    let mut best = 0;
    for (index, volume) in volumes.iter().enumerate() {
        if *volume > volumes[best] {
            best = index;
        }
    }
    best
}

/// The first and last step of the range with 70% of the volume. It grows from the POC towards the
/// larger neighbour, upwards when they are equal.
fn value_area(volumes: &[f64], poc: usize, total: f64) -> (usize, usize) {
    let target = total * 0.7;
    let (mut low, mut high) = (poc, poc);
    let mut area = volumes[poc];
    while area < target && (low > 0 || high < volumes.len() - 1) {
        let below = if low > 0 { volumes[low - 1] } else { -1.0 };
        let above = volumes.get(high + 1).copied().unwrap_or(-1.0);
        if above >= below {
            high += 1;
            area += volumes[high];
        } else {
            low -= 1;
            area += volumes[low];
        }
    }
    (low, high)
}

/// Neighbouring steps that belong together, by first and last index.
#[derive(Debug, Clone, Copy)]
struct Run {
    first: usize,
    last: usize,
}

impl Run {
    fn peak(&self, volumes: &[f64]) -> f64 {
        volumes[self.first..=self.last].iter().copied().fold(0.0, f64::max)
    }

    fn node(&self, bins: &PriceBins, volumes: &[f64]) -> ProfileNode {
        let middle = bins.min + ((self.first + self.last) as f64 / 2.0 + 0.5) * bins.height;
        ProfileNode { price: sig6(middle), volume: round2(self.peak(volumes)) }
    }
}

fn contiguous_runs(volumes: &[f64], belongs: impl Fn(f64) -> bool) -> Vec<Run> {
    let mut runs: Vec<Run> = Vec::new();
    for (index, volume) in volumes.iter().enumerate() {
        if !belongs(*volume) {
            continue;
        }
        match runs.last_mut() {
            Some(run) if run.last + 1 == index => run.last = index,
            _ => runs.push(Run { first: index, last: index }),
        }
    }
    runs
}

/// The strongest areas with at least 66% of the POC's volume.
fn high_volume_nodes(bins: &PriceBins, volumes: &[f64], poc_volume: f64) -> Vec<ProfileNode> {
    let mut runs = contiguous_runs(volumes, |v| v >= poc_volume * 0.66);
    runs.sort_by(|a, b| b.peak(volumes).total_cmp(&a.peak(volumes)));
    runs.iter().take(3).map(|run| run.node(bins, volumes)).collect()
}

/// The weakest areas with at most 15% of the POC's volume. The edges of the range do not count.
fn low_volume_nodes(bins: &PriceBins, volumes: &[f64], poc_volume: f64) -> Vec<ProfileNode> {
    let mut runs = contiguous_runs(volumes, |v| v <= poc_volume * 0.15);
    runs.retain(|run| run.first > 0 && run.last < volumes.len() - 1);
    runs.sort_by(|a, b| a.peak(volumes).total_cmp(&b.peak(volumes)));
    runs.iter().take(3).map(|run| run.node(bins, volumes)).collect()
}

/// Which way the POC moved from the first half of the candles to all of them. Less than one step is
/// flat.
fn developing_poc(bins: &PriceBins, candles: &[Kline], now: f64) -> DevelopingPoc {
    let (volumes, _) = bins.volumes(&candles[..candles.len() / 2]);
    let early = bins.middle(poc_index(&volumes));
    let migration = if early < now - bins.height {
        Migration::Up
    } else if early > now + bins.height {
        Migration::Down
    } else {
        Migration::Flat
    };
    DevelopingPoc { early: sig6(early), now: sig6(now), migration }
}

/// Builds the profile. `None` with fewer than 5 candles, without a price range or without volume.
pub fn build_volume_profile(
    candles: &[Kline],
    options: VolumeProfileOptions,
) -> Option<VolumeProfileRead> {
    if candles.len() < 5 {
        return None;
    }
    let grid = PriceBins::covering(candles, options.bins.unwrap_or(48).clamp(8, 200))?;
    let (volumes, buys) = grid.volumes(candles);
    let total_volume: f64 = volumes.iter().sum();
    if total_volume <= 0.0 {
        return None;
    }

    let buy_sell_known = candles.iter().all(|c| matches!(c.taker_buy_volume, Some(v) if v >= 0.0));
    let poc_step = poc_index(&volumes);
    let poc = grid.middle(poc_step);
    let (area_low, area_high) = value_area(&volumes, poc_step, total_volume);
    let bins = (0..grid.count)
        .map(|i| ProfileBin {
            price_low: sig6(grid.edge(i)),
            price_high: sig6(grid.edge(i + 1)),
            volume: round2(volumes[i]),
            buy_volume: buy_sell_known.then(|| round2(buys[i])),
        })
        .filter(|bin| bin.volume > 0.0)
        .collect();

    Some(VolumeProfileRead {
        bins,
        poc: sig6(poc),
        value_area_high: sig6(grid.edge(area_high + 1)),
        value_area_low: sig6(grid.edge(area_low)),
        hvn: high_volume_nodes(&grid, &volumes, volumes[poc_step]),
        lvn: low_volume_nodes(&grid, &volumes, volumes[poc_step]),
        developing_poc: Some(developing_poc(&grid, candles, poc)),
        total_volume: round2(total_volume),
        buy_sell_known,
    })
}

/// Where the price is against the value area. Its edges count as inside.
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
    /// The volume of the strongest area as a share of the whole session (0 to 1).
    pub poc_share: f64,
}

/// The POC of each window `(label, start, end)`, from the candles with `start <= time < end`. A window
/// with fewer than 5 candles is left out.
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
    /// Always `None` here: this module has no ATR.
    pub distance_atr: Option<f64>,
}

/// A POC is naked when no candle after its session touched it. A session still open at `asof_ms` does
/// not count.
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
