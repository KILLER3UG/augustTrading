//! How a signal ended, read from the candles after it.

use crate::excursion::{extend_max, extend_min, signed_move};
use crate::js::js_round;

use super::{FEE_TAKER_BPS, SIGNAL_BAR_MS, SIGNAL_DRILL_BAR_MS, SLIPPAGE_BPS};
use super::types::{
    ResolutionDraft, ResolvePath, ResolvedStatus, SignalBracket, SignalCandle, SignalDirection,
    SignalLevels,
};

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

fn round4(v: f64) -> f64 {
    js_round(v * 10_000.0) / 10_000.0
}

fn round6(v: f64) -> f64 {
    js_round(v * 1_000_000.0) / 1_000_000.0
}

/// Cost of both sides in R. Zero when the distance to the stop can't be measured.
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

/// One signal's levels, asked the same way for a long and a short.
struct Levels {
    is_long: bool,
    entry: f64,
    stop: f64,
    target: f64,
    risk: f64,
}

impl Levels {
    fn of(signal: &SignalBracket) -> Self {
        Levels {
            is_long: signal.direction.is_long(),
            entry: signal.entry,
            stop: signal.stop,
            target: signal.target,
            risk: risk_per_unit(&signal.levels()),
        }
    }

    /// The profit at a price, in R.
    fn r_at(&self, price: f64) -> f64 {
        signed_move(self.is_long, self.entry, price) / self.risk
    }

    fn best(&self, bar: &SignalCandle) -> f64 {
        if self.is_long { bar.high } else { bar.low }
    }

    fn worst(&self, bar: &SignalCandle) -> f64 {
        if self.is_long { bar.low } else { bar.high }
    }

    /// Whether price fell to `price` for a long, or rose to it for a short.
    fn reaches_down(&self, bar: &SignalCandle, price: f64) -> bool {
        if self.is_long { bar.low <= price } else { bar.high >= price }
    }

    fn touches_entry(&self, bar: &SignalCandle) -> bool {
        self.reaches_down(bar, self.entry)
    }

    fn touches_stop(&self, bar: &SignalCandle) -> bool {
        self.reaches_down(bar, self.stop)
    }

    fn touches_target(&self, bar: &SignalCandle) -> bool {
        if self.is_long { bar.high >= self.target } else { bar.low <= self.target }
    }

    fn opens_beyond_stop(&self, bar: &SignalCandle) -> bool {
        if self.is_long { bar.open < self.stop } else { bar.open > self.stop }
    }
}

/// How the position closed.
struct Exit {
    status: ResolvedStatus,
    price: f64,
    path: ResolvePath,
    is_gap: bool,
    /// The stop and the target were touched in the same bar, and the order is unknown.
    is_ambiguous: bool,
    /// The bars at the exit whose highs and lows count toward the best and worst move. The last one
    /// is the deciding bar.
    last_bars: Vec<SignalCandle>,
    /// The open of the exit bar. Missing for a gap inside a 1-minute bar.
    open: Option<f64>,
}

impl Exit {
    fn at_level(is_target: bool, levels: &Levels, path: ResolvePath, bars: &[SignalCandle]) -> Self {
        Exit {
            status: if is_target { ResolvedStatus::Won } else { ResolvedStatus::Lost },
            price: if is_target { levels.target } else { levels.stop },
            path,
            is_gap: false,
            is_ambiguous: false,
            last_bars: bars.to_vec(),
            open: bars.last().map(|bar| bar.open),
        }
    }

    /// A stop at the open of `bar`. What the bar did after that no longer counts.
    fn at_gap(bar: &SignalCandle, path: ResolvePath, open: Option<f64>) -> Self {
        Exit {
            status: ResolvedStatus::Lost,
            price: bar.open,
            path,
            is_gap: true,
            is_ambiguous: false,
            last_bars: Vec::new(),
            open,
        }
    }

    /// The profit in R. When the order inside the bar is unknown, it counts as a full loss.
    fn profit(&self, levels: &Levels) -> f64 {
        if self.is_ambiguous { -1.0 } else { levels.r_at(self.price) }
    }
}

/// The 1-minute bars of a 5-minute bar, or `None` when any is missing, because then the order is
/// unknown.
fn minutes_of(bar: &SignalCandle, minutes: &[SignalCandle]) -> Option<Vec<SignalCandle>> {
    let end = bar.time.saturating_add(SIGNAL_BAR_MS);
    let inside: Vec<SignalCandle> =
        minutes.iter().copied().filter(|m| m.time >= bar.time && m.time < end).collect();
    let is_complete = inside.len() as i64 == SIGNAL_BAR_MS / SIGNAL_DRILL_BAR_MS
        && inside.windows(2).all(|pair| pair[1].time - pair[0].time == SIGNAL_DRILL_BAR_MS);
    is_complete.then_some(inside)
}

/// The exit according to the 1-minute bars, or `None` when they cannot decide it either.
fn exit_by_minutes(minutes: &[SignalCandle], levels: &Levels, is_entry_bar: bool) -> Option<Exit> {
    let mut is_open = !is_entry_bar;
    for (i, minute) in minutes.iter().enumerate() {
        is_open = is_open || levels.touches_entry(minute);
        if !is_open {
            continue;
        }
        if !is_entry_bar && levels.opens_beyond_stop(minute) {
            return Some(Exit::at_gap(minute, ResolvePath::OneMinute, None));
        }
        match (levels.touches_stop(minute), levels.touches_target(minute)) {
            (true, true) => return None,
            (false, false) => {}
            (_, is_target) => {
                let held = &minutes[..=i];
                return Some(Exit::at_level(is_target, levels, ResolvePath::OneMinute, held));
            }
        }
    }
    None
}

