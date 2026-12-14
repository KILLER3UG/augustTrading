//! Port of the TypeScript signals core: the deterministic signal resolver,
//! the accuracy fold and the fixed-rule baseline lane.
//!
//! Source modules: `src/services/signals/signalResolver.ts`,
//! `src/services/signals/signalAccuracy.ts` and
//! `src/services/signals/baselineLane.ts`.
//!
//! A signal is settled by walking closed candles after its emission: the first
//! bar touching `entry` opens the position, the first bar after that touching
//! `stop` or `target` decides, a bar touching both is drilled into 1m bars and
//! settled stop-first when the order cannot be proven. Fees are charged only on
//! a filled outcome, through the same one cost model as the TS.

use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// The coarse resolution bar.
pub const SIGNAL_BAR_MS: i64 = 5 * 60_000;
/// The drill bar used only to order a coarse bar that contains both levels.
pub const SIGNAL_DRILL_BAR_MS: i64 = 60_000;

/// Taker fee per side, in basis points (the owner-approved tier).
pub const FEE_TAKER_BPS: f64 = 5.0;
/// Slippage is not modelled; zero is a label, not a claim.
pub const SLIPPAGE_BPS: f64 = 0.0;

/// The fixed baseline rule: 5m close crosses above SMA20, long at that close.
pub const BASELINE_RULE: &str =
    "5m close crosses above SMA20 → long at that close · stop −1% · target +2% · 4h";
pub const BASELINE_STOP_PCT: f64 = 0.01;
pub const BASELINE_REWARD_PCT: f64 = 0.02;
/// 4 hours of 5m bars.
pub const BASELINE_HORIZON_BARS: i64 = 48;
const SMA_PERIOD: usize = 20;
/// Shortest tape the lane will read: warmup plus a handful of live samples.
const MIN_TAPE_BARS: usize = SMA_PERIOD + 40;

/// Below this many paired calls `compare_to_rule` draws no interval.
pub const MIN_RULE_PAIRS: usize = 20;

/// One closed candle.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct SignalCandle {
    /// Open time, ms.
    pub time: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    /// Base-asset volume when the venue supplied it; the resolver never reads it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume: Option<f64>,
}

/// A signal's direction.
///
/// The TypeScript checks are `direction === 'long'` (price tests and bracket
/// validation) and `direction === 'short'` (bracket validation only), so any
/// other string takes the short price branch but skips direction validation.
/// `Other` preserves exactly that behaviour at the wire boundary.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignalDirection {
    Long,
    Short,
    Other,
}

impl SignalDirection {
    pub fn is_long(self) -> bool {
        matches!(self, Self::Long)
    }

    pub fn is_short(self) -> bool {
        matches!(self, Self::Short)
    }
}

impl<'de> Deserialize<'de> for SignalDirection {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Ok(match raw.as_str() {
            "long" => Self::Long,
            "short" => Self::Short,
            _ => Self::Other,
        })
    }
}

impl Serialize for SignalDirection {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(match self {
            Self::Long => "long",
            Self::Short => "short",
            Self::Other => "other",
        })
    }
}

/// The three bracket prices.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct SignalLevels {
    pub entry: f64,
    pub stop: f64,
    pub target: f64,
}

/// The part of a signal the resolver needs.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalBracket {
    pub direction: SignalDirection,
    pub entry: f64,
    pub stop: f64,
    pub target: f64,
    pub emitted_at: i64,
    pub expires_at: i64,
}

impl SignalBracket {
    pub fn levels(&self) -> SignalLevels {
        SignalLevels { entry: self.entry, stop: self.stop, target: self.target }
    }
}

/// Where a signal stands. There is no `ambiguous` status: an unknowable bar
/// order resolves stop-first and carries `ambiguous: true`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignalStatus {
    Open,
    Won,
    Lost,
    Expired,
    NeverTriggered,
}

/// A terminal resolution status (everything but `open`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResolvedStatus {
    Won,
    Lost,
    Expired,
    NeverTriggered,
}

/// Which series ordered the decision.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResolvePath {
    #[serde(rename = "bar")]
    Bar,
    #[serde(rename = "1m")]
    OneMinute,
}

/// The deterministic settlement of one signal.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolutionDraft {
    pub status: ResolvedStatus,
    pub gross_r: f64,
    pub fee_r: f64,
    pub outcome_r: f64,
    pub used_bar_times: Vec<i64>,
    pub path: ResolvePath,
    pub ambiguous: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub triggered_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_price: Option<f64>,
    /// The exit bar opened beyond the stop, so the fill is the open.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gap_adjusted: Option<bool>,
    /// Signed R from the trigger bar's open to the assumed entry fill.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry_open_r: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_open_r: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mfe_r: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mae_r: Option<f64>,
}

/// The same bracket geometry entered at every bar of the same tape.
///
/// Every field is optional because a stored resolution may carry only part of
/// the object (the rule fields are added by the baseline lane); `base_rate_for`
/// fills the first five.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalBaseRate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub samples: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hit_rate: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub horizon_bars: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub risk_pct: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reward_pct: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_hit_rate: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_fills: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_expectancy_r: Option<f64>,
}

/// The stored-resolution view `compare_to_rule` reads.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalRowResolution {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome_r: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<SignalBaseRate>,
}

/// One folded signal row.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalRow {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<SignalStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<SignalRowResolution>,
}

/// A confidence interval on a proportion or a mean difference.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct ConfidenceInterval {
    pub low: f64,
    pub high: f64,
}

/// The paired "does the desk beat a rule" verdict.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleVerdict {
    Thin,
    BeatsRule,
    LosesToRule,
    CannotTell,
}

/// The result of `compare_to_rule`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VsRuleVerdict {
    pub n: usize,
    pub model_r: Option<f64>,
    pub rule_r: Option<f64>,
    pub diff_r: Option<f64>,
    pub ci: Option<ConfidenceInterval>,
    pub verdict: RuleVerdict,
}

/// The baseline lane's headline numbers.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaselineLane {
    pub rule: String,
    pub signals: usize,
    pub fills: usize,
    pub hit_rate: Option<f64>,
    pub expectancy_r: Option<f64>,
}

/// `resolve_long_lane` also returns each fill's net R, in entry order.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LongLane {
    pub rule: String,
    pub signals: usize,
    pub fills: usize,
    pub hit_rate: Option<f64>,
    pub expectancy_r: Option<f64>,
    pub outcome_rs: Vec<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SignalSide {
    Stop,
    Target,
    Both,
    None,
}

#[derive(Clone, Copy, Debug)]
struct StopExit {
    gap: bool,
    exit_price: f64,
    gross_r: f64,
}

