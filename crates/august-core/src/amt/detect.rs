//! Builds the snapshot: prepares the candles, picks the two bars of the setup, reads both
//! directions and decides the action.

use crate::market::{build_volume_profile, Kline, VolumeProfileOptions};

use super::{high_of, low_of, AmtInput, AmtLevels, AmtSnapshot, StreakState, MISSING_FEEDS_ALWAYS};
use super::bar::{
    atr_at, bar_delta, confirms_direction, delta_sign_of, effort_result, is_absorption,
    is_exhaustion, prior_mean_volume, true_ranges, volume_tier,
};
use super::context::{
    btc_above_1h_ema, btc_blocks_longs, btc_state_read, coin_vs_btc_read, htf_structure_read,
    market_cap_tier, prior_trend_read, session_of_ms, weekly_pivot, HTF_STRUCTURE_LOOKBACK,
};
use super::entry::{bracket_ok, entry_model};
use super::series::{aggregate_klines, prepare_series, timeframe_ms, FOUR_HOUR_MS};
use super::value_area::{
    next_hvn_above, next_lvn_above, va_overlap_pct, value_area, zone_of, ValueArea, VA_BINS,
    VA_LOOKBACK, VA_OVERLAP_MIN_PCT,
};

/// Step 2 needs more volume than the mean of this many trigger bars before it.
const STEP2_VOLUME_MEAN_BARS: usize = 20;

/// After this many wins or losses in a row, the action is to pause.
const STREAK_PAUSE_THRESHOLD: u32 = 3;

/// A series whose last closed bar ended more bars ago than this is old (a delisted coin, a saved
/// file).
const STALE_AFTER_BARS: i64 = 2;

fn close_ms(bar: &Kline, tf_ms: i64) -> i64 {
    bar.time as i64 + tf_ms
}

fn is_stale(bars: &[Kline], tf_ms: i64, now_ms: i64) -> bool {
    bars.last().is_some_and(|k| now_ms - close_ms(k, tf_ms) > STALE_AFTER_BARS * tf_ms)
}

/// The candles the snapshot reads: closed, sorted and not old.
struct Candles {
    setup_tf_ms: i64,
    trigger_tf_ms: i64,
    setup: Vec<Kline>,
    trigger: Vec<Kline>,
    four_hour: Vec<Kline>,
    /// 4h candles were given but are too old to use.
    four_hour_is_old: bool,
    /// The best BTC series there is: setup timeframe, else trigger, else 4h.
    btc: Vec<Kline>,
    btc_above_1h_ema: Option<bool>,
}

impl Candles {
    /// An old setup series is an error. Any other old series is left out, so it is named as missing
    /// instead of read as live.
    fn prepare(input: &AmtInput) -> Result<Self, String> {
        let length = |label: &str, what: &str| {
            timeframe_ms(label).ok_or_else(|| format!("unsupported {what} timeframe \"{label}\""))
        };
        let setup_tf_ms = length(&input.tf_setup, "setup")?;
        let trigger_tf_ms = length(&input.tf_trigger, "trigger")?;
        if trigger_tf_ms > setup_tf_ms {
            return Err(format!(
                "the trigger timeframe ({}) must not be longer than the setup timeframe ({})",
                input.tf_trigger, input.tf_setup
            ));
        }

        let setup = prepare_series(&input.setup, setup_tf_ms, input.asof_ms);
        let setup_close = setup.last().map_or(0, |k| close_ms(k, setup_tf_ms));
        let now_ms = input.asof_ms.unwrap_or(setup_close);
        if is_stale(&setup, setup_tf_ms, now_ms) {
            return Err(format!(
                "stale candles: the newest closed {} bar ended {} minutes before the as-of time",
                input.tf_setup,
                (now_ms - setup_close) / 60_000
            ));
        }
        let fresh = |raw: &[Kline], tf_ms: i64| {
            let bars = prepare_series(raw, tf_ms, input.asof_ms);
            if is_stale(&bars, tf_ms, now_ms) { Vec::new() } else { bars }
        };

        let mut four_hour = fresh(&input.four_hour, FOUR_HOUR_MS);
        let four_hour_is_old = four_hour.is_empty() && !input.four_hour.is_empty();
        if four_hour.len() < 2 {
            four_hour = aggregate_klines(&setup, setup_tf_ms, FOUR_HOUR_MS);
        }

        let btc_setup = fresh(&input.btc_setup, setup_tf_ms);
        let btc_trigger = fresh(&input.btc_trigger, trigger_tf_ms);
        let btc_above_1h_ema = btc_above_1h_ema(&btc_setup, setup_tf_ms)
            .or_else(|| btc_above_1h_ema(&btc_trigger, trigger_tf_ms));
        let btc = [btc_setup, btc_trigger, fresh(&input.btc_four_hour, FOUR_HOUR_MS)]
            .into_iter()
            .find(|bars| !bars.is_empty())
            .unwrap_or_default();

        Ok(Self {
            trigger: fresh(&input.trigger, trigger_tf_ms),
            setup_tf_ms,
            trigger_tf_ms,
            setup,
            four_hour,
            four_hour_is_old,
            btc,
            btc_above_1h_ema,
        })
    }

