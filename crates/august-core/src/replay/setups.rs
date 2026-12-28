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
    // Written so that a NaN `atr` is refused too.
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    if prefix.len() < min_bars(setup) || !(atr > 0.0) {
        return None;
    }
    let (context, playbook) = match setup {
        ReplaySetupName::TurtleSoup => {
            (PlaybookContext::empty(last_bars(prefix, 26), atr), PlaybookId::TurtleSoup)
        }
        ReplaySetupName::TrendPullback => (trend_context(prefix, atr)?, PlaybookId::TrendPullback),
        ReplaySetupName::WyckoffSpring => {
            (wyckoff_context(prefix, atr, WyckoffKind::Spring)?, PlaybookId::WyckoffSpring)
        }
        ReplaySetupName::WyckoffUtad => {
            (wyckoff_context(prefix, atr, WyckoffKind::Upthrust)?, PlaybookId::WyckoffUtad)
        }
        ReplaySetupName::SweepStructureShift => {
            (sweep_context(prefix, atr)?, PlaybookId::SweepStructureShift)
        }
        ReplaySetupName::AbsorptionReversal => {
            (absorption_context(prefix, atr)?, PlaybookId::AbsorptionReversal)
        }
        ReplaySetupName::VwapReclaim => (vwap_context(prefix, atr)?, PlaybookId::VwapReclaim),
    };
    scan_playbooks(&context).into_iter().find(|found| found.playbook == playbook)
}

/// The fewest bars the detector of a setup needs.
fn min_bars(setup: ReplaySetupName) -> usize {
    match setup {
        ReplaySetupName::TurtleSoup | ReplaySetupName::VwapReclaim => 25,
        ReplaySetupName::AbsorptionReversal => 30,
        ReplaySetupName::WyckoffSpring | ReplaySetupName::WyckoffUtad => 40,
        ReplaySetupName::SweepStructureShift => 60,
        ReplaySetupName::TrendPullback => 80,
    }
}

fn last_bars(bars: &[Kline], count: usize) -> &[Kline] {
    &bars[bars.len().saturating_sub(count)..]
}

/// `bars` with the last one twice, for the detectors that ignore their last candle.
fn with_last_twice(bars: &[Kline]) -> Vec<Kline> {
    bars.iter().chain(bars.last()).copied().collect()
}

fn trend_context(prefix: &[Kline], atr: f64) -> Option<PlaybookContext<'_>> {
    let mut context = PlaybookContext::empty(last_bars(prefix, 120), atr);
    context.regime = Some(regime_read(context.candles)?);
    Some(context)
}

/// The spring or upthrust must be on the last bar.
fn wyckoff_context(prefix: &[Kline], atr: f64, wanted: WyckoffKind) -> Option<PlaybookContext<'_>> {
    let mut context = PlaybookContext::empty(last_bars(prefix, 50), atr);
    let last_time = prefix.last()?.time;
    let mut read = read_wyckoff(&with_last_twice(context.candles), atr)?;
    read.range?;
    read.events.retain(|event| event.time == last_time);
    if !read.events.iter().any(|event| event.kind == wanted && event.confidence == Confidence::Medium) {
        return None;
    }
    context.wyckoff = Some(read);
    Some(context)
}

/// The sweep of an equal high or low must be confirmed on the last bar.
fn sweep_context(prefix: &[Kline], atr: f64) -> Option<PlaybookContext<'_>> {
    let mut context = PlaybookContext::empty(last_bars(prefix, 80), atr);
    let candles = context.candles;
    context.structure = Some(read_structure(candles)?);
    // `detect_equal_levels` ignores its last candle, which is right here: the levels must be from
    // before it.
    let (highs, lows) = detect_equal_levels(candles, 60, 0.15);
    let levels: Vec<f64> = highs.into_iter().chain(lows).map(|pool| pool.level).collect();
    if levels.is_empty() {
        return None;
    }
    context.sweeps = detect_sweep_reversals(&with_last_twice(candles), &levels, Some(atr));
    context.sweeps.retain(|sweep| {
        sweep.status == SweepStatus::Confirmed && sweep.confirm_index == Some(candles.len() - 1)
    });
    (!context.sweeps.is_empty()).then_some(context)
}

/// The absorption must be on the last bar.
fn absorption_context(prefix: &[Kline], atr: f64) -> Option<PlaybookContext<'_>> {
    let mut context = PlaybookContext::empty(last_bars(prefix, 65), atr);
    let candles = context.candles;
    let last_time = prefix.last()?.time;
    let mut events = flow_events(candles, atr, candles.len().min(60))?;
    events.retain(|event| event.time == last_time);
    if !events.iter().any(|event| event.kind == FlowKind::Absorption) {
        return None;
    }
    context.flow = Some(events);
    let zones = read_sr_zones(candles, atr).unwrap_or_default();
    context.key_levels = zones.into_iter().take(4).flat_map(|zone| [zone.top, zone.bottom]).collect();
    Some(context)
}

/// Price must have crossed the VWAP of the UTC day on the last bar or the one before. Early in the
/// day the last 24 bars are used.
fn vwap_context(prefix: &[Kline], atr: f64) -> Option<PlaybookContext<'_>> {
    // Some feeds give seconds.
    let ms = |time: f64| if time > 1e11 { time } else { time * 1000.0 };
    let last = prefix.last()?;
    let day_start = utc_day_start(ms(last.time));
    let mut window: Vec<Kline> =
        prefix.iter().copied().filter(|candle| ms(candle.time) >= day_start).collect();
    if window.len() < 6 {
        window = last_bars(prefix, 24).to_vec();
    }
    let vwap = compute_vwap(&window)?;
    let position = vwap_position(vwap, &window, last.close)?;
    if position.bars_since_cross? > 1 {
        return None;
    }
    let mut context = PlaybookContext::empty(last_bars(prefix, 30), atr);
    context.session_vwap = Some((vwap, position));
    Some(context)
}