/// Why a bracket is unusable, or `None` when it is valid.
pub fn bracket_error(levels: &SignalLevels, direction: SignalDirection) -> Option<&'static str> {
    let prices = [levels.entry, levels.stop, levels.target];
    if !prices.iter().all(|v| v.is_finite() && *v > 0.0) {
        return Some("entry, stop and target must be positive prices");
    }
    if levels.entry == levels.stop {
        return Some("entry and stop are the same price — there is no risk distance");
    }
    if levels.entry == levels.target {
        return Some("entry and target are the same price — there is no reward distance");
    }
    if direction.is_long() && !(levels.stop < levels.entry && levels.entry < levels.target) {
        return Some("a long needs stop < entry < target");
    }
    if direction.is_short() && !(levels.target < levels.entry && levels.entry < levels.stop) {
        return Some("a short needs target < entry < stop");
    }
    None
}

/// The risk distance in price units.
pub fn risk_per_unit(levels: &SignalLevels) -> f64 {
    (levels.entry - levels.stop).abs()
}

/// The plan's stop distance as a percent of price; `0` when unmeasurable.
pub fn stop_distance_percent(entry: f64, stop_loss: f64) -> f64 {
    if !entry.is_finite() || !stop_loss.is_finite() || entry <= 0.0 || stop_loss <= 0.0 {
        return 0.0;
    }
    ((entry - stop_loss).abs() / entry) * 100.0
}

/// JS `Math.round`: halves round toward +∞ (so `-0.5` is `-0`).
fn js_round(v: f64) -> f64 {
    if !v.is_finite() {
        return v;
    }
    (v + 0.5).floor()
}

fn round4(v: f64) -> f64 {
    js_round(v * 10_000.0) / 10_000.0
}

fn round6(v: f64) -> f64 {
    js_round(v * 1_000_000.0) / 1_000_000.0
}

/// Round-trip cost in R at this entry/stop through the one cost model.
/// A plan whose risk distance is not measurable costs nothing here.
#[allow(clippy::neg_cmp_op_on_partial_ord)] // NaN-aware guard: NaN risk distance is "not measurable".
pub fn signal_round_trip_cost_r(levels: &SignalLevels) -> f64 {
    if !(risk_per_unit(levels) > 0.0) {
        return 0.0;
    }
    let pct = stop_distance_percent(levels.entry, levels.stop);
    if !pct.is_finite() || pct <= 0.0 {
        return 0.0;
    }
    let cost_fraction = (FEE_TAKER_BPS * 2.0 + SLIPPAGE_BPS) / 10_000.0;
    round4(cost_fraction / (pct / 100.0))
}

fn touches(candle: &SignalCandle, direction: SignalDirection, price: f64) -> bool {
    if direction.is_long() {
        candle.low <= price
    } else {
        candle.high >= price
    }
}

/// A long target is above (high reaches it), a short target below (low reaches
/// it) — the mirror of `touches`, which is the entry/stop rule.
fn touches_target(candle: &SignalCandle, direction: SignalDirection, price: f64) -> bool {
    if direction.is_long() {
        candle.high >= price
    } else {
        candle.low <= price
    }
}

fn side_of(candle: &SignalCandle, direction: SignalDirection, levels: &SignalLevels) -> SignalSide {
    let stop = touches(candle, direction, levels.stop);
    let target = touches_target(candle, direction, levels.target);
    if stop && target {
        SignalSide::Both
    } else if stop {
        SignalSide::Stop
    } else if target {
        SignalSide::Target
    } else {
        SignalSide::None
    }
}

/// The 1m bars inside a coarse bar, complete enough to trust. Missing minutes
/// make the ordering unknowable, which is an ambiguity, never a pass.
fn drill_for(bar: &SignalCandle, drill: &[SignalCandle]) -> Option<Vec<SignalCandle>> {
    let want = SIGNAL_BAR_MS / SIGNAL_DRILL_BAR_MS;
    let end = bar.time.saturating_add(SIGNAL_BAR_MS);
    let inside: Vec<SignalCandle> =
        drill.iter().copied().filter(|c| c.time >= bar.time && c.time < end).collect();
    if inside.len() as i64 != want {
        return None;
    }
    for pair in inside.windows(2) {
        if pair[1].time - pair[0].time != SIGNAL_DRILL_BAR_MS {
            return None;
        }
    }
    Some(inside)
}

/// The fill price and signed R of a stop-side exit on `bar`.
///
/// With `apply_gap`, a bar that opened beyond the stop fills at the open: the
/// stop was already breached at the bar's first tick. Without it (the trigger
/// bar's birth-tick convention) the fill is the stop price, exactly -1R.
fn stop_exit(
    bar: &SignalCandle,
    direction: SignalDirection,
    levels: &SignalLevels,
    risk: f64,
    apply_gap: bool,
) -> StopExit {
    let gap = apply_gap
        && if direction.is_long() {
            bar.open < levels.stop
        } else {
            bar.open > levels.stop
        };
    let exit_price = if gap { bar.open } else { levels.stop };
    let gross_r = if direction.is_long() {
        (exit_price - levels.entry) / risk
    } else {
        (levels.entry - exit_price) / risk
    };
    StopExit { gap, exit_price, gross_r }
}

#[allow(clippy::too_many_arguments)]
fn record_bar(
    bar: &SignalCandle,
    is_long: bool,
    entry: f64,
    risk: f64,
    target_r: f64,
    cap_win: bool,
    cap_loss: bool,
    mfe: &mut f64,
    mae: &mut f64,
) {
    let (fav_price, adv_price) = if is_long { (bar.high, bar.low) } else { (bar.low, bar.high) };
    let r_of = |price: f64| {
        if is_long {
            (price - entry) / risk
        } else {
            (entry - price) / risk
        }
    };
    let mut fav_r = r_of(fav_price);
    let mut adv_r = r_of(adv_price);
    if cap_win {
        fav_r = fav_r.min(target_r);
    }
    if cap_loss {
        adv_r = adv_r.max(-1.0);
    }
    if fav_r > *mfe {
        *mfe = fav_r;
    }
    if adv_r < *mae {
        *mae = adv_r;
    }
}

struct ExcursionArgs<'a> {
    bars: &'a [SignalCandle],
    trigger_index: usize,
    exit_index: usize,
    direction: SignalDirection,
    levels: SignalLevels,
    risk: f64,
    status: ResolvedStatus,
    exit_gross_r: f64,
    ambiguous: bool,
    gap_adjusted: bool,
    drill_minutes_up_to_exit: Option<&'a [SignalCandle]>,
}

