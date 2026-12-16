//! Port of the TypeScript replay core (`src/services/market/setupReplayCore.ts`).
//!
//! `run_setup_replay` is a pure, deterministic historical OHLCV pattern
//! micro-backtester. Its anti-bias invariants are the TS module's, kept
//! literally:
//!
//! 1. STRICT ZERO LOOKAHEAD: bar `i` sees only `candles[0..=i]` and the
//!    incremental Wilder ATR up to `i`.
//! 2. REALISTIC ENTRY: a trigger on closed bar `i` enters at `candles[i+1].open`.
//! 3. CONSERVATIVE INTRABAR RESOLUTION: when a bar touches both stop and
//!    target, the trade ALWAYS resolves as a loss (`stop` first).
//! 4. NON-OVERLAPPING TRADES: at most one open trade; the scan advances past
//!    the exit bar before the next trigger.
//! 5. FEE DRAG: the round-trip taker cost in R is subtracted from every
//!    closed trade's `net_r`.
//!
//! The detector chain the TS module composes lives here as private helpers
//! (`playbooksCore`, `regimeCore`, `swingStructureCore`, `wyckoffCore`,
//! `orderFlowCore`, `vwapCore`, `zonesCore`, `smcStructure`, `netRiskReward`,
//! `signalAccuracy`, `sessionConvention`). They keep the DECISION logic the
//! replay reads; presentation-only fields (evidence strings, bands, zone
//! labels, the value-area rotation / failed-extension contexts the replay
//! never supplies) are not carried, so nothing here can drift the replay
//! result.

use crate::market::{current_atr, round_trip_cost_r, to_precision, Kline};
use crate::math::{js_round, FEE_TAKER_BPS};