    /// The bars of the two steps: where the anomaly bar is in the setup series, and the confirming
    /// bar.
    ///
    /// The confirming bar is the newest closed trigger bar. The anomaly bar is the newest setup bar
    /// that had closed when the confirming bar opened, so step 2 is always later than step 1.
    fn step_bars(&self) -> Result<(usize, Option<Kline>), String> {
        // The anomaly bar can be the one before the last, and needs 48 bars of its own.
        if self.setup.len() < VA_LOOKBACK + 2 {
            return Err(format!(
                "insufficient setup bars: need more than {VA_LOOKBACK} closed bars, got {}",
                self.setup.len()
            ));
        }
        let last = self.setup.len() - 1;
        let setup_close = close_ms(&self.setup[last], self.setup_tf_ms);
        let confirm = self
            .trigger
            .last()
            .copied()
            .filter(|bar| close_ms(bar, self.trigger_tf_ms) >= setup_close);
        let anomaly = match confirm {
            Some(bar) if setup_close > bar.time as i64 => last - 1,
            _ => last,
        };
        Ok((anomaly, confirm))
    }
}

/// How the rule reads in one direction.
#[derive(Clone, Copy, Default)]
struct SideRead {
    /// `1` long, `-1` short, `0` neither.
    direction: i8,
    model: Option<&'static str>,
    has_anomaly: bool,
    is_confirmed: bool,
    /// Both steps, a sensible stop and target, and enough overlap of the value areas.
    is_complete: bool,
}

/// Keeps the direction that completes the rule, else the one with an entry model, else the side the
/// anomaly bar is on.
fn choose_side(read: impl Fn(i8) -> SideRead, anomaly_zone: &str) -> SideRead {
    let reads = [read(1), read(-1)];
    reads
        .iter()
        .find(|side| side.is_complete)
        .or_else(|| reads.iter().find(|side| side.model.is_some()))
        .copied()
        .unwrap_or(match anomaly_zone {
            "discount" => reads[0],
            "premium" => reads[1],
            _ => SideRead::default(),
        })
}

/// What to do now. An alt long needs BTC to allow it.
fn action_for(side: &SideRead, streak: StreakState, btc_allows_long: bool) -> &'static str {
    if streak.consecutive_wins.max(streak.consecutive_losses) >= STREAK_PAUSE_THRESHOLD {
        return "PAUSE_TRADING";
    }
    match (side.is_complete, side.direction) {
        (true, 1) if !btc_allows_long => "WATCH",
        (true, 1) => "LONG_SETUP",
        (true, _) => "SHORT_SETUP",
        (false, _) if side.has_anomaly => "WATCH",
        _ => "WAIT",
    }
}