/// Peak favorable (>= 0) and adverse (<= 0) excursion over the held window.
fn compute_excursion_r(args: ExcursionArgs<'_>) -> (f64, f64) {
    let ExcursionArgs {
        bars,
        trigger_index,
        exit_index,
        direction,
        levels,
        risk,
        status,
        exit_gross_r,
        ambiguous,
        gap_adjusted,
        drill_minutes_up_to_exit,
    } = args;
    let is_long = direction.is_long();
    let target_r = (levels.target - levels.entry).abs() / risk;
    let mut mfe = 0.0_f64;
    let mut mae = 0.0_f64;

    for bar in bars.iter().take(exit_index).skip(trigger_index) {
        record_bar(bar, is_long, levels.entry, risk, target_r, false, false, &mut mfe, &mut mae);
    }

    if let Some(exit_bar) = bars.get(exit_index) {
        if gap_adjusted {
            if exit_gross_r < mae {
                mae = exit_gross_r;
            }
        } else if ambiguous {
            mae = mae.min(-1.0);
        } else if let Some(minutes) = drill_minutes_up_to_exit.filter(|m| !m.is_empty()) {
            for (k, minute) in minutes.iter().enumerate() {
                let is_last = k == minutes.len() - 1;
                record_bar(
                    minute,
                    is_long,
                    levels.entry,
                    risk,
                    target_r,
                    is_last && status == ResolvedStatus::Won,
                    is_last && status == ResolvedStatus::Lost,
                    &mut mfe,
                    &mut mae,
                );
            }
            if status == ResolvedStatus::Won {
                mfe = mfe.max(target_r);
            }
            if status == ResolvedStatus::Lost {
                mae = mae.min(exit_gross_r);
            }
        } else if status == ResolvedStatus::Won {
            record_bar(exit_bar, is_long, levels.entry, risk, target_r, true, false, &mut mfe, &mut mae);
            mfe = mfe.max(target_r);
        } else if status == ResolvedStatus::Lost {
            record_bar(exit_bar, is_long, levels.entry, risk, target_r, false, true, &mut mfe, &mut mae);
            mae = mae.min(exit_gross_r);
        } else {
            record_bar(exit_bar, is_long, levels.entry, risk, target_r, false, false, &mut mfe, &mut mae);
        }
    }

    (round6(mfe.max(0.0)), round6(mae.min(0.0)))
}

fn entry_open_r(direction: SignalDirection, open: f64, entry: f64, risk: f64) -> f64 {
    if direction.is_long() {
        (open - entry) / risk
    } else {
        (entry - open) / risk
    }
}