/// The exit in this bar, or `None` when it touches neither level. The bar that opened the position
/// can't gap past the stop, because its open came before the entry.
fn exit_in_bar(
    bar: &SignalCandle,
    levels: &Levels,
    is_entry_bar: bool,
    minutes: &[SignalCandle],
) -> Option<Exit> {
    let is_stop = levels.touches_stop(bar);
    let is_target = levels.touches_target(bar);
    if !is_stop && !is_target {
        return None;
    }
    if is_stop && !is_entry_bar && levels.opens_beyond_stop(bar) {
        return Some(Exit::at_gap(bar, ResolvePath::Bar, Some(bar.open)));
    }
    if is_stop != is_target {
        return Some(Exit::at_level(is_target, levels, ResolvePath::Bar, &[*bar]));
    }

    let inside = minutes_of(bar, minutes);
    let path = if inside.is_some() { ResolvePath::OneMinute } else { ResolvePath::Bar };
    let exit = inside.and_then(|inside| exit_by_minutes(&inside, levels, is_entry_bar));
    Some(exit.unwrap_or_else(|| Exit {
        is_ambiguous: true,
        last_bars: Vec::new(),
        ..Exit::at_level(false, levels, path, &[*bar])
    }))
}

/// The best (never below 0) and worst (never above 0) move while the position was open, in R. The
/// deciding bar counts only up to the exit price on that side.
fn excursions(bars_before: &[SignalCandle], exit: &Exit, levels: &Levels) -> (f64, f64) {
    let exit_r = exit.profit(levels);
    let is_won = exit.status == ResolvedStatus::Won;
    let is_lost = exit.status == ResolvedStatus::Lost;
    let (mut mfe, mut mae) = (0.0_f64, 0.0_f64);
    for bar in bars_before {
        extend_max(&mut mfe, levels.r_at(levels.best(bar)));
        extend_min(&mut mae, levels.r_at(levels.worst(bar)));
    }
    for (i, bar) in exit.last_bars.iter().enumerate() {
        let is_deciding = i + 1 == exit.last_bars.len();
        let best = levels.r_at(levels.best(bar));
        let worst = levels.r_at(levels.worst(bar));
        extend_max(&mut mfe, if is_deciding && is_won { best.min(exit_r) } else { best });
        extend_min(&mut mae, if is_deciding && is_lost { worst.max(exit_r) } else { worst });
    }
    if is_won {
        mfe = mfe.max(exit_r);
    }
    if is_lost {
        mae = mae.min(exit_r);
    }
    (round6(mfe), round6(mae))
}

fn never_triggered(bars: &[SignalCandle]) -> ResolutionDraft {
    ResolutionDraft {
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
    }
}

/// Decides one signal, or returns `None` while it is still open. `coarse` and `minutes` must be in
/// time order. Twin of `resolveSignal` in `signalResolver.ts`, which lists the rules: change both.
pub fn resolve_signal(
    signal: &SignalBracket,
    coarse: &[SignalCandle],
    minutes: &[SignalCandle],
    now: i64,
) -> Option<ResolutionDraft> {
    if bracket_error(&signal.levels(), signal.direction).is_some() {
        return None;
    }
    let levels = Levels::of(signal);
    let is_expired = now >= signal.expires_at;
    let window_end = signal.expires_at.min(now);
    let is_usable = |c: &SignalCandle| {
        c.time >= signal.emitted_at
            && c.time.saturating_add(SIGNAL_BAR_MS) <= window_end
            && [c.high, c.low, c.close].iter().all(|price| price.is_finite())
    };
    let bars: Vec<SignalCandle> = coarse.iter().copied().filter(is_usable).collect();

    let Some(entry_index) = bars.iter().position(|bar| levels.touches_entry(bar)) else {
        return is_expired.then(|| never_triggered(&bars));
    };
    let held = &bars[entry_index..];

    let decided = held
        .iter()
        .enumerate()
        .find_map(|(i, bar)| exit_in_bar(bar, &levels, i == 0, minutes).map(|exit| (i, exit)));
    let (exit_index, exit) = match decided {
        Some(found) => found,
        None if !is_expired => return None,
        None => {
            let last = held[held.len() - 1];
            let exit = Exit {
                status: ResolvedStatus::Expired,
                price: last.close,
                ..Exit::at_level(false, &levels, ResolvePath::Bar, &[last])
            };
            (held.len() - 1, exit)
        }
    };

    let gross_r = exit.profit(&levels);
    let fee_r = signal_round_trip_cost_r(&signal.levels());
    let (mfe_r, mae_r) = excursions(&held[..exit_index], &exit, &levels);
    Some(ResolutionDraft {
        status: exit.status,
        gross_r,
        fee_r,
        outcome_r: gross_r - fee_r,
        used_bar_times: held[..=exit_index].iter().map(|c| c.time).collect(),
        path: exit.path,
        ambiguous: exit.is_ambiguous,
        triggered_at: Some(held[0].time),
        exit_at: Some(held[exit_index].time),
        exit_price: Some(exit.price),
        gap_adjusted: exit.is_gap.then_some(true),
        entry_open_r: exit.open.map(|_| levels.r_at(held[0].open)),
        exit_open_r: exit.open.map(|open| levels.r_at(open)),
        mfe_r: Some(mfe_r),
        mae_r: Some(mae_r),
    })
}