/// Build the snapshot. `Err` for a wrong timeframe, or for setup bars that are too few or too old.
/// A feed that is absent is listed in `missing_feeds`.
pub fn detect(input: &AmtInput) -> Result<AmtSnapshot, String> {
    let candles = Candles::prepare(input)?;
    let (anomaly_index, confirm) = candles.step_bars()?;
    let setup = &candles.setup;
    let last = setup.len() - 1;
    let anomaly = setup[anomaly_index];
    let price = confirm.map_or(setup[last].close, |bar| bar.close);

    // `before` is the value area the anomaly bar traded into. `after` includes that bar, and the
    // levels and the bracket use it.
    let before = value_area(&setup[anomaly_index - VA_LOOKBACK..anomaly_index])
        .ok_or("value area: no profile over the prior 48 setup bars")?;
    let window = &setup[anomaly_index + 1 - VA_LOOKBACK..=anomaly_index];
    let after = value_area(window).ok_or("value area: no profile over the last 48 setup bars")?;
    let ValueArea { val, poc, vah } = after;
    let overlap = va_overlap_pct(before.val, before.vah, val, vah);
    let profile = build_volume_profile(window, VolumeProfileOptions { bins: Some(VA_BINS) })
        .ok_or("volume profile: not built over the last 48 setup bars")?;

    let atr = atr_at(&true_ranges(setup), last).ok_or("atr14: insufficient setup bars")?;
    let delta = bar_delta(&anomaly);
    let tier = volume_tier(anomaly.volume, prior_mean_volume(setup, anomaly_index, VA_LOOKBACK));
    let confirm_delta = confirm.and_then(|bar| bar_delta(&bar));
    let trigger_mean = candles
        .trigger
        .len()
        .checked_sub(1)
        .and_then(|newest| prior_mean_volume(&candles.trigger, newest, STEP2_VOLUME_MEAN_BARS));

    let read = |direction: i8| {
        let model = entry_model(&anomaly, confirm.as_ref(), before, after, atr, direction);
        let has_anomaly = is_exhaustion(&anomaly, tier, atr)
            || is_absorption(&anomaly, tier, delta, direction);
        let is_confirmed = confirm
            .is_some_and(|bar| confirms_direction(&bar, trigger_mean, confirm_delta, direction));
        let has_bracket = model
            .zip(confirm)
            .is_some_and(|(model, bar)| bracket_ok(&anomaly, &bar, model, after, atr, direction));
        let is_complete =
            has_anomaly && is_confirmed && has_bracket && overlap >= VA_OVERLAP_MIN_PCT;
        SideRead { direction, model, has_anomaly, is_confirmed, is_complete }
    };
    let side = choose_side(read, zone_of(anomaly.close, before.poc));

    let zone = zone_of(price, poc);
    let prior_trend = prior_trend_read(&candles.four_hour);
    let event = side.model.unwrap_or(if price > vah { "breakout_lvn" } else { "none" });
    let move_classification = match (prior_trend, zone) {
        ("downtrend_4h", "premium") | ("uptrend_4h", "discount") if side.is_complete => {
            "reversal_confirmed"
        }
        _ if overlap >= VA_OVERLAP_MIN_PCT && event == "none" => "chop",
        _ => "pullback",
    };

    let asset = input.symbol.trim().to_ascii_uppercase();
    let (btc_state, coin_vs_btc_rs) = if candles.btc.is_empty() {
        ("range", "neutral")
    } else {
        (
            btc_state_read(&candles.btc, candles.btc_above_1h_ema),
            coin_vs_btc_read(setup, &candles.btc),
        )
    };
    let btc_allows_long = matches!(asset.as_str(), "BTCUSDT" | "BTCUSD" | "BTC")
        || (candles.btc_above_1h_ema.is_some() && !btc_blocks_longs(btc_state));

    let four_hour = &candles.four_hour;
    let swing_window = &four_hour[four_hour.len().saturating_sub(1 + HTF_STRUCTURE_LOOKBACK)..];
    let swing_high = if swing_window.is_empty() { anomaly.high } else { high_of(swing_window) };

    let mut missing_feeds = MISSING_FEEDS_ALWAYS.to_vec();
    let missing = [
        // `delta_sign` needs it on the setup bar, step 2 on the trigger bar.
        (delta.is_none() || (confirm.is_some() && confirm_delta.is_none()), "taker_buy_volume"),
        (candles.four_hour_is_old, "four_hour_klines"),
        (candles.btc.is_empty(), "btc_klines"),
        (confirm.is_none(), "trigger_klines"),
        (candles.btc_above_1h_ema.is_none(), "btc_1h_ema50"),
    ];
    missing_feeds.extend(missing.iter().filter(|(is_missing, _)| *is_missing).map(|(_, name)| name));

    let newest_close = confirm
        .map_or(0, |bar| close_ms(&bar, candles.trigger_tf_ms))
        .max(close_ms(&setup[last], candles.setup_tf_ms));
    let (low, high) = (low_of(window), high_of(window));

    Ok(AmtSnapshot {
        asset,
        market_cap_tier: market_cap_tier(&input.symbol).into(),
        session: session_of_ms(setup[last].time as i64).into(),
        timeframe_pair: format!("{}_setup_{}_trigger", input.tf_setup, input.tf_trigger),
        htf_structure: htf_structure_read(four_hour).into(),
        prior_trend: prior_trend.into(),
        va_overlap_pct: overlap,
        price,
        levels: AmtLevels {
            vah,
            poc,
            val,
            swing_high,
            weekly_pivot: weekly_pivot(four_hour, setup),
        },
        zone: zone.into(),
        next_lvn_zone: next_lvn_above(&profile, price, VA_BINS, low, high),
        next_hvn_level: next_hvn_above(&profile, price, VA_BINS, low, high),
        event: event.into(),
        vsa_tier: tier.into(),
        delta_sign: delta_sign_of(delta).into(),
        effort_result: effort_result(&anomaly, tier, delta, side.direction, atr).into(),
        move_classification: move_classification.into(),
        entry_gate_step1_anomaly: side.has_anomaly,
        entry_gate_step2_confirm: side.is_confirmed,
        distance_from_val_atr: if atr > 0.0 { (price - val) / atr } else { 0.0 },
        btc_state: btc_state.into(),
        coin_vs_btc_rs: coin_vs_btc_rs.into(),
        btc_dominance_pct: None,
        btc_dominance_trend: None,
        total_mcap_trend: None,
        liquidation_imbalance: None,
        streak_state: input.streak,
        action: action_for(&side, input.streak, btc_allows_long).into(),
        bias: match side.direction {
            1 => "long",
            -1 => "short",
            _ => "neutral",
        }
        .into(),
        missing_feeds: missing_feeds.into_iter().map(String::from).collect(),
        asof_ms: input.asof_ms.unwrap_or(newest_close),
    })
}