/// Settle one signal, or return `None` while it is still open.
///
/// `coarse` and `drill` are ascending, CLOSED candles; `now` is the wall-clock
/// bound the caller would have used for `Date.now()`.
pub fn resolve_signal(
    signal: &SignalBracket,
    coarse: &[SignalCandle],
    drill: &[SignalCandle],
    now: i64,
) -> Option<ResolutionDraft> {
    let levels = signal.levels();
    if bracket_error(&levels, signal.direction).is_some() {
        return None;
    }
    let window_end = signal.expires_at.min(now);
    let bars: Vec<SignalCandle> = coarse
        .iter()
        .copied()
        .filter(|c| {
            c.time >= signal.emitted_at
                && c.time.saturating_add(SIGNAL_BAR_MS) <= window_end
                && c.high.is_finite()
                && c.low.is_finite()
                && c.close.is_finite()
        })
        .collect();
    if bars.is_empty() {
        return if now >= signal.expires_at {
            Some(ResolutionDraft {
                status: ResolvedStatus::NeverTriggered,
                gross_r: 0.0,
                fee_r: 0.0,
                outcome_r: 0.0,
                used_bar_times: Vec::new(),
                path: ResolvePath::Bar,
                ambiguous: false,
                triggered_at: None,
                exit_at: None,
                exit_price: None,
                gap_adjusted: None,
                entry_open_r: None,
                exit_open_r: None,
                mfe_r: None,
                mae_r: None,
            })
        } else {
            None
        };
    }

    let fee_r = signal_round_trip_cost_r(&levels);
    let risk = risk_per_unit(&levels);
    let Some(trigger_index) = bars.iter().position(|c| touches(c, signal.direction, levels.entry)) else {
        if now < signal.expires_at {
            return None;
        }
        return Some(ResolutionDraft {
            status: ResolvedStatus::NeverTriggered,
            gross_r: 0.0,
            fee_r: 0.0,
            outcome_r: 0.0,
            used_bar_times: bars.iter().map(|c| c.time).collect(),
            path: ResolvePath::Bar,
            ambiguous: false,
            triggered_at: None,
            exit_at: None,
            exit_price: None,
            gap_adjusted: None,
            entry_open_r: None,
            exit_open_r: None,
            mfe_r: None,
            mae_r: None,
        });
    };

    let trigger = bars[trigger_index];
    let entry_open = entry_open_r(signal.direction, trigger.open, signal.entry, risk);

    for i in trigger_index..bars.len() {
        let bar = bars[i];
        let side = side_of(&bar, signal.direction, &levels);
        if side == SignalSide::None {
            continue;
        }
        let used_bar_times: Vec<i64> = bars[trigger_index..=i].iter().map(|c| c.time).collect();

        if side != SignalSide::Both {
            let win = side == SignalSide::Target;
            let se = if win {
                StopExit {
                    gap: false,
                    exit_price: signal.target,
                    gross_r: (signal.target - signal.entry).abs() / risk,
                }
            } else {
                // The gap rule applies only AFTER the position exists; the
                // trigger bar keeps the stop-price birth-tick convention.
                stop_exit(&bar, signal.direction, &levels, risk, i > trigger_index)
            };
            let status = if win { ResolvedStatus::Won } else { ResolvedStatus::Lost };
            let (mfe_r, mae_r) = compute_excursion_r(ExcursionArgs {
                bars: &bars,
                trigger_index,
                exit_index: i,
                direction: signal.direction,
                levels,
                risk,
                status,
                exit_gross_r: se.gross_r,
                ambiguous: false,
                gap_adjusted: se.gap,
                drill_minutes_up_to_exit: None,
            });
            return Some(ResolutionDraft {
                status,
                gross_r: se.gross_r,
                fee_r,
                outcome_r: se.gross_r - fee_r,
                used_bar_times,
                path: ResolvePath::Bar,
                ambiguous: false,
                triggered_at: Some(trigger.time),
                exit_at: Some(bar.time),
                exit_price: Some(se.exit_price),
                gap_adjusted: se.gap.then_some(true),
                entry_open_r: Some(entry_open),
                exit_open_r: Some(entry_open_r(signal.direction, bar.open, signal.entry, risk)),
                mfe_r: Some(mfe_r),
                mae_r: Some(mae_r),
            });
        }

        // A post-trigger bar that OPENED beyond the stop ordered itself at its
        // first tick: the stop fired before anything later in the bar. Drill or
        // not, that is a deterministic stop at the gap open.
        if i > trigger_index {
            let se = stop_exit(&bar, signal.direction, &levels, risk, true);
            if se.gap {
                let (mfe_r, mae_r) = compute_excursion_r(ExcursionArgs {
                    bars: &bars,
                    trigger_index,
                    exit_index: i,
                    direction: signal.direction,
                    levels,
                    risk,
                    status: ResolvedStatus::Lost,
                    exit_gross_r: se.gross_r,
                    ambiguous: false,
                    gap_adjusted: true,
                    drill_minutes_up_to_exit: None,
                });
                return Some(ResolutionDraft {
                    status: ResolvedStatus::Lost,
                    gross_r: se.gross_r,
                    fee_r,
                    outcome_r: se.gross_r - fee_r,
                    used_bar_times,
                    path: ResolvePath::Bar,
                    ambiguous: false,
                    triggered_at: Some(trigger.time),
                    exit_at: Some(bar.time),
                    exit_price: Some(se.exit_price),
                    gap_adjusted: Some(true),
                    entry_open_r: Some(entry_open),
                    exit_open_r: Some(entry_open_r(signal.direction, bar.open, signal.entry, risk)),
                    mfe_r: Some(mfe_r),
                    mae_r: Some(mae_r),
                });
            }
        }

        // Both levels inside one coarse bar: try to order them on 1m data.
        let minutes = drill_for(&bar, drill);
        let mut path = ResolvePath::Bar;
        if let Some(minutes) = minutes {
            path = ResolvePath::OneMinute;
            // On the ENTRY bar the position does not exist until a minute
            // touches the entry: a target printed before that is a price the
            // signal never held. Post-trigger bars already have a position.
            let mut entry_seen = i > trigger_index;
            for (m_idx, minute) in minutes.iter().enumerate() {
                if !entry_seen {
                    if !touches(minute, signal.direction, levels.entry) {
                        continue;
                    }
                    entry_seen = true;
                }
                // The gap rule at minute granularity (post-trigger bars).
                if i > trigger_index {
                    let mse = stop_exit(minute, signal.direction, &levels, risk, true);
                    if mse.gap {
                        let (mfe_r, mae_r) = compute_excursion_r(ExcursionArgs {
                            bars: &bars,
                            trigger_index,
                            exit_index: i,
                            direction: signal.direction,
                            levels,
                            risk,
                            status: ResolvedStatus::Lost,
                            exit_gross_r: mse.gross_r,
                            ambiguous: false,
                            gap_adjusted: true,
                            drill_minutes_up_to_exit: Some(&minutes[..m_idx]),
                        });
                        return Some(ResolutionDraft {
                            status: ResolvedStatus::Lost,
                            gross_r: mse.gross_r,
                            fee_r,
                            outcome_r: mse.gross_r - fee_r,
                            used_bar_times,
                            path,
                            ambiguous: false,
                            triggered_at: Some(trigger.time),
                            exit_at: Some(bar.time),
                            exit_price: Some(mse.exit_price),
                            gap_adjusted: Some(true),
                            entry_open_r: None,
                            exit_open_r: None,
                            mfe_r: Some(mfe_r),
                            mae_r: Some(mae_r),
                        });
                    }
                }
                let m_side = side_of(minute, signal.direction, &levels);
                if m_side == SignalSide::None {
                    continue;
                }
                if m_side == SignalSide::Both {
                    break; // still unknowable, stop-first
                }
                let win = m_side == SignalSide::Target;
                let exit_price = if win { signal.target } else { signal.stop };
                let gross_r = if win { (signal.target - signal.entry).abs() / risk } else { -1.0 };
                let status = if win { ResolvedStatus::Won } else { ResolvedStatus::Lost };
                let (mfe_r, mae_r) = compute_excursion_r(ExcursionArgs {
                    bars: &bars,
                    trigger_index,
                    exit_index: i,
                    direction: signal.direction,
                    levels,
                    risk,
                    status,
                    exit_gross_r: gross_r,
                    ambiguous: false,
                    gap_adjusted: false,
                    drill_minutes_up_to_exit: Some(&minutes[..=m_idx]),
                });
                return Some(ResolutionDraft {
                    status,
                    gross_r,
                    fee_r,
                    outcome_r: gross_r - fee_r,
                    used_bar_times,
                    path,
                    ambiguous: false,
                    triggered_at: Some(trigger.time),
                    exit_at: Some(bar.time),
                    exit_price: Some(exit_price),
                    gap_adjusted: None,
                    entry_open_r: Some(entry_open),
                    exit_open_r: Some(entry_open_r(signal.direction, minute.open, signal.entry, risk)),
                    mfe_r: Some(mfe_r),
                    mae_r: Some(mae_r),
                });
            }
        }

        let (mfe_r, mae_r) = compute_excursion_r(ExcursionArgs {
            bars: &bars,
            trigger_index,
            exit_index: i,
            direction: signal.direction,
            levels,
            risk,
            status: ResolvedStatus::Lost,
            exit_gross_r: -1.0,
            ambiguous: true,
            gap_adjusted: false,
            drill_minutes_up_to_exit: None,
        });
        return Some(ResolutionDraft {
            status: ResolvedStatus::Lost,
            gross_r: -1.0,
            fee_r,
            outcome_r: -1.0 - fee_r,
            used_bar_times,
            path,
            ambiguous: true,
            triggered_at: Some(trigger.time),
            exit_at: Some(bar.time),
            exit_price: Some(signal.stop),
            gap_adjusted: None,
            entry_open_r: Some(entry_open),
            exit_open_r: Some(entry_open_r(signal.direction, bar.open, signal.entry, risk)),
            mfe_r: Some(mfe_r),
            mae_r: Some(mae_r),
        });
    }

    if now < signal.expires_at {
        return None;
    }

    // Nothing hit by expiry: mark the last closed bar's close.
    let last = bars[bars.len() - 1];
    let mark_r = if signal.direction.is_long() {
        (last.close - signal.entry) / risk
    } else {
        (signal.entry - last.close) / risk
    };
    let (mfe_r, mae_r) = compute_excursion_r(ExcursionArgs {
        bars: &bars,
        trigger_index,
        exit_index: bars.len() - 1,
        direction: signal.direction,
        levels,
        risk,
        status: ResolvedStatus::Expired,
        exit_gross_r: mark_r,
        ambiguous: false,
        gap_adjusted: false,
        drill_minutes_up_to_exit: None,
    });
    Some(ResolutionDraft {
        status: ResolvedStatus::Expired,
        gross_r: mark_r,
        fee_r,
        outcome_r: mark_r - fee_r,
        used_bar_times: bars[trigger_index..].iter().map(|c| c.time).collect(),
        path: ResolvePath::Bar,
        ambiguous: false,
        triggered_at: Some(trigger.time),
        exit_at: Some(last.time),
        exit_price: Some(last.close),
        gap_adjusted: None,
        entry_open_r: Some(entry_open),
        exit_open_r: Some(entry_open_r(signal.direction, last.open, signal.entry, risk)),
        mfe_r: Some(mfe_r),
        mae_r: Some(mae_r),
    })
}

/// The 95% Wilson score interval on a binomial proportion.
pub fn wilson_interval_95(wins: usize, n: usize) -> Option<ConfidenceInterval> {
    if n == 0 || wins > n {
        return None;
    }
    let z = 1.959_963_984_540_054_f64;
    let n = n as f64;
    let p = wins as f64 / n;
    let denom = 1.0 + (z * z) / n;
    let center = (p + (z * z) / (2.0 * n)) / denom;
    let half = (z * ((p * (1.0 - p)) / n + (z * z) / (4.0 * n * n)).sqrt()) / denom;
    Some(ConfidenceInterval { low: (center - half).max(0.0), high: (center + half).min(1.0) })
}

