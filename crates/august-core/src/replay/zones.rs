//! Support and resistance zones. Part of `zonesCore`.

use crate::market::Kline;
use crate::math::js_round;

use super::swings::find_swings;

#[derive(Debug, Clone, Copy)]
pub(super) struct SrZone {
    pub top: f64,
    pub bottom: f64,
}

/// `zonesCore.readSrZones`, keeping the clustered zones.
pub(super) fn read_sr_zones(candles: &[Kline], atr: f64) -> Option<Vec<SrZone>> {
    // NaN-aware guard: NaN must fail the positivity check (TS parity).
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    if !(atr > 0.0) || candles.len() < 30 {
        return None;
    }
    let tolerance = 0.4 * atr;
    let max_zones = 6usize;
    let window = candles;
    let swings = find_swings(window, 2);
    if swings.len() < 4 {
        return None;
    }

    struct Cluster {
        tops: Vec<f64>,
        bottoms: Vec<f64>,
        count: usize,
    }
    let mut clusters: Vec<Cluster> = Vec::new();
    for s in &swings {
        let hit = clusters.iter_mut().find(|c| {
            let min_bottom = c.bottoms.iter().copied().fold(f64::INFINITY, f64::min);
            let max_top = c.tops.iter().copied().fold(f64::NEG_INFINITY, f64::max);
            s.price >= min_bottom - tolerance && s.price <= max_top + tolerance
        });
        match hit {
            Some(cluster) => {
                cluster.tops.push(s.price);
                cluster.bottoms.push(s.price);
                cluster.count += 1;
            }
            None => clusters.push(Cluster { tops: vec![s.price], bottoms: vec![s.price], count: 1 }),
        }
    }

    let reference = window[window.len() - 1].close;
    let mut zones: Vec<(f64, SrZone)> = clusters
        .into_iter()
        .filter(|c| c.count >= 2)
        .map(|c| {
            let top = c.tops.iter().copied().fold(f64::NEG_INFINITY, f64::max);
            let bottom = c.bottoms.iter().copied().fold(f64::INFINITY, f64::min);
            let near_edge = if (top - reference).abs() <= (bottom - reference).abs() { top } else { bottom };
            let distance = js_round(((reference - near_edge).abs() / atr) * 100.0) / 100.0;
            (distance, SrZone { top, bottom })
        })
        .collect();
    zones.sort_by(|a, b| a.0.total_cmp(&b.0));
    Some(zones.into_iter().take(max_zones).map(|(_, z)| z).collect())
}