/// The canonical setup names supported by `setup_replay`
/// (`types/playbook.REPLAY_SUPPORTED_SETUPS`).
pub const REPLAY_SUPPORTED_SETUPS: [&str; 7] = [
    "turtle_soup",
    "trend_pullback",
    "wyckoff_spring",
    "wyckoff_utad",
    "sweep_structure_shift",
    "vwap_reclaim",
    "absorption_reversal",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplaySetupName {
    TurtleSoup,
    TrendPullback,
    WyckoffSpring,
    WyckoffUtad,
    SweepStructureShift,
    VwapReclaim,
    AbsorptionReversal,
}

impl ReplaySetupName {
    pub const ALL: [ReplaySetupName; 7] = [
        ReplaySetupName::TurtleSoup,
        ReplaySetupName::TrendPullback,
        ReplaySetupName::WyckoffSpring,
        ReplaySetupName::WyckoffUtad,
        ReplaySetupName::SweepStructureShift,
        ReplaySetupName::VwapReclaim,
        ReplaySetupName::AbsorptionReversal,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            ReplaySetupName::TurtleSoup => "turtle_soup",
            ReplaySetupName::TrendPullback => "trend_pullback",
            ReplaySetupName::WyckoffSpring => "wyckoff_spring",
            ReplaySetupName::WyckoffUtad => "wyckoff_utad",
            ReplaySetupName::SweepStructureShift => "sweep_structure_shift",
            ReplaySetupName::VwapReclaim => "vwap_reclaim",
            ReplaySetupName::AbsorptionReversal => "absorption_reversal",
        }
    }

    /// `isSupportedReplaySetup`: trim, lowercase, exact membership.
    pub fn parse(name: &str) -> Option<Self> {
        let normalised = name.trim().to_lowercase();
        ReplaySetupName::ALL.into_iter().find(|s| s.as_str() == normalised)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayDirection {
    Long,
    Short,
    Both,
}

impl ReplayDirection {
    pub fn as_str(self) -> &'static str {
        match self {
            ReplayDirection::Long => "Long",
            ReplayDirection::Short => "Short",
            ReplayDirection::Both => "both",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TradeSide {
    Long,
    Short,
}

impl TradeSide {
    pub fn as_str(self) -> &'static str {
        match self {
            TradeSide::Long => "Long",
            TradeSide::Short => "Short",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitReason {
    Target,
    Stop,
    Timeout,
}

impl ExitReason {
    pub fn as_str(self) -> &'static str {
        match self {
            ExitReason::Target => "target",
            ExitReason::Stop => "stop",
            ExitReason::Timeout => "timeout",
        }
    }
}

#[derive(Debug, Clone)]
pub struct SetupReplayInput {
    pub symbol: String,
    pub interval: String,
    pub setup: String,
    pub direction: Option<ReplayDirection>,
    pub lookback_bars: Option<f64>,
    pub stop_atr_mult: Option<f64>,
    pub target_r: Option<f64>,
    pub max_hold_bars: Option<f64>,
}

impl SetupReplayInput {
    pub fn new(symbol: impl Into<String>, interval: impl Into<String>, setup: impl Into<String>) -> Self {
        Self {
            symbol: symbol.into(),
            interval: interval.into(),
            setup: setup.into(),
            direction: None,
            lookback_bars: None,
            stop_atr_mult: None,
            target_r: None,
            max_hold_bars: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SetupReplayOccurrence {
    pub trigger_time: f64,
    pub entry_time: f64,
    pub direction: TradeSide,
    pub entry: f64,
    pub stop: f64,
    pub target: f64,
    pub exit_reason: ExitReason,
    pub bars_held: usize,
    pub gross_r: f64,
    pub net_r: f64,
    pub mfe_r: f64,
    pub mae_r: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WilsonInterval {
    pub low: f64,
    pub high: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SetupReplaySuccess {
    pub setup: ReplaySetupName,
    pub symbol: String,
    pub interval: String,
    pub direction: ReplayDirection,
    pub bars_scanned: usize,
    pub sample_count: usize,
    /// Winning trades (TP hits + positive-netR timeouts).
    pub wins: usize,
    /// Losing trades; `wins + losses == sample_count`.
    pub losses: usize,
    pub target_hits: usize,
    pub stop_hits: usize,
    pub timeouts: usize,
    pub win_rate: Option<f64>,
    pub wilson95_ci: Option<WilsonInterval>,
    pub gross_expectancy_r: Option<f64>,
    pub net_expectancy_r: Option<f64>,
    pub round_trip_fee_rate: f64,
    pub median_mfe_r: Option<f64>,
    pub median_mae_r: Option<f64>,
    pub avg_bars_to_resolve: Option<f64>,
    pub sufficient_sample: bool,
    pub warning: Option<String>,
    pub recent_occurrences: Vec<SetupReplayOccurrence>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayErrorKind {
    UnknownSetup,
    InsufficientCandles,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SetupReplayError {
    pub error: ReplayErrorKind,
    pub message: String,
    pub supported_setups: Option<Vec<&'static str>>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum SetupReplayResult {
    Success(Box<SetupReplaySuccess>),
    Error(SetupReplayError),
}

impl SetupReplayResult {
    pub fn is_ok(&self) -> bool {
        matches!(self, SetupReplayResult::Success(_))
    }

    pub fn success(&self) -> Option<&SetupReplaySuccess> {
        match self {
            SetupReplayResult::Success(s) => Some(s.as_ref()),
            SetupReplayResult::Error(_) => None,
        }
    }

    pub fn error(&self) -> Option<&SetupReplayError> {
        match self {
            SetupReplayResult::Error(e) => Some(e),
            SetupReplayResult::Success(_) => None,
        }
    }
}

// ─── small JS-shaped helpers ────────────────────────────────────────────────

fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
    hi.min(lo.max(v))
}

fn round4(v: f64) -> f64 {
    js_round(v * 10_000.0) / 10_000.0
}

fn round_px(v: f64) -> f64 {
    to_precision(v, 7)
}

fn median(xs: &[f64]) -> Option<f64> {
    if xs.is_empty() {
        return None;
    }
    let mut sorted = xs.to_vec();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let m = sorted.len() / 2;
    let raw = if sorted.len() % 2 == 1 { sorted[m] } else { (sorted[m - 1] + sorted[m]) / 2.0 };
    Some(round4(raw))
}

/// `signals/signalAccuracy.wilsonInterval95`.
fn wilson_interval95(wins: usize, n: usize) -> Option<WilsonInterval> {
    if n == 0 || wins > n {
        return None;
    }
    let z = 1.959_963_984_540_054_f64;
    let p = wins as f64 / n as f64;
    let denom = 1.0 + (z * z) / n as f64;
    let center = (p + (z * z) / (2.0 * n as f64)) / denom;
    let half = (z * ((p * (1.0 - p)) / n as f64 + (z * z) / (4.0 * n as f64 * n as f64)).sqrt()) / denom;
    Some(WilsonInterval { low: (center - half).max(0.0), high: (center + half).min(1.0) })
}

/// `sessionConvention.utcDayStart`.
fn utc_day_start(ms: f64) -> f64 {
    (ms / 86_400_000.0).floor() * 86_400_000.0
}

// ─── the engine ────────────────────────────────────────────────────────────

/// Pure deterministic historical replay engine
/// (`setupReplayCore.runSetupReplay`).
pub fn run_setup_replay(raw_candles: &[Kline], input: &SetupReplayInput) -> SetupReplayResult {
    let setup = match ReplaySetupName::parse(&input.setup) {
        Some(s) => s,
        None => {
            return SetupReplayResult::Error(SetupReplayError {
                error: ReplayErrorKind::UnknownSetup,
                message: format!(
                    "Unknown setup \"{}\". Supported setups: {}.",
                    input.setup,
                    REPLAY_SUPPORTED_SETUPS.join(", ")
                ),
                supported_setups: Some(REPLAY_SUPPORTED_SETUPS.to_vec()),
            })
        }
    };

    let lookback_bars = js_round(clamp(input.lookback_bars.unwrap_or(500.0), 200.0, 1000.0)) as usize;
    let stop_atr_mult = clamp(input.stop_atr_mult.unwrap_or(1.5), 0.5, 5.0);
    let target_r = clamp(input.target_r.unwrap_or(2.0), 0.5, 10.0);
    let max_hold_bars = js_round(clamp(input.max_hold_bars.unwrap_or(48.0), 5.0, 200.0)) as usize;
    let direction = input.direction.unwrap_or(ReplayDirection::Both);
    let round_trip_fee_rate = (2.0 * FEE_TAKER_BPS) / 10_000.0;

    let candles: &[Kline] = if raw_candles.len() > lookback_bars {
        &raw_candles[raw_candles.len() - lookback_bars..]
    } else {
        raw_candles
    };

    if candles.len() < 40 {
        return SetupReplayResult::Error(SetupReplayError {
            error: ReplayErrorKind::InsufficientCandles,
            message: format!(
                "Need at least 40 closed candles for setup_replay (got {}).",
                candles.len()
            ),
            supported_setups: None,
        });
    }

    let mut occurrences: Vec<SetupReplayOccurrence> = Vec::new();
    let period = 14usize;
    let mut atr = 0.0f64;
    let mut tr_sum = 0.0f64;

    // Causal bar-by-bar loop: ATR and detector see ONLY candles[0..=i].
    let mut i = 0usize;
    while i < candles.len() - 1 {
        if i >= 1 {
            advance_atr(candles, i, period, &mut tr_sum, &mut atr);
        }

        // NaN-aware guard: NaN must fail the positivity check (TS parity).
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if i < 24 || !(atr > 0.0) {
            i += 1;
            continue;
        }

        // Bounded causal prefix ending strictly at bar `i`.
        let win_start = i.saturating_sub(129);
        let prefix = &candles[win_start..=i];
        let matched = match evaluate_setup_at_prefix(setup, prefix, atr) {
            Some(m) => m,
            None => {
                i += 1;
                continue;
            }
        };

        let match_dir = if matched.side == Side::Long { TradeSide::Long } else { TradeSide::Short };
        let direction_matches = match direction {
            ReplayDirection::Both => true,
            ReplayDirection::Long => match_dir == TradeSide::Long,
            ReplayDirection::Short => match_dir == TradeSide::Short,
        };
        if !direction_matches {
            i += 1;
            continue;
        }

        // Realistic entry at the NEXT bar's open (`i + 1`).
        let entry_bar_idx = i + 1;
        let entry_bar = candles[entry_bar_idx];
        let entry = entry_bar.open;
        let risk_dist = atr * stop_atr_mult;
        // NaN-aware guard: NaN entry or risk must abort (TS parity).
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if !(entry > 0.0) || !(risk_dist > 0.0) {
            i += 1;
            continue;
        }

        let is_long = match_dir == TradeSide::Long;
        let stop = if is_long { entry - risk_dist } else { entry + risk_dist };
        let target = if is_long { entry + risk_dist * target_r } else { entry - risk_dist * target_r };

        // Fee drag in R via the canonical round-trip cost model.
        let stop_distance_pct = (risk_dist / entry) * 100.0;
        let cost = round_trip_cost_r(stop_distance_pct);
        let fee_drag_r = cost
            .cost_r
            .unwrap_or_else(|| (entry * round_trip_fee_rate) / risk_dist);

        let max_exit_idx = (candles.len() - 1).min(entry_bar_idx + max_hold_bars - 1);
        let mut exit_idx = max_exit_idx;
        let mut exit_reason = ExitReason::Timeout;
        let mut gross_r = 0.0f64;
        let mut mfe_r = 0.0f64;
        let mut mae_r = 0.0f64;

        for (j, bar) in candles.iter().enumerate().take(max_exit_idx + 1).skip(entry_bar_idx) {
            let bar_fav = if is_long { (bar.high - entry) / risk_dist } else { (entry - bar.low) / risk_dist };
            let bar_adv = if is_long { (entry - bar.low) / risk_dist } else { (bar.high - entry) / risk_dist };
            if bar_adv > mae_r {
                mae_r = bar_adv;
            }

            let hit_stop = if is_long { bar.low <= stop } else { bar.high >= stop };
            let hit_target = if is_long { bar.high >= target } else { bar.low <= target };

            // CONSERVATIVE INTRABAR RESOLUTION: stop ALWAYS wins over target.
            if hit_stop {
                exit_idx = j;
                exit_reason = ExitReason::Stop;
                gross_r = -1.0;
                mae_r = 1.0; // a stop hit is exactly 1R of adverse excursion
                break;
            }
            if bar_fav > mfe_r {
                mfe_r = bar_fav;
            }
            if hit_target {
                exit_idx = j;
                exit_reason = ExitReason::Target;
                gross_r = target_r;
                mfe_r = target_r.min(mfe_r.max(target_r));
                break;
            }
        }

        if exit_reason == ExitReason::Timeout {
            let exit_price = candles[exit_idx].close;
            gross_r = if is_long { (exit_price - entry) / risk_dist } else { (entry - exit_price) / risk_dist };
        }

        let net_r = gross_r - fee_drag_r;
        let bars_held = exit_idx - entry_bar_idx + 1;

        occurrences.push(SetupReplayOccurrence {
            trigger_time: candles[i].time,
            entry_time: entry_bar.time,
            direction: match_dir,
            entry: round_px(entry),
            stop: round_px(stop),
            target: round_px(target),
            exit_reason,
            bars_held,
            gross_r: round4(gross_r),
            net_r: round4(net_r),
            mfe_r: round4(0.0f64.max(target_r.min(mfe_r))),
            mae_r: round4(0.0f64.max(1.0f64.min(mae_r))),
        });

        // NON-OVERLAPPING TRADES: advance past the resolved bar, catching ATR up.
        let mut k = i + 1;
        while k <= exit_idx && k < candles.len() {
            advance_atr(candles, k, period, &mut tr_sum, &mut atr);
            k += 1;
        }
        i = exit_idx + 1;
    }

    let sample_count = occurrences.len();
    let target_hits = occurrences.iter().filter(|o| o.exit_reason == ExitReason::Target).count();
    let stop_hits = occurrences.iter().filter(|o| o.exit_reason == ExitReason::Stop).count();
    let timeouts = occurrences.iter().filter(|o| o.exit_reason == ExitReason::Timeout).count();
    let wins = occurrences.iter().filter(|o| o.net_r > 0.0).count();
    let losses = sample_count - wins;
    let win_rate = if sample_count > 0 { Some(round4(wins as f64 / sample_count as f64)) } else { None };
    let wilson95_ci = if sample_count > 0 {
        wilson_interval95(wins, sample_count)
            .map(|w| WilsonInterval { low: round4(w.low), high: round4(w.high) })
    } else {
        None
    };
    let gross_expectancy_r = if sample_count > 0 {
        Some(round4(occurrences.iter().map(|o| o.gross_r).sum::<f64>() / sample_count as f64))
    } else {
        None
    };
    let net_expectancy_r = if sample_count > 0 {
        Some(round4(occurrences.iter().map(|o| o.net_r).sum::<f64>() / sample_count as f64))
    } else {
        None
    };
    let avg_bars_to_resolve = if sample_count > 0 {
        Some(round4(occurrences.iter().map(|o| o.bars_held as f64).sum::<f64>() / sample_count as f64))
    } else {
        None
    };
    let sufficient_sample = sample_count >= 5;
    let recent_occurrences = occurrences[occurrences.len().saturating_sub(5)..].to_vec();

    SetupReplayResult::Success(Box::new(SetupReplaySuccess {
        setup,
        symbol: input.symbol.clone(),
        interval: input.interval.clone(),
        direction,
        bars_scanned: candles.len(),
        sample_count,
        wins,
        losses,
        target_hits,
        stop_hits,
        timeouts,
        win_rate,
        wilson95_ci,
        gross_expectancy_r,
        net_expectancy_r,
        round_trip_fee_rate,
        median_mfe_r: median(&occurrences.iter().map(|o| o.mfe_r).collect::<Vec<_>>()),
        median_mae_r: median(&occurrences.iter().map(|o| o.mae_r).collect::<Vec<_>>()),
        avg_bars_to_resolve,
        sufficient_sample,
        warning: if !sufficient_sample {
            Some(format!(
                "Insufficient sample (N={sample_count} < 5) — do not claim empirical edge from this replay."
            ))
        } else {
            None
        },
        recent_occurrences,
    }))
}

/// One Wilder ATR step at bar `k` (the loop's incremental update).
fn advance_atr(candles: &[Kline], k: usize, period: usize, tr_sum: &mut f64, atr: &mut f64) {
    if k == 0 {
        return;
    }
    let c = candles[k];
    let prev = candles[k - 1];
    let tr = (c.high - c.low)
        .max((c.high - prev.close).abs())
        .max((c.low - prev.close).abs());
    if k <= period {
        *tr_sum += tr;
        if k == period {
            *atr = *tr_sum / period as f64;
        }
    } else {
        *atr = (*atr * (period as f64 - 1.0) + tr) / period as f64;
    }
}

// ─── setup evaluation (causal prefix only) ─────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Side {
    Long,
    Short,
}

impl Side {
    fn of_sweep(side: SweepSide) -> Side {
        match side {
            SweepSide::Bullish => Side::Long,
            SweepSide::Bearish => Side::Short,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PlaybookId {
    WyckoffSpring,
    WyckoffUtad,
    SweepStructureShift,
    AbsorptionReversal,
    TrendPullback,
    TurtleSoup,
    VwapReclaim,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PlaybookMatch {
    playbook: PlaybookId,
    side: Side,
}

struct PlaybookContext<'a> {
    candles: &'a [Kline],
    atr: f64,
    regime: Option<RegimeRead>,
    structure: Option<StructureRead>,
    wyckoff: Option<WyckoffRead>,
    flow: Option<Vec<FlowEvent>>,
    session_vwap: Option<(f64, VwapPosition)>,
    sweeps: Vec<SweepReversal>,
    key_levels: Vec<f64>,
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

/// Evaluate ONLY the requested detector strictly on `prefix`
/// (`evaluateSetupAtPrefix`). Never reads a candle after the last of `prefix`.
fn evaluate_setup_at_prefix(setup: ReplaySetupName, prefix: &[Kline], atr: f64) -> Option<PlaybookMatch> {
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
            // `read_wyckoff` drops its trailing candle, so appending a copy of
            // `last_bar` evaluates bar `i` itself without touching `i + 1`.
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
            let pool_levels: Vec<f64> = equal_highs.into_iter().chain(equal_lows).collect();
            if pool_levels.is_empty() || ctx.structure.is_none() {
                return None;
            }
            // `detect_sweep_reversals` drops its trailing candle, so pad one extra
            // element and require confirmation strictly on `last_bar`.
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

// ─── playbooksCore (the branches the replay supplies context for) ──────────

/// `scan_playbooks`: the wyckoff, sweep, absorption, trend-pullback, turtle
/// soup and VWAP-reclaim branches. The value-area rotation and failed-IB
/// branches are absent because the replay never supplies their context.
fn scan_playbooks(ctx: &PlaybookContext) -> Vec<PlaybookMatch> {
    let mut matches = Vec::new();
    let candles = ctx.candles;
    let atr = ctx.atr;
    // NaN-aware guard: NaN must fail the positivity check (TS parity).
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    if candles.len() < 25 || !(atr > 0.0) {
        return matches;
    }
    let last = candles[candles.len() - 1].close;
    let recent_time = candles[candles.len() - 1].time;

    // Wyckoff spring / UTAD: only medium-confidence events qualify.
    if let Some(wy) = &ctx.wyckoff {
        if wy.range.is_some() {
            let spring = wy.events.iter().rev().find(|e| e.kind == WyckoffKind::Spring && e.confidence == Confidence::Medium);
            let utad = wy.events.iter().rev().find(|e| e.kind == WyckoffKind::Upthrust && e.confidence == Confidence::Medium);
            if spring.is_some() {
                matches.push(PlaybookMatch { playbook: PlaybookId::WyckoffSpring, side: Side::Long });
            }
            if utad.is_some() {
                matches.push(PlaybookMatch { playbook: PlaybookId::WyckoffUtad, side: Side::Short });
            }
        }
    }

    // Liquidity sweep + structure shift: the freshest aligned sweep is the trade.
    for sweep in ctx.sweeps.iter().take(3) {
        let aligned = ctx
            .structure
            .as_ref()
            .and_then(|s| s.last_break.as_ref())
            .map(|b| b.direction == sweep.side)
            .unwrap_or(false);
        if !aligned || !(sweep.status == SweepStatus::Confirmed || sweep.reclaimed) {
            continue;
        }
        matches.push(PlaybookMatch { playbook: PlaybookId::SweepStructureShift, side: Side::of_sweep(sweep.side) });
        break;
    }

    // Absorption reversal at a level.
    if let Some(flow) = &ctx.flow {
        if let Some(absorption) = flow.iter().rev().find(|e| e.kind == FlowKind::Absorption) {
            let bar = candles.iter().find(|c| c.time == absorption.time);
            let at_level = match bar {
                Some(bar) => ctx.key_levels.iter().any(|lvl| near(*lvl, (bar.high + bar.low) / 2.0, 0.5 * atr)),
                None => false,
            };
            let bar_ms = if candles.len() > 1 {
                candles[candles.len() - 1].time - candles[candles.len() - 2].time
            } else {
                60_000.0
            };
            let fresh = recent_time - absorption.time <= 5.0 * 60_000.0 * bar_ms;
            if bar.is_some() && at_level && fresh {
                let side = if absorption.side == FlowSide::Buy { Side::Short } else { Side::Long };
                matches.push(PlaybookMatch { playbook: PlaybookId::AbsorptionReversal, side });
            }
        }
    }

    // Trend pullback, Holy-Grail shape.
    if let Some(reg) = &ctx.regime {
        if reg.direction == RegimeDirection::Trend && reg.direction_strength >= 30.0 {
            let closes: Vec<f64> = candles.iter().map(|c| c.close).collect();
            let ema = ema_series_dense(&closes, 20);
            if let Some(ema_now) = ema.last().copied() {
                if near(last, ema_now, 0.5 * atr) && ema.len() > 10 {
                    let slope = ema[ema.len() - 1] - ema[ema.len() - 11];
                    if slope.abs() > 0.05 * atr {
                        let side = if slope > 0.0 { Side::Long } else { Side::Short };
                        matches.push(PlaybookMatch { playbook: PlaybookId::TrendPullback, side });
                    }
                }
            }
        }
    }

    // Turtle Soup: a close beyond the 20-bar extreme that the NEXT bar fails.
    if candles.len() >= 22 {
        let prior20 = &candles[candles.len() - 22..candles.len() - 2];
        let b = candles[candles.len() - 2];
        let c = candles[candles.len() - 1];
        let high20 = prior20.iter().map(|x| x.high).fold(f64::NEG_INFINITY, f64::max);
        let low20 = prior20.iter().map(|x| x.low).fold(f64::INFINITY, f64::min);
        if b.close > high20 && c.close < high20 {
            matches.push(PlaybookMatch { playbook: PlaybookId::TurtleSoup, side: Side::Short });
        }
        if b.close < low20 && c.close > low20 {
            matches.push(PlaybookMatch { playbook: PlaybookId::TurtleSoup, side: Side::Long });
        }
    }

    // Anchored-VWAP reclaim / rejection: a fresh cross (≤2 bars since).
    if let Some((_vwap, position)) = &ctx.session_vwap {
        if let Some(bars) = position.bars_since_cross {
            if bars <= 2 {
                let side = if position.side == VwapSide::Above { Side::Long } else { Side::Short };
                matches.push(PlaybookMatch { playbook: PlaybookId::VwapReclaim, side });
            }
        }
    }

    matches
}

fn near(a: f64, b: f64, tol: f64) -> bool {
    (a - b).abs() <= tol
}

/// `chartIndicators.emaSeries` without the warm-up.
fn ema_series_dense(values: &[f64], period: usize) -> Vec<f64> {
    if period == 0 || values.len() < period {
        return Vec::new();
    }
    let mut out: Vec<Option<f64>> = vec![None; values.len()];
    let mut prev: f64 = values[..period].iter().sum::<f64>() / period as f64;
    out[period - 1] = Some(prev);
    let k = 2.0 / (period as f64 + 1.0);
    for i in period..values.len() {
        prev = values[i] * k + prev * (1.0 - k);
        out[i] = Some(prev);
    }
    out.into_iter().flatten().collect()
}

// ─── regimeCore ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RegimeDirection {
    Trend,
    Range,
    Neutral,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct RegimeRead {
    direction: RegimeDirection,
    direction_strength: f64,
}

fn efficiency_ratio(closes: &[f64], n: usize) -> Option<f64> {
    if closes.len() < n + 1 {
        return None;
    }
    let tail = &closes[closes.len() - (n + 1)..];
    let net = (tail[tail.len() - 1] - tail[0]).abs();
    let mut path = 0.0;
    for i in 1..tail.len() {
        path += (tail[i] - tail[i - 1]).abs();
    }
    Some(if path > 0.0 { net / path } else { 0.0 })
}

fn r4(v: f64) -> f64 {
    js_round(v * 10_000.0) / 10_000.0
}

/// `regimeCore.regimeRead`, keeping the two fields the playbooks read.
fn regime_read(candles: &[Kline]) -> Option<RegimeRead> {
    if candles.len() < 80 {
        return None;
    }
    let closes: Vec<f64> = candles.iter().map(|c| c.close).collect();
    let last_adx = adx_last(candles, 14)?;
    let eff = efficiency_ratio(&closes, 10)?;

    let direction = if last_adx >= 25.0 && eff >= 0.35 {
        RegimeDirection::Trend
    } else if last_adx <= 20.0 {
        RegimeDirection::Range
    } else {
        RegimeDirection::Neutral
    };
    Some(RegimeRead { direction, direction_strength: r4(last_adx) })
}

/// The last Wilder ADX value (`regimeCore.adxSeries` tail), computed in one
/// streaming pass with no allocations. The arithmetic and its order are the
/// series version's: smooth the raw +DM/−DM/TR with Wilder's accumulator, form
/// DX, then Wilder-smooth DX into ADX.
fn adx_last(candles: &[Kline], period: usize) -> Option<f64> {
    // `adxSeries` refuses a window shorter than 2·period + 1.
    if candles.len() < period * 2 + 1 {
        return None;
    }
    let p = period as f64;
    let mut acc_p = 0.0f64;
    let mut acc_m = 0.0f64;
    let mut acc_t = 0.0f64;
    let mut dx_count = 0usize;
    let mut dx_sum = 0.0f64;
    let mut adx = 0.0f64;
    let mut have_adx = false;

    for i in 1..candles.len() {
        let c = candles[i];
        let prev = candles[i - 1];
        let up = c.high - prev.high;
        let down = prev.low - c.low;
        let plus = if up > down && up > 0.0 { up } else { 0.0 };
        let minus = if down > up && down > 0.0 { down } else { 0.0 };
        let tr = (c.high - c.low)
            .max((c.high - prev.close).abs())
            .max((c.low - prev.close).abs());
        if i <= period {
            acc_p += plus;
            acc_m += minus;
            acc_t += tr;
        } else {
            acc_p = acc_p - acc_p / p + plus;
            acc_m = acc_m - acc_m / p + minus;
            acc_t = acc_t - acc_t / p + tr;
        }
        if i < period {
            continue;
        }
        let dx = if acc_t <= 0.0 {
            0.0
        } else {
            let di_p = (100.0 * acc_p) / acc_t;
            let di_m = (100.0 * acc_m) / acc_t;
            let sum = di_p + di_m;
            if sum > 0.0 { (100.0 * (di_p - di_m).abs()) / sum } else { 0.0 }
        };
        dx_count += 1;
        if dx_count <= period {
            dx_sum += dx;
            if dx_count == period {
                adx = dx_sum / p;
                have_adx = true;
            }
        } else {
            adx = (adx * (p - 1.0) + dx) / p;
        }
    }
    if have_adx { Some(adx) } else { None }
}

// ─── swingStructureCore ────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SwingKind {
    High,
    Low,
}

#[derive(Debug, Clone, Copy)]
struct SwingPoint {
    price: f64,
    kind: SwingKind,
    index: usize,
}

/// Fractal pivots: k candles each side must be lower (high) / higher (low).
fn find_swings(candles: &[Kline], k: usize) -> Vec<SwingPoint> {
    let mut swings = Vec::new();
    if candles.len() < 2 * k + 1 {
        return swings;
    }
    for i in k..candles.len() - k {
        let mut is_high = true;
        let mut is_low = true;
        for j in i - k..=i + k {
            if j == i {
                continue;
            }
            if candles[j].high >= candles[i].high {
                is_high = false;
            }
            if candles[j].low <= candles[i].low {
                is_low = false;
            }
        }
        if is_high {
            swings.push(SwingPoint { price: candles[i].high, kind: SwingKind::High, index: i });
        }
        if is_low {
            swings.push(SwingPoint { price: candles[i].low, kind: SwingKind::Low, index: i });
        }
    }
    swings
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SweepSide {
    Bearish,
    Bullish,
}

#[derive(Debug, Clone, Copy)]
struct StructureBreak {
    direction: SweepSide,
}

#[derive(Debug, Clone, Copy)]
struct StructureRead {
    last_break: Option<StructureBreak>,
}

/// `swingStructureCore.readStructure`, keeping the last structural break.
fn read_structure(candles: &[Kline]) -> Option<StructureRead> {
    const K: usize = 2;
    if candles.len() < (K + 1) * 2 + 4 {
        return None;
    }
    let swings = find_swings(candles, K);
    if swings.len() < 4 {
        return None;
    }
    let highs: Vec<SwingPoint> = swings.iter().copied().filter(|s| s.kind == SwingKind::High).collect();
    let lows: Vec<SwingPoint> = swings.iter().copied().filter(|s| s.kind == SwingKind::Low).collect();

    let mut last_break: Option<StructureBreak> = None;
    for (i, c) in candles.iter().enumerate().skip(2) {
        let last_high = highs.iter().rev().find(|s| s.index < i - 1);
        let last_low = lows.iter().rev().find(|s| s.index < i - 1);
        if let Some(last_high) = last_high {
            if c.close > last_high.price {
                last_break = Some(StructureBreak { direction: SweepSide::Bullish });
                continue;
            }
        }
        if let Some(last_low) = last_low {
            if c.close < last_low.price {
                last_break = Some(StructureBreak { direction: SweepSide::Bearish });
            }
        }
    }
    Some(StructureRead { last_break })
}

// ─── wyckoffCore ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WyckoffKind {
    Spring,
    Upthrust,
    Sos,
    Sow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Confidence {
    Low,
    Medium,
}

#[derive(Debug, Clone, Copy)]
struct WyckoffRange {
    top: f64,
    bottom: f64,
}

#[derive(Debug, Clone, Copy)]
struct WyckoffEvent {
    kind: WyckoffKind,
    time: f64,
    confidence: Confidence,
}

#[derive(Debug, Clone)]
struct WyckoffRead {
    range: Option<WyckoffRange>,
    events: Vec<WyckoffEvent>,
}

fn median_of(xs: &[f64]) -> f64 {
    if xs.is_empty() {
        return 0.0;
    }
    let mut s = xs.to_vec();
    s.sort_by(|a, b| a.total_cmp(b));
    let m = s.len() / 2;
    if s.len() % 2 == 1 {
        s[m]
    } else {
        (s[m - 1] + s[m]) / 2.0
    }
}

/// `wyckoffCore.readWyckoff`, keeping the range and events.
fn read_wyckoff(candles: &[Kline], atr: f64) -> Option<WyckoffRead> {
    // NaN-aware guard: NaN must fail the positivity check (TS parity).
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    if !(atr > 0.0) || candles.len() < 40 {
        return None;
    }
    let range_bars = 30usize;
    let max_width_atr = 3.0;
    let min_volume_ratio = 1.2;
    let sos_displacement_atr = 1.0;

    let completed = &candles[..candles.len() - 1];
    let window_end = completed.len().saturating_sub(1);
    let window_start = window_end.saturating_sub(range_bars);
    let window = &completed[window_start..window_end];
    if window.len() < 20 {
        return None;
    }
    let top = window.iter().map(|c| c.high).fold(f64::NEG_INFINITY, f64::max);
    let bottom = window.iter().map(|c| c.low).fold(f64::INFINITY, f64::min);
    let width_atr = (top - bottom) / atr;
    let median_volume = median_of(&window.iter().map(|c| c.volume).collect::<Vec<_>>());

    let range = if width_atr <= max_width_atr {
        Some(WyckoffRange { top, bottom })
    } else {
        None
    };

    let mut events: Vec<WyckoffEvent> = Vec::new();
    if let Some(range) = range {
        for c in completed {
            if c.time < window[0].time {
                continue;
            }
            let volume_ratio = if median_volume > 0.0 { c.volume / median_volume } else { 0.0 };
            if c.low < range.bottom && c.close > range.bottom {
                events.push(WyckoffEvent {
                    kind: WyckoffKind::Spring,
                    time: c.time,
                    confidence: if volume_ratio >= min_volume_ratio { Confidence::Medium } else { Confidence::Low },
                });
            }
            if c.high > range.top && c.close < range.top {
                events.push(WyckoffEvent {
                    kind: WyckoffKind::Upthrust,
                    time: c.time,
                    confidence: if volume_ratio >= min_volume_ratio { Confidence::Medium } else { Confidence::Low },
                });
            }
            if let Some(first_event) = events.first() {
                if c.time > first_event.time {
                    if c.close > range.top && (c.close - c.open) / atr >= sos_displacement_atr {
                        events.push(WyckoffEvent { kind: WyckoffKind::Sos, time: c.time, confidence: Confidence::Low });
                    }
                    if c.close < range.bottom && (c.open - c.close) / atr >= sos_displacement_atr {
                        events.push(WyckoffEvent { kind: WyckoffKind::Sow, time: c.time, confidence: Confidence::Low });
                    }
                }
            }
        }
    }

    Some(WyckoffRead { range, events: events[events.len().saturating_sub(6)..].to_vec() })
}

// ─── orderFlowCore ─────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FlowKind {
    Absorption,
    Exhaustion,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FlowSide {
    Buy,
    Sell,
}

#[derive(Debug, Clone, Copy)]
struct FlowEvent {
    time: f64,
    kind: FlowKind,
    side: FlowSide,
}

/// `orderFlowCore.candleDelta`: `null` when the taker-buy field is absent.
fn candle_delta(c: &Kline) -> Option<f64> {
    match c.taker_buy_volume {
        Some(v) if v.is_finite() && v >= 0.0 && c.volume >= 0.0 => Some(2.0 * v - c.volume),
        _ => None,
    }
}

/// `orderFlowCore.flowEvents`, keeping the events.
fn flow_events(candles: &[Kline], atr: f64, window: usize) -> Option<Vec<FlowEvent>> {
    let n = window.min(candles.len());
    if n < 10 {
        return None;
    }
    let mut all_deltas: Vec<f64> = Vec::with_capacity(candles.len());
    for c in candles {
        all_deltas.push(candle_delta(c)?);
    }
    let recent = &candles[candles.len() - n..];
    let recent_deltas = &all_deltas[all_deltas.len() - n..];
    let vols: Vec<f64> = recent.iter().map(|c| c.volume).collect();
    let mu = vols.iter().sum::<f64>() / vols.len() as f64;
    let sd = if vols.len() < 2 {
        0.0
    } else {
        (vols.iter().map(|v| (v - mu) * (v - mu)).sum::<f64>() / vols.len() as f64).sqrt()
    };
    if mu <= 0.0 || sd <= 0.0 {
        return None;
    }

    let mut events: Vec<FlowEvent> = Vec::new();
    for i in 0..n {
        let c = recent[i];
        // NaN-aware guard: NaN volume must be skipped (TS parity).
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if !(c.volume > 0.0) {
            continue;
        }
        let delta = recent_deltas[i];
        let z = (c.volume - mu) / sd;
        if z < 2.0 {
            continue;
        }
        let delta_share = delta.abs() / c.volume;
        let spread = c.high - c.low;
        if delta_share <= 0.1 {
            events.push(FlowEvent { time: c.time, kind: FlowKind::Exhaustion, side: if delta >= 0.0 { FlowSide::Buy } else { FlowSide::Sell } });
        } else if atr > 0.0 && spread <= 0.4 * atr {
            events.push(FlowEvent { time: c.time, kind: FlowKind::Absorption, side: if delta >= 0.0 { FlowSide::Buy } else { FlowSide::Sell } });
        }
    }
    Some(events[events.len().saturating_sub(6)..].to_vec())
}

// ─── vwapCore ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VwapSide {
    Above,
    Below,
}

#[derive(Debug, Clone, Copy)]
struct VwapPosition {
    side: VwapSide,
    bars_since_cross: Option<usize>,
}

/// `vwapCore.computeVwap` (the VWAP value the replay reads).
fn compute_vwap(candles: &[Kline]) -> Option<f64> {
    if candles.is_empty() {
        return None;
    }
    let mut pv = 0.0;
    let mut vol = 0.0;
    for c in candles {
        // NaN-aware guard: NaN volume must be skipped (TS parity).
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if !(c.volume > 0.0) {
            continue;
        }
        let typical = (c.high + c.low + c.close) / 3.0;
        pv += typical * c.volume;
        vol += c.volume;
    }
    if vol <= 0.0 {
        return None;
    }
    Some(pv / vol)
}

/// `vwapCore.vwapPosition`.
fn vwap_position(vwap: f64, candles: &[Kline], close: f64) -> Option<VwapPosition> {
    if candles.is_empty() {
        return None;
    }
    let side = if close >= vwap { VwapSide::Above } else { VwapSide::Below };
    let mut bars_since_cross = None;
    for i in (0..candles.len()).rev() {
        let was_above = candles[i].close >= vwap;
        if was_above != (side == VwapSide::Above) {
            bars_since_cross = Some(candles.len() - 1 - i);
            break;
        }
    }
    Some(VwapPosition { side, bars_since_cross })
}

// ─── zonesCore ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy)]
struct SrZone {
    top: f64,
    bottom: f64,
}

/// `zonesCore.readSrZones`, keeping the clustered zones.
fn read_sr_zones(candles: &[Kline], atr: f64) -> Option<Vec<SrZone>> {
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

// ─── smcStructure (the two detectors the replay uses) ─────────────────────

/// `smcStructure.detectEqualLevels`: the equal-high and equal-low pool
/// levels (the sweeps' bait).
fn detect_equal_levels(klines: &[Kline], lookback: usize, tol_pct: f64) -> (Vec<f64>, Vec<f64>) {
    let ks: &[Kline] = {
        let completed = &klines[..klines.len().saturating_sub(1)];
        let start = completed.len().saturating_sub(lookback);
        &completed[start..]
    };
    if ks.len() < 10 {
        return (Vec::new(), Vec::new());
    }

    let mut highs: Vec<(usize, f64)> = Vec::new();
    let mut lows: Vec<(usize, f64)> = Vec::new();
    for i in 2..ks.len() - 2 {
        let k = ks[i];
        let swing_high = k.high >= ks[i - 1].high
            && k.high >= ks[i - 2].high
            && k.high >= ks[i + 1].high
            && k.high >= ks[i + 2].high
            && (k.high > ks[i - 1].high || k.high > ks[i - 2].high)
            && (k.high > ks[i + 1].high || k.high > ks[i + 2].high);
        let swing_low = k.low <= ks[i - 1].low
            && k.low <= ks[i - 2].low
            && k.low <= ks[i + 1].low
            && k.low <= ks[i + 2].low
            && (k.low < ks[i - 1].low || k.low < ks[i - 2].low)
            && (k.low < ks[i + 1].low || k.low < ks[i + 2].low);
        if swing_high {
            highs.push((i, k.high));
        }
        if swing_low {
            lows.push((i, k.low));
        }
    }

    let pool = |extremes: &[(usize, f64)], kind: SwingKind| -> Vec<f64> {
        let mut out = Vec::new();
        let mut used = vec![false; extremes.len()];
        let band = tol_pct / 100.0;
        for a in 0..extremes.len() {
            if used[a] {
                continue;
            }
            let mut cluster = vec![extremes[a]];
            for b in a + 1..extremes.len() {
                if used[b] {
                    continue;
                }
                if (extremes[b].1 - extremes[a].1).abs() / extremes[a].1 <= band {
                    cluster.push(extremes[b]);
                    used[b] = true;
                }
            }
            if cluster.len() >= 2 {
                let level = match kind {
                    SwingKind::High => cluster.iter().map(|c| c.1).fold(f64::NEG_INFINITY, f64::max),
                    SwingKind::Low => cluster.iter().map(|c| c.1).fold(f64::INFINITY, f64::min),
                };
                out.push(level);
            }
        }
        out
    };

    (pool(&highs, SwingKind::High), pool(&lows, SwingKind::Low))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SweepStatus {
    Confirmed,
    Developing,
}

#[derive(Debug, Clone)]
struct SweepReversal {
    side: SweepSide,
    status: SweepStatus,
    sweep_index: usize,
    confirm_index: Option<usize>,
    reclaimed: bool,
}

struct SweepState {
    level: f64,
    extreme: f64,
    status: SweepStatus,
    sweep_index: usize,
    confirm_index: Option<usize>,
    reclaimed: bool,
    confirmation_level: f64,
}

/// `smcStructure.detectSweepReversals`: sweep → reclaim → structure break.
fn detect_sweep_reversals(klines: &[Kline], levels: &[f64], atr_override: Option<f64>) -> Vec<SweepReversal> {
    const STRUCTURE_LOOKBACK: usize = 3;
    const MIN_DISPLACEMENT_ATR: f64 = 0.2;
    const MAX_BARS_TO_CONFIRM: usize = 12;
    const SCAN_BARS: usize = 120;
    const MAX_READS: usize = 3;

    let ks = &klines[..klines.len().saturating_sub(1)];
    let cand_levels: Vec<f64> = levels.iter().copied().filter(|l| l.is_finite() && *l > 0.0).collect();
    if ks.len() < STRUCTURE_LOOKBACK + 2 || cand_levels.is_empty() {
        return Vec::new();
    }
    let atr = match atr_override {
        Some(a) if a.is_finite() => a,
        _ => atr14(klines),
    };
    if !atr.is_finite() || atr <= 0.0 {
        return Vec::new();
    }

    let min_body = MIN_DISPLACEMENT_ATR * atr;
    let from = STRUCTURE_LOOKBACK.max(ks.len().saturating_sub(SCAN_BARS));
    let mut out: Vec<SweepReversal> = Vec::new();

    for level_price in &cand_levels {
        let level_price = *level_price;
        for side in [SweepSide::Bearish, SweepSide::Bullish] {
            let mut state: Option<SweepState> = None;
            for i in from..ks.len() {
                let b = ks[i];
                if ![b.open, b.high, b.low, b.close].iter().all(|v| v.is_finite()) {
                    continue;
                }
                if state.is_none() {
                    let starts_from_level = match side {
                        SweepSide::Bearish => b.open <= level_price,
                        SweepSide::Bullish => b.open >= level_price,
                    };
                    if !starts_from_level {
                        continue;
                    }
                    let swept = match side {
                        SweepSide::Bearish => b.high >= level_price,
                        SweepSide::Bullish => b.low <= level_price,
                    };
                    if !swept {
                        continue;
                    }
                    let prior = &ks[i - STRUCTURE_LOOKBACK..i];
                    let conf = match side {
                        SweepSide::Bearish => prior.iter().map(|k| k.low).fold(f64::INFINITY, f64::min),
                        SweepSide::Bullish => prior.iter().map(|k| k.high).fold(f64::NEG_INFINITY, f64::max),
                    };
                    if !conf.is_finite() {
                        continue;
                    }
                    state = Some(SweepState {
                        level: level_price,
                        extreme: match side {
                            SweepSide::Bearish => b.high,
                            SweepSide::Bullish => b.low,
                        },
                        status: SweepStatus::Developing,
                        sweep_index: i,
                        confirm_index: None,
                        reclaimed: match side {
                            SweepSide::Bearish => b.close < level_price,
                            SweepSide::Bullish => b.close > level_price,
                        },
                        confirmation_level: conf,
                    });
                }

                let st = match state.as_mut() {
                    Some(st) => st,
                    None => continue,
                };
                st.extreme = match side {
                    SweepSide::Bearish => st.extreme.max(b.high),
                    SweepSide::Bullish => st.extreme.min(b.low),
                };
                st.reclaimed = st.reclaimed
                    || match side {
                        SweepSide::Bearish => b.close < st.level,
                        SweepSide::Bullish => b.close > st.level,
                    };
                let broke = match side {
                    SweepSide::Bearish => b.close < st.confirmation_level,
                    SweepSide::Bullish => b.close > st.confirmation_level,
                };
                let body = (b.close - b.open).abs();

                if st.reclaimed && broke && body >= min_body {
                    st.status = SweepStatus::Confirmed;
                    st.confirm_index = Some(i);
                    out.push(SweepReversal {
                        side,
                        status: st.status,
                        sweep_index: st.sweep_index,
                        confirm_index: st.confirm_index,
                        reclaimed: st.reclaimed,
                    });
                    state = None;
                    continue;
                }
                if i - st.sweep_index > MAX_BARS_TO_CONFIRM {
                    state = None;
                }
            }

            if let Some(st) = state {
                out.push(SweepReversal {
                    side,
                    status: st.status,
                    sweep_index: st.sweep_index,
                    confirm_index: st.confirm_index,
                    reclaimed: st.reclaimed,
                });
            }
        }
    }

    out.sort_by_key(|b| std::cmp::Reverse(b.sweep_index));
    out.truncate(MAX_READS.max(1));
    out
}

/// `smcStructure.atr14`: Wilder ATR over completed candles, 0 during warm-up.
fn atr14(klines: &[Kline]) -> f64 {
    let ks = &klines[..klines.len().saturating_sub(1)];
    if ks.len() <= 14 {
        return 0.0;
    }
    current_atr(ks, 14).filter(|v| v.is_finite()).unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::time::{Duration, Instant};

    const FIXTURE: &str = include_str!("../tests/fixtures/market_replay.json");
    const BAR: f64 = 300_000.0;

    fn fixture() -> Value {
        serde_json::from_str(FIXTURE).expect("market_replay.json parses")
    }

    fn case<'a>(root: &'a Value, name: &str) -> &'a Value {
        root["cases"]
            .as_array()
            .expect("cases array")
            .iter()
            .find(|c| c["name"] == name)
            .unwrap_or_else(|| panic!("fixture case {name} missing"))
    }

    fn kline(time: f64, open: f64, high: f64, low: f64, close: f64, volume: f64) -> Kline {
        Kline::new(time, open, high, low, close, volume)
    }

    /// `scripts/export-rust-parity-fixtures.ts` replay tape (60 bars).
    fn replay_bars() -> Vec<Kline> {
        (0..60)
            .map(|i| {
                let t = i as f64 * BAR;
                match i {
                    39 => kline(t, 98.0, 99.0, 93.0, 94.0, 10.0),
                    40 => kline(t, 94.0, 97.0, 93.5, 96.0, 10.0),
                    41 => kline(t, 96.0, 120.0, 80.0, 115.0, 10.0),
                    _ => kline(t, 100.0, 101.0, 95.0, 100.0, 10.0),
                }
            })
            .collect()
    }

    fn replay_input() -> SetupReplayInput {
        SetupReplayInput {
            symbol: "BTCUSDT".to_string(),
            interval: "5m".to_string(),
            setup: "trend_pullback".to_string(),
            direction: Some(ReplayDirection::Long),
            lookback_bars: None,
            stop_atr_mult: Some(1.5),
            target_r: Some(2.0),
            max_hold_bars: None,
        }
    }

    fn assert_replay_fixture(case_name: &str, candles: &[Kline], input: &SetupReplayInput) {
        let root = fixture();
        let exp = &case(&root, case_name)["expected"];
        match run_setup_replay(candles, input) {
            SetupReplayResult::Success(s) => {
                assert!(exp["ok"].as_bool().unwrap(), "{case_name}");
                assert_eq!(s.setup.as_str(), exp["setup"].as_str().unwrap(), "{case_name}");
                assert_eq!(s.symbol, exp["symbol"].as_str().unwrap());
                assert_eq!(s.interval, exp["interval"].as_str().unwrap());
                assert_eq!(s.direction.as_str(), exp["direction"].as_str().unwrap());
                assert_eq!(s.bars_scanned as u64, exp["barsScanned"].as_u64().unwrap());
                assert_eq!(s.sample_count as u64, exp["sampleCount"].as_u64().unwrap());
                assert_eq!(s.wins as u64, exp["wins"].as_u64().unwrap());
                assert_eq!(s.losses as u64, exp["losses"].as_u64().unwrap());
                assert_eq!(s.target_hits as u64, exp["targetHits"].as_u64().unwrap());
                assert_eq!(s.stop_hits as u64, exp["stopHits"].as_u64().unwrap());
                assert_eq!(s.timeouts as u64, exp["timeouts"].as_u64().unwrap());
                assert_eq!(s.win_rate, exp["winRate"].as_f64());
                match &s.wilson95_ci {
                    None => assert!(exp["wilson95Ci"].is_null()),
                    Some(ci) => {
                        assert_eq!(ci.low, exp["wilson95Ci"]["low"].as_f64().unwrap());
                        assert_eq!(ci.high, exp["wilson95Ci"]["high"].as_f64().unwrap());
                    }
                }
                assert_eq!(s.gross_expectancy_r, exp["grossExpectancyR"].as_f64());
                assert_eq!(s.net_expectancy_r, exp["netExpectancyR"].as_f64());
                assert_eq!(s.round_trip_fee_rate, exp["roundTripFeeRate"].as_f64().unwrap());
                assert_eq!(s.median_mfe_r, exp["medianMfeR"].as_f64());
                assert_eq!(s.median_mae_r, exp["medianMaeR"].as_f64());
                assert_eq!(s.avg_bars_to_resolve, exp["avgBarsToResolve"].as_f64());
                assert_eq!(s.sufficient_sample, exp["sufficientSample"].as_bool().unwrap());
                assert_eq!(s.warning.as_deref(), exp["warning"].as_str());
                assert_eq!(s.recent_occurrences.len(), exp["recentOccurrences"].as_array().unwrap().len());
            }
            SetupReplayResult::Error(e) => panic!("{case_name}: unexpected error {e:?}"),
        }
    }

    fn klines_from(value: &Value) -> Vec<Kline> {
        value
            .as_array()
            .expect("candles array")
            .iter()
            .map(|c| Kline {
                time: c["time"].as_f64().unwrap(),
                open: c["open"].as_f64().unwrap(),
                high: c["high"].as_f64().unwrap(),
                low: c["low"].as_f64().unwrap(),
                close: c["close"].as_f64().unwrap(),
                volume: c["volume"].as_f64().unwrap_or(0.0),
                taker_buy_volume: c["takerBuyVolume"].as_f64(),
            })
            .collect()
    }

    fn input_from(value: &Value) -> SetupReplayInput {
        SetupReplayInput {
            symbol: value["symbol"].as_str().unwrap().to_owned(),
            interval: value["interval"].as_str().unwrap().to_owned(),
            setup: value["setup"].as_str().unwrap().to_owned(),
            direction: match value["direction"].as_str() {
                Some("Long") => Some(ReplayDirection::Long),
                Some("Short") => Some(ReplayDirection::Short),
                Some(_) => Some(ReplayDirection::Both),
                None => None,
            },
            lookback_bars: value["lookbackBars"].as_f64(),
            stop_atr_mult: value["stopAtrMult"].as_f64(),
            target_r: value["targetR"].as_f64(),
            max_hold_bars: value["maxHoldBars"].as_f64(),
        }
    }

    /// The seeded 500-bar tape: both setups find REAL samples (wins AND
    /// losses), the Rust read matches TypeScript to the digit, and a 500-bar
    /// replay stays well inside the desk's 250 ms budget.
    #[test]
    fn replay_sample_cases_have_real_wins_and_losses() {
        let root = fixture();
        for setup in ["trend_pullback", "sweep_structure_shift"] {
            let name = format!("replay-sample-{setup}");
            let case = case(&root, &name);
            let candles = klines_from(&case["input"]["candles"]);
            assert_eq!(candles.len(), 500);
            let input = input_from(&case["input"]["replay"]);
            assert_replay_fixture(&name, &candles, &input);
            let exp = &case["expected"];
            assert!(exp["sampleCount"].as_u64().unwrap() >= 5, "{name}: {}", exp["sampleCount"]);
            assert!(exp["wins"].as_u64().unwrap() > 0, "{name} has no win");
            assert!(exp["losses"].as_u64().unwrap() > 0, "{name} has no loss");

            let started = std::time::Instant::now();
            let _ = run_setup_replay(&candles, &input);
            let elapsed = started.elapsed();
            println!("{name}: 500-bar replay in {:.3} ms", elapsed.as_secs_f64() * 1000.0);
            assert!(elapsed.as_millis() < 250, "{name}: {elapsed:?}");
        }
    }

    #[test]
    fn replay_fixture_cases() {
        assert_replay_fixture("replay-stop-first", &replay_bars(), &replay_input());

        // The lookahead variant: every bar from 42 on is replaced.
        let replaced: Vec<Kline> = replay_bars()
            .iter()
            .enumerate()
            .map(|(i, b)| if i >= 42 { kline(i as f64 * BAR, 500.0, 900.0, 10.0, 800.0, 10.0) } else { *b })
            .collect();
        assert_replay_fixture("replay-lookahead", &replaced, &replay_input());

        // Unknown setup.
        let root = fixture();
        let exp = &case(&root, "replay-unknown-setup")["expected"];
        let input = SetupReplayInput { setup: "magic_unicorn".to_string(), ..replay_input() };
        match run_setup_replay(&replay_bars(), &input) {
            SetupReplayResult::Error(e) => {
                assert_eq!(e.error, ReplayErrorKind::UnknownSetup);
                assert!(!exp["ok"].as_bool().unwrap());
                assert_eq!(e.message, exp["message"].as_str().unwrap());
                let supported: Vec<&str> = exp["supportedSetups"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
                assert_eq!(e.supported_setups.as_deref(), Some(supported.as_slice()));
            }
            SetupReplayResult::Success(_) => panic!("magic_unicorn must be refused"),
        }

        // Insufficient candles (39).
        let root = fixture();
        let exp = &case(&root, "replay-insufficient")["expected"];
        match run_setup_replay(&replay_bars()[..39], &replay_input()) {
            SetupReplayResult::Error(e) => {
                assert_eq!(e.error, ReplayErrorKind::InsufficientCandles);
                assert_eq!(e.message, exp["message"].as_str().unwrap());
                assert!(e.supported_setups.is_none());
            }
            SetupReplayResult::Success(_) => panic!("39 candles must be refused"),
        }
    }

    /// A tape whose only turtle-soup trigger is a short at bar 25, followed by
    /// an entry bar that spans BOTH the stop and the target.
    fn stop_first_tape() -> Vec<Kline> {
        (0..40)
            .map(|i| {
                let t = i as f64 * BAR;
                match i {
                    24 => kline(t, 100.0, 111.0, 99.5, 110.0, 10.0),
                    25 => kline(t, 110.0, 111.0, 98.0, 99.0, 10.0),
                    26 => kline(t, 100.0, 105.0, 90.0, 95.0, 10.0),
                    _ => kline(t, 100.0, 100.5, 99.5, 100.0, 10.0),
                }
            })
            .collect()
    }

    #[test]
    fn stop_wins_the_intrabar_tie() {
        let input = SetupReplayInput {
            setup: "turtle_soup".to_string(),
            direction: Some(ReplayDirection::Both),
            ..replay_input()
        };
        let result = run_setup_replay(&stop_first_tape(), &input);
        let s = result.success().expect("the turtle soup triggers");
        assert!(s.sample_count >= 1);
        let o = &s.recent_occurrences[0];
        assert_eq!(o.direction, TradeSide::Short);
        assert_eq!(o.exit_reason, ExitReason::Stop);
        assert_eq!(o.gross_r, -1.0);
        assert_eq!(o.mae_r, 1.0);
        assert_eq!(o.bars_held, 1);
    }

    /// Deterministic wavy tape with taker-buy volume on every candle.
    fn wavy(n: usize) -> Vec<Kline> {
        (0..n)
            .map(|i| {
                let i = i as f64;
                let close = 100.0 + (i / 7.0).sin() * 3.0 + (i / 2.3).sin() * 0.8;
                let open = 100.0 + ((i - 1.0) / 7.0).sin() * 3.0 + ((i - 1.0) / 2.3).sin() * 0.8;
                let volume = 10.0 + (i % 5.0);
                let mut c = kline(i * BAR, open, open.max(close) + 0.6, open.min(close) - 0.6, close, volume);
                c.taker_buy_volume = Some(volume * 0.55);
                c
            })
            .collect()
    }

    #[test]
    fn every_setup_runs_and_trades_never_overlap() {
        let candles = wavy(400);
        for setup in ReplaySetupName::ALL {
            let input = SetupReplayInput {
                setup: setup.as_str().to_string(),
                direction: Some(ReplayDirection::Both),
                ..replay_input()
            };
            let result = run_setup_replay(&candles, &input);
            let s = result.success().unwrap_or_else(|| panic!("{setup:?} must return a success read"));
            assert_eq!(s.setup, setup);
            assert_eq!(s.bars_scanned, 400);
            for pair in s.recent_occurrences.windows(2) {
                let previous_exit = pair[0].entry_time + (pair[0].bars_held as f64 - 1.0) * BAR;
                assert!(
                    pair[1].trigger_time > previous_exit,
                    "{setup:?}: trades overlap ({} then {})",
                    pair[0].trigger_time,
                    pair[1].trigger_time
                );
            }
            for o in &s.recent_occurrences {
                assert_eq!(o.entry_time, o.trigger_time + BAR);
                assert!(o.entry > 0.0 && o.stop > 0.0 && o.target > 0.0);
                assert!(o.bars_held >= 1);
            }
            assert_eq!(s.wins + s.losses, s.sample_count);
            assert_eq!(s.target_hits + s.stop_hits + s.timeouts, s.sample_count);
        }
    }

    #[test]
    fn later_bars_cannot_rewrite_a_closed_trade() {
        let candles = stop_first_tape();
        let input = SetupReplayInput {
            setup: "turtle_soup".to_string(),
            direction: Some(ReplayDirection::Both),
            ..replay_input()
        };
        let first = match run_setup_replay(&candles, &input) {
            SetupReplayResult::Success(s) => s,
            SetupReplayResult::Error(e) => panic!("{e:?}"),
        };
        let o = first.recent_occurrences.first().expect("the tape triggers at least one trade");
        let entry_idx = ((o.entry_time - candles[0].time) / BAR).round() as usize;
        let exit_idx = entry_idx + o.bars_held - 1;

        // Replace every bar after the exit with a violent one.
        let mut mutated = candles.clone();
        for (i, c) in mutated.iter_mut().enumerate().skip(exit_idx + 1) {
            *c = kline(i as f64 * BAR, 500.0, 900.0, 10.0, 800.0, 10.0);
        }
        let second = match run_setup_replay(&mutated, &input) {
            SetupReplayResult::Success(s) => s,
            SetupReplayResult::Error(e) => panic!("{e:?}"),
        };
        assert_eq!(first.recent_occurrences[0], second.recent_occurrences[0]);
    }

    /// Budget: 500 bars in under 5 ms on a release build. The replay does
    /// bounded work per bar (a ≤130-bar causal prefix, a ≤48-bar exit scan, and
    /// an O(n) regime read over ≤120 bars), so 5 ms is generous headroom on a
    /// modern machine; it only catches an accidental O(n²) or a lookahead that
    /// rescans the whole tape. A debug build is unoptimised by orders of
    /// magnitude, so it gets a sanity ceiling instead of the release budget.
    #[test]
    fn benchmark_500_bars() {
        let candles = wavy(500);
        let input = SetupReplayInput { setup: "trend_pullback".to_string(), ..replay_input() };
        // Best of five: a shared machine can deschedule any single run.
        let mut best = Duration::MAX;
        for _ in 0..5 {
            let start = Instant::now();
            let result = run_setup_replay(&candles, &input);
            let elapsed = start.elapsed();
            assert!(result.is_ok());
            if elapsed < best {
                best = elapsed;
            }
        }
        let budget = if cfg!(debug_assertions) {
            Duration::from_millis(1000)
        } else {
            Duration::from_millis(5)
        };
        assert!(best < budget, "500-bar replay took {best:?} (budget {budget:?})");
    }
}