/// Two-sided 95% t critical value; exact for the small df a ledger lives at,
/// 1.96 from df 120.
fn t_crit_95(df: usize) -> f64 {
    const TABLE: [(usize, f64); 6] =
        [(19, 2.093), (24, 2.064), (29, 2.045), (39, 2.023), (59, 2.001), (119, 1.98)];
    for (k, v) in TABLE {
        if df <= k {
            return v;
        }
    }
    1.96
}

/// The paired comparison against the fixed rule, on the same tape.
pub fn compare_to_rule(rows: &[SignalRow]) -> VsRuleVerdict {
    let pairs: Vec<(f64, f64)> = rows
        .iter()
        .filter(|r| {
            matches!(
                r.status,
                Some(SignalStatus::Won | SignalStatus::Lost | SignalStatus::Expired)
            )
        })
        .filter_map(|r| {
            let resolution = r.resolution.as_ref()?;
            let model = resolution.outcome_r?;
            let rule = resolution.base.as_ref()?.rule_expectancy_r?;
            if model.is_finite() && rule.is_finite() {
                Some((model, rule))
            } else {
                None
            }
        })
        .collect();
    let n = pairs.len();
    if n == 0 {
        return VsRuleVerdict {
            n,
            model_r: None,
            rule_r: None,
            diff_r: None,
            ci: None,
            verdict: RuleVerdict::Thin,
        };
    }
    let model_r = pairs.iter().map(|p| p.0).sum::<f64>() / n as f64;
    let rule_r = pairs.iter().map(|p| p.1).sum::<f64>() / n as f64;
    let diffs: Vec<f64> = pairs.iter().map(|(m, r)| m - r).collect();
    let diff_r = diffs.iter().sum::<f64>() / n as f64;
    if n < MIN_RULE_PAIRS {
        return VsRuleVerdict {
            n,
            model_r: Some(model_r),
            rule_r: Some(rule_r),
            diff_r: Some(diff_r),
            ci: None,
            verdict: RuleVerdict::Thin,
        };
    }
    let sd = (diffs.iter().map(|d| (d - diff_r).powi(2)).sum::<f64>() / (n - 1) as f64).sqrt();
    let half = t_crit_95(n - 1) * (sd / (n as f64).sqrt());
    let ci = ConfidenceInterval { low: diff_r - half, high: diff_r + half };
    let verdict = if ci.low > 0.0 {
        RuleVerdict::BeatsRule
    } else if ci.high < 0.0 {
        RuleVerdict::LosesToRule
    } else {
        RuleVerdict::CannotTell
    };
    VsRuleVerdict {
        n,
        model_r: Some(model_r),
        rule_r: Some(rule_r),
        diff_r: Some(diff_r),
        ci: Some(ci),
        verdict,
    }
}

/// What the same levels would have done entering at every bar of this tape.
///
/// The sample is a MARKET entry right after each bar: the first price a trader
/// can actually get is the NEXT bar's open. Null when the bracket has no
/// risk/reward distance or no bar resolves with enough future tape to sample.
#[allow(clippy::neg_cmp_op_on_partial_ord)] // NaN-aware guards: NaN prices/distances are rejected.
pub fn base_rate_for(signal: &SignalBracket, candles: &[SignalCandle]) -> Option<SignalBaseRate> {
    if candles.len() < 3 {
        return None;
    }
    let risk_pct = (signal.entry - signal.stop).abs() / signal.entry;
    let reward_pct = (signal.target - signal.entry).abs() / signal.entry;
    let duration = signal.expires_at - signal.emitted_at;
    if !(risk_pct > 0.0) || !(reward_pct > 0.0) || duration <= 0 {
        return None;
    }
    let mut samples = 0_u64;
    let mut wins = 0_u64;
    for i in 0..candles.len() {
        let Some(next) = candles.get(i + 1) else { continue };
        if !(next.open > 0.0) {
            continue;
        }
        let entry = next.open;
        let emitted_at = next.time;
        let stop = if signal.direction.is_long() {
            entry * (1.0 - risk_pct)
        } else {
            entry * (1.0 + risk_pct)
        };
        let target = if signal.direction.is_long() {
            entry * (1.0 + reward_pct)
        } else {
            entry * (1.0 - reward_pct)
        };
        let bracket = SignalBracket {
            direction: signal.direction,
            entry,
            stop,
            target,
            emitted_at,
            expires_at: emitted_at.saturating_add(duration),
        };
        let draft = resolve_signal(&bracket, candles, &[], bracket.expires_at);
        // A null draft means the tape does not extend past this entry's expiry.
        // A never-triggered draft with NO evaluated bar is the same truncated
        // tape, so it is not a sample (counting it would score truncation as a loss).
        let Some(draft) = draft else { continue };
        if draft.status == ResolvedStatus::NeverTriggered && draft.used_bar_times.is_empty() {
            continue;
        }
        samples += 1;
        if draft.status == ResolvedStatus::Won {
            wins += 1;
        }
    }
    if samples == 0 {
        return None;
    }
    Some(SignalBaseRate {
        samples: Some(samples),
        hit_rate: Some(wins as f64 / samples as f64),
        horizon_bars: Some(js_round(duration as f64 / SIGNAL_BAR_MS as f64) as u64),
        risk_pct: Some(risk_pct),
        reward_pct: Some(reward_pct),
        rule_hit_rate: None,
        rule_fills: None,
        rule_expectancy_r: None,
    })
}

fn sma20(closes: &[f64]) -> Vec<f64> {
    let mut out = Vec::with_capacity(closes.len());
    let mut sum = 0.0_f64;
    for (i, close) in closes.iter().enumerate() {
        sum += *close;
        if i >= SMA_PERIOD {
            sum -= closes[i - SMA_PERIOD];
        }
        out.push(if i >= SMA_PERIOD - 1 { sum / SMA_PERIOD as f64 } else { f64::NAN });
    }
    out
}

