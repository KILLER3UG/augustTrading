//! Whether a setup triggers on the last bar of the candles so far.

use crate::market::Kline;
use crate::smc::{detect_equal_levels, detect_sweep_reversals, SweepReversal, SweepStatus};

use super::engine::utc_day_start;
use super::order_flow::{flow_events, FlowEvent, FlowKind};
use super::playbooks::scan_playbooks;
use super::regime::{regime_read, RegimeRead};
use super::swings::{read_structure, StructureRead, SweepSide};
use super::types::ReplaySetupName;
use super::vwap::{compute_vwap, vwap_position, VwapPosition};
use super::wyckoff::{read_wyckoff, Confidence, WyckoffKind, WyckoffRead};
use super::zones::read_sr_zones;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Side {
    Long,
    Short,
}

impl Side {
    pub(super) fn of_sweep(side: SweepSide) -> Side {
        match side {
            SweepSide::Bullish => Side::Long,
            SweepSide::Bearish => Side::Short,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PlaybookId {
    WyckoffSpring,
    WyckoffUtad,
    SweepStructureShift,
    AbsorptionReversal,
    TrendPullback,
    TurtleSoup,
    VwapReclaim,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct PlaybookMatch {
    pub playbook: PlaybookId,
    pub side: Side,
}

pub(super) struct PlaybookContext<'a> {
    pub candles: &'a [Kline],
    pub atr: f64,
    pub regime: Option<RegimeRead>,
    pub structure: Option<StructureRead>,
    pub wyckoff: Option<WyckoffRead>,
    pub flow: Option<Vec<FlowEvent>>,
    pub session_vwap: Option<(f64, VwapPosition)>,
    pub sweeps: Vec<SweepReversal>,
    pub key_levels: Vec<f64>,
}

impl<'a> PlaybookContext<'a> {
    fn empty(candles: &'a [Kline], atr: f64) -> Self {
        Self {
            candles,
            atr,
            regime: None,
            structure: None,
            wyckoff: None,
            flow: None,
            session_vwap: None,
            sweeps: Vec::new(),
            key_levels: Vec::new(),
        }
    }
}

/// Run only the requested detector on the bars of `prefix`.
pub(super) fn evaluate_setup_at_prefix(setup: ReplaySetupName, prefix: &[Kline], atr: f64) -> Option<PlaybookMatch> {
    // NaN-aware guard: NaN must fail the positivity check (TS parity).
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    if prefix.len() < 25 || !(atr > 0.0) {
        return None;
    }
    let last_bar = *prefix.last().unwrap();

    match setup {
        ReplaySetupName::TurtleSoup => {
            let slice = if prefix.len() > 26 { &prefix[prefix.len() - 26..] } else { prefix };
            let ctx = PlaybookContext::empty(slice, atr);
            scan_playbooks(&ctx).into_iter().find(|m| m.playbook == PlaybookId::TurtleSoup)
        }
        ReplaySetupName::TrendPullback => {
            if prefix.len() < 80 {
                return None;
            }
            let slice = if prefix.len() > 120 { &prefix[prefix.len() - 120..] } else { prefix };
            let mut ctx = PlaybookContext::empty(slice, atr);
            ctx.regime = regime_read(slice);
            ctx.regime?;
            scan_playbooks(&ctx).into_iter().find(|m| m.playbook == PlaybookId::TrendPullback)
        }
        ReplaySetupName::WyckoffSpring | ReplaySetupName::WyckoffUtad => {
            if prefix.len() < 40 {
                return None;
            }
            let slice = if prefix.len() > 50 { &prefix[prefix.len() - 50..] } else { prefix };
            // `read_wyckoff` drops its last candle, so add a copy of the last bar.
            let mut padded: Vec<Kline> = slice.to_vec();
            padded.push(last_bar);
            let wy = read_wyckoff(&padded, atr)?;
            wy.range?;
            let wanted = match setup {
                ReplaySetupName::WyckoffSpring => WyckoffKind::Spring,
                _ => WyckoffKind::Upthrust,
            };
            let fresh_event = wy.events.iter().any(|e| {
                e.kind == wanted && e.confidence == Confidence::Medium && e.time == last_bar.time
            });
            if !fresh_event {
                return None;
            }
            let mut ctx = PlaybookContext::empty(slice, atr);
            ctx.wyckoff = Some(WyckoffRead {
                range: wy.range,
                events: wy.events.into_iter().filter(|e| e.time == last_bar.time).collect(),
            });
            let playbook = match setup {
                ReplaySetupName::WyckoffSpring => PlaybookId::WyckoffSpring,
                _ => PlaybookId::WyckoffUtad,
            };
            scan_playbooks(&ctx).into_iter().find(|m| m.playbook == playbook)
        }
        ReplaySetupName::SweepStructureShift => {
            if prefix.len() < 60 {
                return None;
            }
            let slice = if prefix.len() > 80 { &prefix[prefix.len() - 80..] } else { prefix };
            let mut ctx = PlaybookContext::empty(slice, atr);
            ctx.structure = read_structure(slice);
            // `detect_equal_levels` slices off its trailing candle, so pools are
            // extracted strictly BEFORE `last_bar`.
            let (equal_highs, equal_lows) = detect_equal_levels(slice, 60, 0.15);
            let pool_levels: Vec<f64> = equal_highs.into_iter().chain(equal_lows).map(|p| p.level).collect();
            if pool_levels.is_empty() || ctx.structure.is_none() {
                return None;
            }
            // `detect_sweep_reversals` drops its last candle too. The confirmation must be on
            // `last_bar` itself.
            let mut padded: Vec<Kline> = slice.to_vec();
            padded.push(last_bar);
            let sweeps: Vec<SweepReversal> = detect_sweep_reversals(&padded, &pool_levels, Some(atr))
                .into_iter()
                .filter(|s| s.status == SweepStatus::Confirmed && s.confirm_index == Some(slice.len() - 1))
                .collect();
            if sweeps.is_empty() {
                return None;
            }
            ctx.sweeps = sweeps;
            scan_playbooks(&ctx).into_iter().find(|m| m.playbook == PlaybookId::SweepStructureShift)
        }
        ReplaySetupName::AbsorptionReversal => {
            if prefix.len() < 30 {
                return None;
            }
            let slice = if prefix.len() > 65 { &prefix[prefix.len() - 65..] } else { prefix };
            let flow = flow_events(slice, atr, 60.min(slice.len()))?;
            if !flow.iter().any(|e| e.kind == FlowKind::Absorption && e.time == last_bar.time) {
                return None;
            }
            let zones = read_sr_zones(slice, atr);
            let mut ctx = PlaybookContext::empty(slice, atr);
            ctx.flow = Some(flow.into_iter().filter(|e| e.time == last_bar.time).collect());
            ctx.key_levels = zones
                .unwrap_or_default()
                .into_iter()
                .take(4)
                .flat_map(|z| [z.top, z.bottom])
                .collect();
            scan_playbooks(&ctx).into_iter().find(|m| m.playbook == PlaybookId::AbsorptionReversal)
        }
        ReplaySetupName::VwapReclaim => {
            let ms = |t: f64| if t > 1e11 { t } else { t * 1000.0 };
            let day_start = utc_day_start(ms(last_bar.time));
            let day_slice: Vec<Kline> = prefix
                .iter()
                .copied()
                .filter(|c| ms(c.time) >= day_start)
                .collect();
            let vwap_window: Vec<Kline> = if day_slice.len() >= 6 {
                day_slice
            } else {
                prefix[prefix.len().saturating_sub(24.min(prefix.len()))..].to_vec()
            };
            let vwap = compute_vwap(&vwap_window)?;
            let pos = vwap_position(vwap, &vwap_window, last_bar.close)?;
            let bars_since_cross = pos.bars_since_cross?;
            if bars_since_cross > 1 {
                return None;
            }
            let mut ctx = PlaybookContext::empty(&prefix[prefix.len().saturating_sub(30)..], atr);
            ctx.session_vwap = Some((vwap, pos));
            scan_playbooks(&ctx).into_iter().find(|m| m.playbook == PlaybookId::VwapReclaim)
        }
    }
}