/// One lane's entries, each a long at bar `i`'s close under the baseline's
/// bracket, resolved by the ledger's own resolver. `outcome_rs` is per fill,
/// in entry order.
pub fn resolve_long_lane(rule: &str, candles: &[SignalCandle], entry_indices: &[usize]) -> LongLane {
    let mut signals = 0_usize;
    let mut fills = 0_usize;
    let mut wins = 0_usize;
    let mut outcome_rs: Vec<f64> = Vec::new();
    // A window of the bars the bracket can live in keeps a 30-day replay linear.
    let span = (BASELINE_HORIZON_BARS + 2) as usize;
    for &i in entry_indices {
        let Some(bar) = candles.get(i) else { continue };
        let entry = bar.close;
        if !(entry.is_finite() && entry > 0.0) {
            continue;
        }
        signals += 1;
        // The position opens with the NEXT bar: emittedAt just before it, so
        // the signal bar's own close tick cannot grade its own entry.
        let emitted_at = bar.time + SIGNAL_BAR_MS - 1;
        let bracket = SignalBracket {
            direction: SignalDirection::Long,
            entry,
            stop: entry * (1.0 - BASELINE_STOP_PCT),
            target: entry * (1.0 + BASELINE_REWARD_PCT),
            emitted_at,
            expires_at: emitted_at + BASELINE_HORIZON_BARS * SIGNAL_BAR_MS,
        };
        let end = (i + span).min(candles.len());
        let draft = resolve_signal(&bracket, &candles[i..end], &[], bracket.expires_at);
        let Some(draft) = draft else { continue };
        if draft.status == ResolvedStatus::NeverTriggered {
            continue;
        }
        fills += 1;
        if draft.status == ResolvedStatus::Won {
            wins += 1;
        }
        outcome_rs.push(draft.outcome_r);
    }
    LongLane {
        rule: rule.to_string(),
        signals,
        fills,
        hit_rate: if fills > 0 { Some(wins as f64 / fills as f64) } else { None },
        expectancy_r: if fills > 0 {
            Some(outcome_rs.iter().sum::<f64>() / fills as f64)
        } else {
            None
        },
        outcome_rs,
    }
}

/// The bars where the fixed rule enters: a 5m close crossing above SMA20.
pub fn momentum_entry_indices(candles: &[SignalCandle]) -> Vec<usize> {
    let closes: Vec<f64> = candles.iter().map(|c| c.close).collect();
    let sma = sma20(&closes);
    let mut out = Vec::new();
    for i in SMA_PERIOD..candles.len() {
        // A cross, not a state: entering on every above-bar would stack dozens
        // of overlapping brackets on one trend.
        if closes[i] > sma[i] && closes[i - 1] <= sma[i - 1] {
            out.push(i);
        }
    }
    out
}

/// The fixed rule, resolved per entry by the ledger's own resolver.
/// `None` when the tape is too short to be a sample.
pub fn momentum_baseline_for(candles: &[SignalCandle]) -> Option<BaselineLane> {
    if candles.len() < MIN_TAPE_BARS {
        return None;
    }
    let lane = resolve_long_lane(BASELINE_RULE, candles, &momentum_entry_indices(candles));
    Some(BaselineLane {
        rule: lane.rule,
        signals: lane.signals,
        fills: lane.fills,
        hit_rate: lane.hit_rate,
        expectancy_r: lane.expectancy_r,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const FIXTURE: &str = include_str!("../tests/fixtures/signals.json");
    const T0: i64 = 2_000_000_000_000;
    const BAR: i64 = 300_000;

    fn candle(time: i64, open: f64, high: f64, low: f64, close: f64) -> SignalCandle {
        SignalCandle { time, open, high, low, close, volume: None }
    }

    fn tape_from(rows: &[[f64; 4]]) -> Vec<SignalCandle> {
        rows.iter()
            .enumerate()
            .map(|(i, [o, h, l, c])| candle(T0 + i as i64 * BAR, *o, *h, *l, *c))
            .collect()
    }

    fn default_bracket() -> SignalBracket {
        // The fixture generator emits direction "Long"; the TS only treats the
        // exact lowercase "long" as a long, so this deserialises to `Other`.
        SignalBracket {
            direction: SignalDirection::Other,
            entry: 100.0,
            stop: 99.0,
            target: 101.0,
            emitted_at: T0,
            expires_at: T0 + 2 * BAR,
        }
    }

    fn tape600() -> Vec<SignalCandle> {
        (0..600)
            .map(|i| {
                let i = i as f64;
                let close =
                    100.0 * (1.0 + 0.02 * (i / 9.0).sin() + 0.012 * (i / 2.3).sin() + 0.0002 * i);
                candle(T0 + i as i64 * BAR, close, close * 1.001, close * 0.999, close)
            })
            .collect()
    }

    fn assert_close(actual: &Value, expected: &Value, path: &str) {
        match (actual, expected) {
            (Value::Null, Value::Null) => {}
            (Value::Number(a), Value::Number(e)) => {
                let a = a.as_f64().expect("number");
                let e = e.as_f64().expect("number");
                let tol = 1e-9 * e.abs().max(1.0);
                assert!((a - e).abs() <= tol, "{path}: {a} != {e}");
            }
            (Value::String(a), Value::String(e)) => assert_eq!(a, e, "{path}"),
            (Value::Bool(a), Value::Bool(e)) => assert_eq!(a, e, "{path}"),
            (Value::Array(a), Value::Array(e)) => {
                assert_eq!(a.len(), e.len(), "{path}: array length");
                for (i, (av, ev)) in a.iter().zip(e).enumerate() {
                    assert_close(av, ev, &format!("{path}[{i}]"));
                }
            }
            (Value::Object(a), Value::Object(e)) => {
                let mut ak: Vec<&String> = a.keys().collect();
                let mut ek: Vec<&String> = e.keys().collect();
                ak.sort();
                ek.sort();
                assert_eq!(ak, ek, "{path}: object keys");
                for (k, ev) in e {
                    assert_close(&a[k], ev, &format!("{path}.{k}"));
                }
            }
            _ => panic!("{path}: {actual} != {expected}"),
        }
    }

    fn run_case(name: &str, input: &Value) -> Value {
        match name {
            "drill-waits-for-entry-minute" => {
                let signal: SignalBracket = serde_json::from_value(input["signal"].clone()).unwrap();
                let coarse: Vec<SignalCandle> =
                    serde_json::from_value(input["coarse"].clone()).unwrap();
                let drill: Vec<SignalCandle> =
                    serde_json::from_value(input["drill"].clone()).unwrap();
                // The recorded null came from a wall clock earlier than the
                // tape; the emission instant is the deterministic equivalent.
                serde_json::to_value(resolve_signal(&signal, &coarse, &drill, T0)).unwrap()
            }
            "won-long-excursion" | "ambiguous-stop-first" | "gap-stop" | "never-triggered" => {
                let rows: Vec<[f64; 4]> = serde_json::from_value(input["bars"].clone()).unwrap();
                let now = if name == "never-triggered" { T0 + 4 * BAR } else { T0 + 10 * BAR };
                let mut signal = default_bracket();
                signal.stop = 95.0;
                signal.target = 110.0;
                serde_json::to_value(resolve_signal(&signal, &tape_from(&rows), &[], now)).unwrap()
            }
            "empty-tape-before-expiry" | "empty-tape-after-expiry" => {
                let now = if name == "empty-tape-before-expiry" { T0 + BAR } else { T0 + 4 * BAR };
                serde_json::to_value(resolve_signal(&default_bracket(), &[], &[], now)).unwrap()
            }
            "wilson" => {
                let values: Vec<usize> = serde_json::from_value(input.clone()).unwrap();
                serde_json::to_value(wilson_interval_95(values[0], values[1])).unwrap()
            }
            "wilson-empty" => {
                let values: Vec<usize> = serde_json::from_value(input.clone()).unwrap();
                serde_json::to_value(wilson_interval_95(values[0], values[1])).unwrap()
            }
            "compare-thin" | "compare-beats" => {
                // The exporter passed rows with no status and no resolution
                // object at all, so the TS filter drops every row.
                let count = input
                    .get("pairs")
                    .or_else(|| input.get("n"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let rows: Vec<SignalRow> = (0..count).map(|_| SignalRow::default()).collect();
                serde_json::to_value(compare_to_rule(&rows)).unwrap()
            }
            "base-rate-next-open" => {
                let candles: Vec<SignalCandle> =
                    serde_json::from_value(input["candles"].clone()).unwrap();
                serde_json::to_value(base_rate_for(&default_bracket(), &candles)).unwrap()
            }
            "momentum-lane" => {
                let tape = tape600();
                let entries = momentum_entry_indices(&tape);
                let lane = momentum_baseline_for(&tape);
                let outcomes = resolve_long_lane(BASELINE_RULE, &tape, &entries).outcome_rs;
                serde_json::json!({
                    "entries": entries,
                    "lane": lane,
                    "outcomeRs": outcomes,
                })
            }
            "momentum-thin-tape" => {
                let tape = tape600();
                serde_json::to_value(momentum_baseline_for(&tape[..30])).unwrap()
            }
            // Self-contained resolution cases: the input is the whole call.
            name if name.starts_with("resolve-") || name.starts_with("drill-entry-") => {
                let signal: SignalBracket = serde_json::from_value(input["signal"].clone()).unwrap();
                let coarse: Vec<SignalCandle> = serde_json::from_value(input["coarse"].clone()).unwrap();
                let drill: Vec<SignalCandle> = serde_json::from_value(input["drill"].clone()).unwrap();
                let now = input["now"].as_i64().unwrap();
                serde_json::to_value(resolve_signal(&signal, &coarse, &drill, now)).unwrap()
            }
            other => panic!("unhandled fixture case {other}"),
        }
    }

    #[test]
    fn the_fixture_pins_every_terminal_status_and_the_minute_drill() {
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        let cases = fixture["cases"].as_array().unwrap();
        let status = |name: &str| {
            let case = cases.iter().find(|c| c["name"] == name).unwrap_or_else(|| panic!("{name}"));
            (case["expected"]["status"].as_str().unwrap().to_owned(), case["expected"]["path"].as_str().unwrap().to_owned())
        };
        assert_eq!(status("resolve-won").0, "won");
        assert_eq!(status("resolve-lost").0, "lost");
        assert_eq!(status("resolve-expired").0, "expired");
        assert_eq!(status("resolve-never-triggered").0, "never_triggered");
        // One coarse bar spans entry, stop AND target; the 1m drill orders it.
        assert_eq!(status("drill-entry-before-target"), ("won".to_owned(), "1m".to_owned()));
        assert_eq!(status("drill-entry-before-stop"), ("lost".to_owned(), "1m".to_owned()));
    }

    #[test]
    fn matches_golden_signals_fixture() {
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        let cases = fixture["cases"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let input = case.get("input").cloned().unwrap_or(Value::Null);
            let expected = &case["expected"];
            let actual = run_case(name, &input);
            assert_close(&actual, expected, name);
        }
    }

    #[test]
    fn wilson_interval_matches_the_score_interval() {
        let ci = wilson_interval_95(5, 10).unwrap();
        assert!((ci.low - 0.236_593_090_512_564).abs() < 1e-12);
        assert!((ci.high - 0.763_406_909_487_436_1).abs() < 1e-12);
        assert!(wilson_interval_95(0, 0).is_none());
        assert!(wilson_interval_95(11, 10).is_none());
        let none = wilson_interval_95(0, 8).unwrap();
        assert_eq!(none.low, 0.0);
        assert!(none.high > 0.0 && none.high < 1.0);
    }

    #[test]
    fn t_critical_uses_the_exact_small_df_table() {
        assert_eq!(t_crit_95(1), 2.093);
        assert_eq!(t_crit_95(19), 2.093);
        assert_eq!(t_crit_95(20), 2.064);
        assert_eq!(t_crit_95(24), 2.064);
        assert_eq!(t_crit_95(29), 2.045);
        assert_eq!(t_crit_95(30), 2.023);
        assert_eq!(t_crit_95(119), 1.98);
        assert_eq!(t_crit_95(120), 1.96);
    }

    fn row(status: SignalStatus, outcome: f64, rule: f64) -> SignalRow {
        SignalRow {
            status: Some(status),
            resolution: Some(SignalRowResolution {
                outcome_r: Some(outcome),
                base: Some(SignalBaseRate { rule_expectancy_r: Some(rule), ..Default::default() }),
            }),
        }
    }

    #[test]
    fn compare_to_rule_reads_the_paired_interval() {
        let rows: Vec<SignalRow> = (0..20).map(|_| row(SignalStatus::Won, 1.0, 0.0)).collect();
        let beats = compare_to_rule(&rows);
        assert_eq!(beats.n, 20);
        assert_eq!(beats.verdict, RuleVerdict::BeatsRule);
        assert_eq!(beats.ci, Some(ConfidenceInterval { low: 1.0, high: 1.0 }));

        let rows: Vec<SignalRow> = (0..20)
            .map(|i| row(SignalStatus::Lost, if i % 2 == 0 { 1.0 } else { -0.5 }, 0.0))
            .collect();
        assert_eq!(compare_to_rule(&rows).verdict, RuleVerdict::CannotTell);

        let rows: Vec<SignalRow> = (0..20).map(|_| row(SignalStatus::Lost, -1.0, 0.0)).collect();
        assert_eq!(compare_to_rule(&rows).verdict, RuleVerdict::LosesToRule);

        let rows: Vec<SignalRow> = (0..19).map(|_| row(SignalStatus::Won, 1.0, 0.0)).collect();
        let thin = compare_to_rule(&rows);
        assert_eq!(thin.verdict, RuleVerdict::Thin);
        assert!(thin.ci.is_none());

        // An open row and a row without a rule baseline are not pairs.
        let mut rows: Vec<SignalRow> = (0..20).map(|_| row(SignalStatus::Won, 1.0, 0.0)).collect();
        rows.push(SignalRow {
            status: Some(SignalStatus::Open),
            resolution: Some(SignalRowResolution {
                outcome_r: Some(5.0),
                base: Some(SignalBaseRate { rule_expectancy_r: Some(0.0), ..Default::default() }),
            }),
        });
        rows.push(SignalRow {
            status: Some(SignalStatus::Won),
            resolution: Some(SignalRowResolution { outcome_r: Some(5.0), base: None }),
        });
        assert_eq!(compare_to_rule(&rows).n, 20);
    }

    #[test]
    fn drill_waits_for_the_entry_minute_before_a_target_can_win() {
        // Entry bar: both levels are inside the coarse bar, so the 1m series
        // orders it. The first minute prints the target before any minute
        // touches the entry; that target is a price the signal never held.
        let signal = SignalBracket {
            direction: SignalDirection::Long,
            entry: 100.0,
            stop: 99.0,
            target: 101.0,
            emitted_at: T0,
            expires_at: T0 + 2 * BAR,
        };
        let coarse = vec![candle(T0, 100.0, 105.0, 98.5, 100.0)];
        let drill = vec![
            candle(T0, 100.0, 105.0, 100.2, 101.0), // target only, no entry
            candle(T0 + 60_000, 100.0, 100.5, 99.8, 100.0), // entry minute
            candle(T0 + 120_000, 100.0, 101.2, 99.9, 101.0), // target after entry
            candle(T0 + 180_000, 100.0, 100.2, 99.9, 100.0),
            candle(T0 + 240_000, 100.0, 100.1, 99.9, 100.0),
        ];
        let draft = resolve_signal(&signal, &coarse, &drill, T0 + 10 * BAR).unwrap();
        assert_eq!(draft.status, ResolvedStatus::Won);
        assert_eq!(draft.path, ResolvePath::OneMinute);
        assert_eq!(draft.exit_price, Some(101.0));
        assert_eq!(draft.gross_r, 1.0);
        // The pre-entry minute is only an excursion bar, never the deciding
        // one, so its 105 high is uncapped: 5R, not the 1R cap of a winning
        // last minute.
        assert_eq!(draft.mfe_r, Some(5.0));
        assert_eq!(draft.mae_r, Some(-0.2));
    }

    #[test]
    fn same_bar_stop_and_target_is_stop_first_and_ambiguous() {
        let signal = SignalBracket {
            direction: SignalDirection::Long,
            entry: 100.0,
            stop: 95.0,
            target: 105.0,
            emitted_at: T0,
            expires_at: T0 + 2 * BAR,
        };
        let coarse = vec![candle(T0, 100.0, 106.0, 94.0, 100.0)];
        let draft = resolve_signal(&signal, &coarse, &[], T0 + 10 * BAR).unwrap();
        assert_eq!(draft.status, ResolvedStatus::Lost);
        assert!(draft.ambiguous);
        assert_eq!(draft.gross_r, -1.0);
        assert_eq!(draft.exit_price, Some(95.0));
        assert_eq!(draft.outcome_r, -1.0 - draft.fee_r);
        assert_eq!(draft.mae_r, Some(-1.0));

        // A single 1m bar containing both levels is still unknowable.
        let drill = vec![
            candle(T0, 100.0, 106.0, 94.0, 100.0),
            candle(T0 + 60_000, 100.0, 100.1, 99.9, 100.0),
            candle(T0 + 120_000, 100.0, 100.1, 99.9, 100.0),
            candle(T0 + 180_000, 100.0, 100.1, 99.9, 100.0),
            candle(T0 + 240_000, 100.0, 100.1, 99.9, 100.0),
        ];
        let drafted = resolve_signal(&signal, &coarse, &drill, T0 + 10 * BAR).unwrap();
        assert!(drafted.ambiguous);
        assert_eq!(drafted.path, ResolvePath::OneMinute);
        assert_eq!(drafted.status, ResolvedStatus::Lost);
    }

    #[test]
    fn gap_rule_applies_only_after_the_trigger_bar() {
        let signal = SignalBracket {
            direction: SignalDirection::Long,
            entry: 100.0,
            stop: 95.0,
            target: 110.0,
            emitted_at: T0,
            expires_at: T0 + 4 * BAR,
        };
        // Trigger bar opens below the stop, but the birth-tick convention
        // fills at the stop: exactly -1R, no gap adjustment.
        let birth = vec![candle(T0, 94.0, 100.0, 93.0, 96.0)];
        let draft = resolve_signal(&signal, &birth, &[], T0 + 10 * BAR).unwrap();
        assert_eq!(draft.status, ResolvedStatus::Lost);
        assert_eq!(draft.gross_r, -1.0);
        assert_eq!(draft.exit_price, Some(95.0));
        assert_eq!(draft.gap_adjusted, None);

        // A later bar that opens beyond the stop fills at the open.
        let gapped = vec![
            candle(T0, 100.0, 101.0, 99.5, 100.0),
            candle(T0 + BAR, 90.0, 95.0, 89.0, 91.0),
        ];
        let draft = resolve_signal(&signal, &gapped, &[], T0 + 10 * BAR).unwrap();
        assert_eq!(draft.status, ResolvedStatus::Lost);
        assert_eq!(draft.exit_price, Some(90.0));
        assert_eq!(draft.gross_r, -2.0);
        assert_eq!(draft.gap_adjusted, Some(true));
        assert_eq!(draft.mae_r, Some(-2.0));
    }

    #[test]
    fn fee_is_charged_only_on_a_filled_outcome() {
        let signal = SignalBracket {
            direction: SignalDirection::Long,
            entry: 100.0,
            stop: 99.0,
            target: 101.0,
            emitted_at: T0,
            expires_at: T0 + 2 * BAR,
        };
        // Never triggered: no fill, no fee.
        let missed = vec![candle(T0, 105.0, 106.0, 104.0, 105.0)];
        let draft = resolve_signal(&signal, &missed, &[], T0 + 10 * BAR).unwrap();
        assert_eq!(draft.status, ResolvedStatus::NeverTriggered);
        assert_eq!(draft.fee_r, 0.0);
        assert_eq!(draft.outcome_r, 0.0);

        // A filled target pays the round trip.
        let won = vec![candle(T0, 100.0, 101.5, 99.5, 101.0)];
        let draft = resolve_signal(&signal, &won, &[], T0 + 10 * BAR).unwrap();
        assert_eq!(draft.status, ResolvedStatus::Won);
        assert!((draft.fee_r - 0.1).abs() < 1e-12);
        assert!((draft.outcome_r - (draft.gross_r - 0.1)).abs() < 1e-12);
    }

    #[test]
    fn base_rate_enters_at_the_next_bar_open() {
        let candles = tape_from(&[
            [100.0, 200.0, 99.5, 100.0],
            [100.0, 100.1, 99.9, 100.0],
            [100.0, 100.1, 99.9, 100.0],
            [100.0, 100.1, 99.9, 100.0],
        ]);
        let base = base_rate_for(&default_bracket(), &candles).unwrap();
        assert_eq!(base.samples, Some(3));
        assert_eq!(base.hit_rate, Some(0.0));
        assert_eq!(base.horizon_bars, Some(2));
        // The first bar's 200 high is never graded: its sample enters at the
        // NEXT bar's open, not at its own range.
        assert_eq!(base.risk_pct, Some(0.01));
        assert_eq!(base.reward_pct, Some(0.01));
    }
}
