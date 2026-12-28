use crate::market::{build_volume_profile, Kline, VolumeProfileOptions};

use super::bar::*;
use super::context::*;
use super::entry::*;
use super::series::*;
use super::value_area::*;
use super::*;

const TF_30M: i64 = 1_800_000;
const TF_15M: i64 = 900_000;
const BASE_MS: i64 = 1_700_000_000_000;

fn bar(open_ms: i64, open: f64, high: f64, low: f64, close: f64, volume: f64, taker_buy: Option<f64>) -> Kline {
    Kline { time: open_ms as f64, open, high, low, close, volume, taker_buy_volume: taker_buy }
}

/// 49 bars balanced around 100 (value area ~99.83..100.19, POC ~99.99).
fn balanced_base() -> Vec<Kline> {
    let shape = [(100.5, 99.5, 100.0), (100.2, 99.8, 100.0), (100.02, 99.98, 60.0)];
    (0..49)
        .map(|i| {
            let (high, low, volume) = shape[i % 3];
            bar(BASE_MS + i as i64 * TF_30M, 100.0, high, low, 100.0, volume, Some(volume / 2.0))
        })
        .collect()
}

/// The base, then a quiet narrow bar that sweeps VAL and closes back above it.
fn exhaustion_setup() -> Vec<Kline> {
    let mut out = balanced_base();
    out.push(bar(BASE_MS + 49 * TF_30M, 99.8, 99.97, 99.70, 99.95, 10.0, Some(9.0)));
    out
}

/// 25 trigger bars of volume 100, then a strong bar opening at `last_open_ms`.
fn trigger_with(last_open_ms: i64, last: Kline) -> Vec<Kline> {
    let start = last_open_ms - 25 * TF_15M;
    let mut out: Vec<Kline> = (0..25)
        .map(|i| bar(start + i as i64 * TF_15M, 100.0, 100.1, 99.9, 100.0, 100.0, Some(50.0)))
        .collect();
    out.push(last);
    out
}

fn bullish_trigger(last_open_ms: i64) -> Vec<Kline> {
    trigger_with(last_open_ms, bar(last_open_ms, 99.93, 99.985, 99.925, 99.98, 500.0, Some(400.0)))
}

fn bearish_trigger(last_open_ms: i64) -> Vec<Kline> {
    trigger_with(last_open_ms, bar(last_open_ms, 100.07, 100.075, 100.015, 100.02, 500.0, Some(100.0)))
}

/// The first trigger bar that opens after the anomaly bar has closed.
fn trigger_open() -> i64 {
    BASE_MS + 50 * TF_30M
}

/// The base, then a quiet narrow bar that sweeps VAH and closes back below it.
fn premium_setup() -> Vec<Kline> {
    let mut out = balanced_base();
    out.push(bar(BASE_MS + 49 * TF_30M, 100.2, 100.30, 100.03, 100.05, 10.0, Some(2.0)));
    out
}

fn four_hour_uptrend() -> Vec<Kline> {
    (0..20)
        .map(|i| {
            // Ends 1h before the setup series does, as live 4h bars would.
            let t = BASE_MS + (i as i64 - 14) * FOUR_HOUR_MS;
            let base = 80.0 + i as f64;
            bar(t, base, base + 1.0, base - 1.0, base + 0.8, 100.0, Some(50.0))
        })
        .collect()
}

fn btc_series(rising: bool) -> Vec<Kline> {
    (0..140)
        .map(|i| {
            let t = BASE_MS + (i as i64 - 90) * TF_30M;
            let price = if rising { 100.0 + i as f64 * 0.5 } else { 200.0 - i as f64 * 0.5 };
            bar(t, price, price + 0.4, price - 0.4, price, 100.0, Some(50.0))
        })
        .collect()
}

// ── invariant 1: value area overlap ─────────────────────────────────────

#[test]
fn va_overlap_pct_is_intersection_over_union() {
    assert!((va_overlap_pct(100.0, 110.0, 100.0, 110.0) - 100.0).abs() < 1e-12);
    assert!((va_overlap_pct(100.0, 110.0, 110.0, 120.0) - 0.0).abs() < 1e-12);
    // intersection [104,110] = 6, union [100,120] = 20 -> 30 %
    assert!((va_overlap_pct(100.0, 110.0, 104.0, 120.0) - 30.0).abs() < 1e-12);
    assert!(va_overlap_pct(100.0, 110.0, 120.0, 130.0) == 0.0);
    assert!(va_overlap_pct(f64::NAN, 110.0, 100.0, 110.0) == 0.0);
    assert!(va_overlap_pct(110.0, 110.0, 110.0, 110.0) == 0.0);
}

#[test]
fn value_area_over_the_prior_window_is_ordered_val_le_poc_le_vah() {
    let bars = exhaustion_setup();
    let ValueArea { val, poc, vah } = value_area(&bars[1..49]).expect("a profile over 48 bars");
    assert!(val <= poc && poc <= vah, "{val} {poc} {vah}");
    assert!((poc - 99.5).abs() < 1.0, "poc {poc} sits in the base range");
}

// ── invariant 2: HVN / LVN nodes ───────────────────────────────────────

#[test]
fn hvn_and_lvn_nodes_are_read_above_price_from_the_profile_bins() {
    let bars = vec![
        bar(BASE_MS, 100.0, 104.0, 100.0, 104.0, 2000.0, Some(1000.0)),
        bar(BASE_MS + 1, 104.0, 110.0, 104.0, 110.0, 60.0, Some(30.0)),
        bar(BASE_MS + 2, 110.0, 116.0, 110.0, 116.0, 2600.0, Some(1300.0)),
        bar(BASE_MS + 3, 116.0, 120.0, 116.0, 120.0, 5000.0, Some(2500.0)),
        bar(BASE_MS + 4, 100.0, 120.0, 100.0, 120.0, 0.0, Some(0.0)),
    ];
    let profile = build_volume_profile(&bars, VolumeProfileOptions { bins: Some(10) }).expect("profile");
    // 10 bins of height 2 over 100..120: bins [116,120) hold 2500 each (bar 3), so
    // HVN bins are >= 1650 and LVN bins <= 375 (bins [104,110) hold 20 each).
    let hvn = next_hvn_above(&profile, 101.0, 10, 100.0, 120.0);
    assert!(matches!(hvn, Some(p) if (p - 118.0).abs() < 1e-9), "hvn {hvn:?}");
    assert_eq!(next_lvn_above(&profile, 101.0, 10, 100.0, 120.0), Some([104.0, 110.0]));
    assert_eq!(next_lvn_above(&profile, 111.0, 10, 100.0, 120.0), None, "no LVN above 111");
    assert_eq!(next_hvn_above(&profile, 121.0, 10, 100.0, 120.0), None, "no HVN above 121");
}

// ── invariant 3: VSA tier, effort vs result, 2-step gate ───────────────

#[test]
fn volume_tier_thresholds_match_the_backtest() {
    assert_eq!(volume_tier(74.0, Some(100.0)), "low");
    assert_eq!(volume_tier(75.0, Some(100.0)), "average");
    assert_eq!(volume_tier(149.0, Some(100.0)), "average");
    assert_eq!(volume_tier(150.0, Some(100.0)), "high");
    assert_eq!(volume_tier(299.0, Some(100.0)), "high");
    assert_eq!(volume_tier(300.0, Some(100.0)), "extreme_high");
    assert_eq!(volume_tier(999.0, None), "average");
    assert_eq!(volume_tier(999.0, Some(0.0)), "average");
}

#[test]
fn exhaustion_is_low_volume_and_narrow_range_absorption_is_high_volume_opposing_delta_small_body() {
    let atr = 1.0;
    let narrow = bar(BASE_MS, 99.0, 99.1, 98.8, 99.0, 10.0, Some(5.0));
    assert!(is_exhaustion(&narrow, "low", atr));
    assert!(!is_exhaustion(&narrow, "average", atr));
    let wide = bar(BASE_MS, 98.0, 99.0, 98.0, 99.0, 10.0, Some(5.0));
    assert!(!is_exhaustion(&wide, "low", atr), "range 1.0 is not < 0.8 ATR");
    assert_eq!(effort_result(&narrow, "low", Some(0.0), 1, atr), "exhaustion");
    // Absorption against a long: high volume, negative delta >= 20% of volume, body <= 50% of range.
    let absorb = bar(BASE_MS, 100.0, 100.4, 99.6, 99.8, 500.0, Some(100.0));
    assert!(is_absorption(&absorb, "high", Some(-300.0), 1));
    assert!(is_absorption(&absorb, "extreme_high", Some(-300.0), 1));
    assert!(!is_absorption(&absorb, "high", Some(300.0), 1), "delta must oppose the long");
    assert!(is_absorption(&absorb, "high", Some(300.0), -1), "same delta supports a short");
    assert!(!is_absorption(&absorb, "high", Some(-90.0), 1), "|delta| < 20 % of volume");
    assert!(!is_absorption(&absorb, "average", Some(-300.0), 1), "average volume is not absorption");
    let big_body = bar(BASE_MS, 100.0, 101.0, 99.6, 100.9, 500.0, Some(100.0));
    assert!(!is_absorption(&big_body, "high", Some(-300.0), 1), "body > 50 % of range");
    assert_eq!(effort_result(&absorb, "high", Some(-300.0), 1, atr), "absorption");
}

#[test]
fn continuation_needs_a_solid_body_and_agreeing_delta() {
    let up = bar(BASE_MS, 100.0, 101.0, 99.9, 100.9, 500.0, Some(400.0));
    assert!(is_continuation(&up, "high", Some(300.0)));
    assert!(!is_continuation(&up, "high", Some(-300.0)));
    assert!(!is_continuation(&up, "average", Some(300.0)));
    let down = bar(BASE_MS, 101.0, 101.1, 100.0, 100.1, 500.0, Some(100.0));
    assert!(is_continuation(&down, "extreme_high", Some(-300.0)));
    assert_eq!(effort_result(&up, "high", Some(300.0), 1, 1.0), "continuation");
    assert_eq!(effort_result(&up, "average", Some(300.0), 1, 1.0), "neutral");
}

#[test]
fn step2_needs_volume_above_the_prior_mean_solid_body_and_confirming_delta() {
    let up = bar(BASE_MS, 100.0, 100.9, 99.9, 100.7, 500.0, Some(400.0));
    assert!(confirms_direction(&up, Some(100.0), Some(300.0), 1));
    assert!(!confirms_direction(&up, Some(600.0), Some(300.0), 1), "volume not above the mean");
    assert!(!confirms_direction(&up, Some(100.0), Some(-300.0), 1), "delta sign wrong");
    assert!(!confirms_direction(&up, Some(100.0), Some(300.0), -1));
    assert!(!confirms_direction(&up, None, Some(300.0), 1));
    let weak_body = bar(BASE_MS, 100.0, 101.0, 99.0, 100.2, 500.0, Some(400.0));
    assert!(!confirms_direction(&weak_body, Some(100.0), Some(300.0), 1), "body < 60 % of range");
    let down = bar(BASE_MS, 100.9, 101.0, 100.1, 100.3, 500.0, Some(100.0));
    assert!(confirms_direction(&down, Some(100.0), Some(-300.0), -1));
}

#[test]
fn delta_is_two_taker_buy_minus_volume_and_missing_is_none() {
    let b = bar(BASE_MS, 1.0, 2.0, 0.5, 1.5, 100.0, Some(70.0));
    assert_eq!(bar_delta(&b), Some(40.0));
    let missing = bar(BASE_MS, 1.0, 2.0, 0.5, 1.5, 100.0, None);
    assert_eq!(bar_delta(&missing), None);
    assert_eq!(delta_sign_of(Some(1.0)), "positive");
    assert_eq!(delta_sign_of(Some(-1.0)), "negative");
    assert_eq!(delta_sign_of(Some(0.0)), "neutral");
    assert_eq!(delta_sign_of(None), "neutral");
}

#[test]
fn zone_is_discount_below_poc_premium_above_and_equilibrium_at_it() {
    assert_eq!(zone_of(99.0, 100.0), "discount");
    assert_eq!(zone_of(100.0, 100.0), "equilibrium");
    assert_eq!(zone_of(101.0, 100.0), "premium");
}

// ── invariant 5: session ───────────────────────────────────────────────

#[test]
fn session_windows_follow_the_utc_hour_with_declared_precedence() {
    let day = (BASE_MS / 86_400_000) * 86_400_000; // a UTC midnight
    let at = |h: i64| day + h * HOUR_MS;
    assert_eq!(session_of_ms(at(0)), "asian");
    assert_eq!(session_of_ms(at(6)), "asian");
    assert_eq!(session_of_ms(at(7)), "london", "07:00 belongs to london");
    assert_eq!(session_of_ms(at(12)), "london");
    assert_eq!(session_of_ms(at(13)), "new_york", "13:00 belongs to new_york");
    assert_eq!(session_of_ms(at(21)), "new_york");
    assert_eq!(session_of_ms(at(22)), "asian", "22:00-24:00 is asian");
    assert_eq!(session_of_ms(at(23)), "asian");
    assert_eq!(session_of_ms(at(24)), "asian", "next day 00:00");
}

// ── market-cap tier ───────────────────────────────────────────────────

#[test]
fn market_cap_tier_uses_the_static_table_and_never_guesses() {
    assert_eq!(market_cap_tier("BTCUSDT"), "large_cap");
    assert_eq!(market_cap_tier("ETHUSDT"), "large_cap");
    assert_eq!(market_cap_tier("SOLUSDT"), "large_cap");
    assert_eq!(market_cap_tier("xrpusdt"), "large_cap");
    assert_eq!(market_cap_tier("BNBUSDT"), "large_cap");
    assert_eq!(market_cap_tier("DOGEUSDT"), "large_cap");
    assert_eq!(market_cap_tier("ADAUSD"), "large_cap");
    assert_eq!(market_cap_tier("PEPEUSDT"), "unknown");
    assert_eq!(market_cap_tier(""), "unknown");
}

// ── timeframe parsing & aggregation ───────────────────────────────────

#[test]
fn timeframe_ms_parses_binance_labels_and_rejects_junk() {
    assert_eq!(timeframe_ms("15m"), Some(900_000));
    assert_eq!(timeframe_ms("30m"), Some(1_800_000));
    assert_eq!(timeframe_ms("4h"), Some(4 * HOUR_MS));
    assert_eq!(timeframe_ms("1d"), Some(24 * HOUR_MS));
    assert_eq!(timeframe_ms("7h"), Some(7 * HOUR_MS));
    assert_eq!(timeframe_ms("0m"), None);
    assert_eq!(timeframe_ms("abc"), None);
}

#[test]
fn aggregation_drops_partial_buckets_and_keeps_full_ones() {
    let start = (BASE_MS / FOUR_HOUR_MS) * FOUR_HOUR_MS;
    let bars: Vec<Kline> = (0..10)
        .map(|i| {
            bar(
                start + i as i64 * TF_30M,
                100.0 + i as f64,
                101.0 + i as f64,
                99.0 + i as f64,
                100.5 + i as f64,
                10.0,
                Some(4.0),
            )
        })
        .collect();
    let agg = aggregate_klines(&bars, TF_30M, FOUR_HOUR_MS);
    assert_eq!(agg.len(), 1, "8 of 10 bars form one complete 4h bucket, the partial tail is dropped");
    assert_eq!(agg[0].time, start as f64);
    assert_eq!(agg[0].open, 100.0);
    assert_eq!(agg[0].close, 100.5 + 7.0);
    assert_eq!(agg[0].volume, 80.0);
    assert_eq!(agg[0].taker_buy_volume, Some(32.0));
    // A bucket with one child missing its taker volume sums to None, never a guess.
    let mut holed = bars.clone();
    holed[3].taker_buy_volume = None;
    let agg = aggregate_klines(&holed, TF_30M, FOUR_HOUR_MS);
    assert_eq!(agg[0].taker_buy_volume, None);
}

// ── causality ──────────────────────────────────────────────────────────

#[test]
fn appending_future_bars_after_asof_never_changes_the_snapshot() {
    let mut setup = exhaustion_setup();
    let mut trigger = bullish_trigger(trigger_open());
    let mut h4 = four_hour_uptrend();
    let mut btc = btc_series(true);
    let asof = trigger_open() + TF_15M;
    let input = AmtInput::new("SOLUSDT", setup.clone(), trigger.clone(), h4.clone())
        .with_btc(btc.clone(), Vec::new(), Vec::new())
        .with_asof(asof);
    let before = detect(&input).expect("snapshot");

    for i in 0..30 {
        setup.push(bar(BASE_MS + (50 + i) as i64 * TF_30M, 500.0, 700.0, 1.0, 650.0, 999_999.0, Some(1.0)));
        trigger.push(bar(asof + i as i64 * TF_15M, 500.0, 700.0, 1.0, 650.0, 999_999.0, Some(1.0)));
        h4.push(bar(BASE_MS + 50 * TF_30M + i as i64 * FOUR_HOUR_MS, 500.0, 700.0, 1.0, 650.0, 999_999.0, Some(1.0)));
        btc.push(bar(BASE_MS + (50 + i) as i64 * TF_30M, 1.0, 2.0, 0.5, 1.0, 999_999.0, Some(1.0)));
    }
    let after_input = AmtInput::new("SOLUSDT", setup, trigger, h4)
        .with_btc(btc, Vec::new(), Vec::new())
        .with_asof(asof);
    let after = detect(&after_input).expect("snapshot");
    assert_eq!(before, after, "appending future bars must not change a single field");
    assert_eq!(
        serde_json::to_string(&before).expect("json"),
        serde_json::to_string(&after).expect("json"),
        "the serialized snapshot must be bitwise equal"
    );
}

#[test]
fn bars_whose_close_is_after_asof_are_dropped_before_any_read() {
    let setup = exhaustion_setup();
    // asof is exactly the close of bar 48: bar 49 (the read bar) is not closed yet.
    let asof = BASE_MS + 49 * TF_30M;
    let kept = prepare_series(&setup, TF_30M, Some(asof));
    assert_eq!(kept.len(), 49);
    assert_eq!(kept.last().map(|k| k.time as i64), Some(BASE_MS + 48 * TF_30M));
    // With no asof, every bar is kept.
    assert_eq!(prepare_series(&setup, TF_30M, None).len(), 50);
}

// ── missing feeds ──────────────────────────────────────────────────────

#[test]
fn missing_taker_volume_yields_neutral_delta_and_a_missing_feeds_entry() {
    let setup: Vec<Kline> = exhaustion_setup()
        .into_iter()
        .map(|k| Kline { taker_buy_volume: None, ..k })
        .collect();
    let trigger: Vec<Kline> = bullish_trigger(trigger_open())
        .into_iter()
        .map(|k| Kline { taker_buy_volume: None, ..k })
        .collect();
    let input = AmtInput::new("SOLUSDT", setup, trigger, four_hour_uptrend());
    let snap = detect(&input).expect("snapshot");
    assert_eq!(snap.delta_sign, "neutral");
    assert!(snap.missing_feeds.iter().any(|f| f == "taker_buy_volume"));
    assert!(!snap.entry_gate_step2_confirm, "no delta, no confirmation");
    for feed in MISSING_FEEDS_ALWAYS {
        assert!(snap.missing_feeds.iter().any(|f| f == feed), "{feed} listed");
    }
    assert!(snap.btc_dominance_pct.is_none());
    assert!(snap.btc_dominance_trend.is_none());
    assert!(snap.total_mcap_trend.is_none());
    assert!(snap.liquidation_imbalance.is_none());
}

// ── streak circuit breaker ────────────────────────────────────────────

#[test]
fn three_wins_or_three_losses_force_pause_trading() {
    let setup = exhaustion_setup();
    let trigger = bullish_trigger(trigger_open());
    let h4 = four_hour_uptrend();
    for (wins, losses) in [(3u32, 0u32), (0, 3), (4, 0), (0, 5)] {
        let input = AmtInput::new("SOLUSDT", setup.clone(), trigger.clone(), h4.clone())
            .with_streak(wins, losses);
        let snap = detect(&input).expect("snapshot");
        assert_eq!(snap.action, "PAUSE_TRADING", "{wins}/{losses}");
        assert_eq!(snap.streak_state.consecutive_wins, wins);
        assert_eq!(snap.streak_state.consecutive_losses, losses);
    }
    let calm = AmtInput::new("SOLUSDT", setup, trigger, h4).with_streak(2, 2);
    assert_ne!(detect(&calm).expect("snapshot").action, "PAUSE_TRADING");
}

// ── full snapshot: gate, action, JSON schema ──────────────────────────

#[test]
fn discount_exhaustion_plus_confirming_trigger_is_a_long_setup() {
    let input = AmtInput::new(
        "SOLUSDT",
        exhaustion_setup(),
        bullish_trigger(trigger_open()),
        four_hour_uptrend(),
    );
    // With no BTC series the long is not assumed safe: it stays WATCH.
    let blind = detect(&input).expect("snapshot");
    assert_eq!((blind.action.as_str(), blind.btc_state.as_str()), ("WATCH", "range"));
    assert!(blind.missing_feeds.iter().any(|f| f == "btc_klines"));
    assert!(blind.missing_feeds.iter().any(|f| f == "btc_1h_ema50"));
    let snap = detect(&input.with_btc(btc_series(true), Vec::new(), Vec::new())).expect("snapshot");
    assert_eq!(snap.zone, "discount");
    assert_eq!(snap.vsa_tier, "low");
    assert_eq!(snap.delta_sign, "positive");
    assert_eq!(snap.effort_result, "exhaustion");
    assert!(snap.entry_gate_step1_anomaly);
    assert!(snap.entry_gate_step2_confirm);
    assert_eq!(snap.action, "LONG_SETUP");
    assert_eq!(snap.bias, "long");
    assert_eq!(snap.market_cap_tier, "large_cap");
    assert_eq!(snap.timeframe_pair, "30m_setup_15m_trigger");
    assert_eq!(snap.prior_trend, "uptrend_4h");
    assert_eq!(snap.asof_ms, trigger_open() + TF_15M);
    assert!(snap.distance_from_val_atr > 0.0, "price reclaimed VAL");
    assert_eq!(snap.event, "val_sweep_reclaimed");
    assert_eq!(snap.move_classification, "reversal_confirmed", "uptrend_4h into discount");
}

#[test]
fn step1_without_step2_is_watch_and_no_step1_is_wait() {
    // Trigger with no volume expansion and no body: step 2 fails.
    let start = trigger_open() - 24 * TF_15M;
    let weak_trigger: Vec<Kline> = (0..25)
        .map(|i| bar(start + i as i64 * TF_15M, 98.5, 98.6, 98.4, 98.5, 100.0, Some(50.0)))
        .collect();
    let input = AmtInput::new("SOLUSDT", exhaustion_setup(), weak_trigger, four_hour_uptrend());
    let snap = detect(&input).expect("snapshot");
    assert!(snap.entry_gate_step1_anomaly);
    assert!(!snap.entry_gate_step2_confirm);
    assert_eq!(snap.action, "WATCH");

    // A read bar above the POC with a wide range: no exhaustion, no absorption -> WAIT.
    let mut flat = exhaustion_setup();
    let last = flat.len() - 1;
    flat[last] = bar(BASE_MS + 49 * TF_30M, 100.1, 101.0, 100.0, 100.6, 10.0, Some(5.0));
    let input = AmtInput::new("SOLUSDT", flat, bullish_trigger(trigger_open()), four_hour_uptrend());
    let snap = detect(&input).expect("snapshot");
    assert!(!snap.entry_gate_step1_anomaly, "range 1.0 is not < 0.8 ATR: not exhaustion");
    assert_eq!(snap.action, "WAIT");
}

#[test]
fn premium_exhaustion_plus_bearish_trigger_is_a_short_setup() {
    let input = AmtInput::new(
        "SOLUSDT",
        premium_setup(),
        bearish_trigger(trigger_open()),
        four_hour_uptrend(),
    );
    let snap = detect(&input).expect("snapshot");
    assert_eq!(snap.zone, "premium");
    assert_eq!(snap.delta_sign, "negative");
    assert_eq!(snap.vsa_tier, "low");
    assert_eq!(snap.effort_result, "exhaustion");
    assert!(snap.entry_gate_step1_anomaly, "exhaustion at premium");
    assert!(snap.entry_gate_step2_confirm);
    assert_eq!(snap.action, "SHORT_SETUP");
    assert_eq!(snap.bias, "short");
}

#[test]
fn btc_aggressive_selloff_blocks_alt_longs_but_never_shorts_or_btc_itself() {
    let falling_btc = btc_series(false);
    let long_input = AmtInput::new(
        "SOLUSDT",
        exhaustion_setup(),
        bullish_trigger(trigger_open()),
        four_hour_uptrend(),
    )
    .with_btc(falling_btc.clone(), Vec::new(), Vec::new());
    let long_snap = detect(&long_input).expect("snapshot");
    assert_eq!(long_snap.btc_state, "aggressive_selloff");
    assert!(long_snap.entry_gate_step1_anomaly && long_snap.entry_gate_step2_confirm);
    assert_eq!(long_snap.action, "WATCH", "a selloff blocks the alt long");

    let btc_input = AmtInput::new(
        "BTCUSDT",
        exhaustion_setup(),
        bullish_trigger(trigger_open()),
        four_hour_uptrend(),
    )
    .with_btc(falling_btc.clone(), Vec::new(), Vec::new());
    assert_eq!(detect(&btc_input).expect("snapshot").action, "LONG_SETUP", "BTC is not blocked by its own state");

    let short_input = AmtInput::new(
        "SOLUSDT",
        premium_setup(),
        bearish_trigger(trigger_open()),
        four_hour_uptrend(),
    )
    .with_btc(falling_btc, Vec::new(), Vec::new());
    let short_snap = detect(&short_input).expect("snapshot");
    assert_eq!(short_snap.btc_state, "aggressive_selloff");
    assert_eq!(short_snap.action, "SHORT_SETUP", "a selloff never blocks shorts");
}

#[test]
fn btc_state_rising_series_is_not_a_selloff_and_btc_blocks_only_alts() {
    let rising = btc_series(true);
    let state = btc_state_read(&rising, btc_above_1h_ema(&rising, TF_30M));
    assert_eq!(state, "impulse_up_no_first_pullback", "a +19 % run with no ATR pullback");
    assert!(!btc_blocks_longs(state));
    assert!(btc_blocks_longs("aggressive_selloff"));
    assert_eq!(btc_state_read(&[], btc_above_1h_ema(&[], TF_30M)), "range");
    assert_eq!(btc_state_read(&rising[..30], btc_above_1h_ema(&rising[..30], TF_30M)), "range", "too short for the 48-bar return");
    // The falling tape's 48-bar return is far below -3 %: a selloff.
    let falling = btc_series(false);
    assert_eq!(btc_state_read(&falling, btc_above_1h_ema(&falling, TF_30M)), "aggressive_selloff");
    // The coin rallying while BTC drifts reads as outperforming.
    let coin: Vec<Kline> = (0..70)
        .map(|i| bar(BASE_MS + i as i64 * TF_30M, 100.0 + i as f64 * 2.0, 101.0 + i as f64 * 2.0, 99.0 + i as f64 * 2.0, 100.5 + i as f64 * 2.0, 100.0, Some(50.0)))
        .collect();
    assert_eq!(coin_vs_btc_read(&coin, &rising), "outperforming");
    assert_eq!(coin_vs_btc_read(&rising, &coin), "lagging");
    assert_eq!(coin_vs_btc_read(&coin, &coin), "neutral");
}

#[test]
fn btc_just_under_its_ema_blocks_longs_without_being_called_a_selloff() {
    // Flat, then a hair under the average: no selloff, but still no long.
    let drift: Vec<Kline> = (0..140)
        .map(|i| {
            let price = if i == 139 { 99.99 } else { 100.0 };
            bar(BASE_MS + i as i64 * TF_30M, price, 100.1, 99.9, price, 100.0, Some(50.0))
        })
        .collect();
    let state = btc_state_read(&drift, Some(false));
    assert_eq!(state, "below_1h_ema50");
    assert!(btc_blocks_longs(state));
}

#[test]
fn candles_that_ended_long_before_asof_are_refused_not_read_as_live() {
    let live = AmtInput::new("SOLUSDT", exhaustion_setup(), bullish_trigger(trigger_open()), four_hour_uptrend())
        .with_btc(btc_series(true), Vec::new(), Vec::new());
    let asof = trigger_open() + TF_15M;
    assert_eq!(detect(&live.clone().with_asof(asof)).expect("live").action, "LONG_SETUP");
    let old = detect(&live.with_asof(asof + 365 * 86_400_000)).expect_err("a year old");
    assert!(old.contains("stale"), "{old}");
}

#[test]
fn an_old_trigger_series_confirms_nothing() {
    // The setup series is still fresh 45 minutes on; the 15m trigger is not.
    let input = AmtInput::new("SOLUSDT", exhaustion_setup(), bullish_trigger(trigger_open()), four_hour_uptrend())
        .with_btc(btc_series(true), Vec::new(), Vec::new())
        .with_asof(trigger_open() + TF_15M + 45 * 60_000);
    let snap = detect(&input).expect("snapshot");
    assert_eq!(snap.action, "WATCH");
    assert!(!snap.entry_gate_step2_confirm);
    assert!(snap.missing_feeds.iter().any(|f| f == "trigger_klines"), "{:?}", snap.missing_feeds);
}

#[test]
fn an_old_four_hour_series_is_named_as_missing() {
    let mut old = four_hour_uptrend();
    for k in &mut old {
        k.time -= 60.0 * 86_400_000.0;
    }
    let input = AmtInput::new("SOLUSDT", exhaustion_setup(), bullish_trigger(trigger_open()), old).with_asof(trigger_open() + TF_15M);
    let snap = detect(&input).expect("snapshot");
    assert!(snap.missing_feeds.iter().any(|f| f == "four_hour_klines"), "{:?}", snap.missing_feeds);
}

#[test]
fn an_old_btc_series_does_not_unlock_an_alt_long() {
    let mut btc = btc_series(true);
    for k in &mut btc {
        k.time -= 90.0 * 86_400_000.0;
    }
    let input = AmtInput::new("SOLUSDT", exhaustion_setup(), bullish_trigger(trigger_open()), four_hour_uptrend())
        .with_btc(btc, Vec::new(), Vec::new())
        .with_asof(trigger_open() + TF_15M);
    let snap = detect(&input).expect("snapshot");
    assert_eq!(snap.action, "WATCH");
    assert!(snap.missing_feeds.iter().any(|f| f == "btc_klines"), "{:?}", snap.missing_feeds);
}

#[test]
fn a_reversal_is_confirmed_only_by_a_completed_setup() {
    let input = AmtInput::new("SOLUSDT", exhaustion_setup(), Vec::new(), four_hour_uptrend());
    let snap = detect(&input).expect("snapshot");
    assert_eq!(snap.zone, "discount");
    assert!(!snap.entry_gate_step2_confirm);
    assert_ne!(snap.move_classification, "reversal_confirmed", "nothing confirmed it");
}

#[test]
fn a_healthy_pullback_off_a_strong_run_is_healthy_pullback_complete() {
    let mut run: Vec<Kline> = (0..60)
        .map(|i| {
            let t = BASE_MS + i as i64 * TF_30M;
            let price = 100.0 + i as f64 * 0.5;
            bar(t, price, price + 0.4, price - 0.4, price, 100.0, Some(50.0))
        })
        .collect();
    let top = run.last().map(|k| k.high).unwrap_or(0.0);
    // A pullback of ~1.2 ATR (ATR ~ 0.8) from the window high.
    let t = BASE_MS + 60 * TF_30M;
    run.push(bar(t, top - 0.2, top, top - 1.2, top - 1.0, 100.0, Some(50.0)));
    assert_eq!(btc_state_read(&run, btc_above_1h_ema(&run, TF_30M)), "healthy_pullback_complete");
}

#[test]
fn four_hour_series_is_derived_from_the_setup_series_when_not_given() {
    let start = (BASE_MS / FOUR_HOUR_MS) * FOUR_HOUR_MS;
    let setup: Vec<Kline> = (0..120)
        .map(|i| {
            let t = start + i as i64 * TF_30M;
            let price = 100.0 + i as f64 * 0.1;
            bar(t, price, price + 0.2, price - 0.2, price + 0.1, 100.0, Some(50.0))
        })
        .collect();
    let agg = aggregate_klines(&setup, TF_30M, FOUR_HOUR_MS);
    assert_eq!(agg.len(), 15, "120 x 30m = 15 complete 4h bars");
    let input = AmtInput::new("SOLUSDT", setup.clone(), setup, Vec::new());
    let snap = detect(&input).expect("snapshot");
    assert_eq!(snap.prior_trend, "uptrend_4h");
}

#[test]
fn snapshot_json_has_exactly_the_handoff_field_names() {
    let input = AmtInput::new(
        "SOLUSDT",
        exhaustion_setup(),
        bullish_trigger(trigger_open()),
        four_hour_uptrend(),
    );
    let snap = detect(&input).expect("snapshot");
    let value = serde_json::to_value(&snap).expect("json");
    let obj = value.as_object().expect("object");
    let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
    keys.sort_unstable();
    let mut expected = vec![
        "asset", "market_cap_tier", "session", "timeframe_pair", "htf_structure",
        "prior_trend", "va_overlap_pct", "price", "levels", "zone", "next_lvn_zone",
        "next_hvn_level", "event", "vsa_tier", "delta_sign", "effort_result",
        "move_classification", "entry_gate_step1_anomaly", "entry_gate_step2_confirm",
        "distance_from_val_atr", "btc_state", "coin_vs_btc_rs", "btc_dominance_pct",
        "btc_dominance_trend", "total_mcap_trend", "liquidation_imbalance", "streak_state",
        "action", "bias", "missing_feeds", "asof_ms",
    ];
    expected.sort_unstable();
    assert_eq!(keys, expected);
    let level_keys: Vec<&str> = obj["levels"].as_object().expect("levels").keys().map(String::as_str).collect();
    for key in ["vah", "poc", "val", "swing_high", "weekly_pivot"] {
        assert!(level_keys.contains(&key), "levels.{key}");
    }
    assert_eq!(obj["btc_dominance_pct"], serde_json::Value::Null);
    assert_eq!(obj["btc_dominance_trend"], serde_json::Value::Null);
    assert_eq!(obj["total_mcap_trend"], serde_json::Value::Null);
    assert_eq!(obj["liquidation_imbalance"], serde_json::Value::Null);
    assert!(obj["streak_state"].get("consecutive_wins").is_some());
    assert!(obj["streak_state"].get("consecutive_losses").is_some());
    assert!(obj["levels"]["val"].as_f64().expect("val") <= obj["levels"]["poc"].as_f64().expect("poc"));
    assert!(obj["levels"]["poc"].as_f64().expect("poc") <= obj["levels"]["vah"].as_f64().expect("vah"));
}

#[test]
fn too_few_setup_bars_is_a_named_error() {
    let few: Vec<Kline> = (0..20)
        .map(|i| bar(BASE_MS + i as i64 * TF_30M, 100.0, 101.0, 99.0, 100.0, 10.0, Some(5.0)))
        .collect();
    let input = AmtInput::new("SOLUSDT", few, Vec::new(), Vec::new());
    let err = detect(&input).expect_err("too few bars");
    assert!(err.contains("insufficient setup bars"), "{err}");
}

#[test]
fn unsupported_timeframe_labels_are_named_errors() {
    let setup = exhaustion_setup();
    let mut input = AmtInput::new("SOLUSDT", setup.clone(), setup, Vec::new());
    input.tf_setup = "7x".to_string();
    let err = detect(&input).expect_err("bad setup tf");
    assert!(err.contains("unsupported setup timeframe"), "{err}");
    let mut input = AmtInput::new("SOLUSDT", exhaustion_setup(), exhaustion_setup(), Vec::new());
    input.tf_trigger = "0m".to_string();
    let err = detect(&input).expect_err("bad trigger tf");
    assert!(err.contains("unsupported trigger timeframe"), "{err}");
}

#[test]
fn a_confirming_bar_inside_the_anomaly_bar_is_not_a_later_bar() {
    // The trigger bar is the second half of setup bar 49, so it cannot confirm bar 49.
    let inside = BASE_MS + 49 * TF_30M + TF_15M;
    let input = AmtInput::new("BTCUSDT", exhaustion_setup(), bullish_trigger(inside), four_hour_uptrend());
    let snap = detect(&input).expect("snapshot");
    assert_ne!(snap.action, "LONG_SETUP");
    assert_ne!(snap.event, "val_sweep_reclaimed", "the read moves back to bar 48");
}

#[test]
fn an_anomaly_without_an_entry_model_is_never_a_setup() {
    let mut setup = exhaustion_setup();
    // Same quiet bar in discount, but it never swept VAL.
    setup[49] = bar(BASE_MS + 49 * TF_30M, 99.9, 99.97, 99.86, 99.95, 10.0, Some(9.0));
    let input = AmtInput::new("BTCUSDT", setup, bullish_trigger(trigger_open()), four_hour_uptrend());
    let snap = detect(&input).expect("snapshot");
    assert!(snap.entry_gate_step1_anomaly && snap.entry_gate_step2_confirm);
    assert_eq!((snap.event.as_str(), snap.action.as_str()), ("none", "WATCH"));
}

#[test]
fn entry_model_reads_sweeps_and_retests_in_both_directions() {
    let va = ValueArea { val: 100.0, poc: 105.0, vah: 110.0 };
    let model = |a: &Kline, c: Option<&Kline>, d: i8| entry_model(a, c, va, va, 1.0, d);
    let sweep = bar(BASE_MS, 100.5, 103.0, 99.0, 102.0, 100.0, Some(50.0));
    assert_eq!(model(&sweep, None, 1), Some("val_sweep_reclaimed"));
    let reject = bar(BASE_MS, 109.0, 112.0, 108.0, 109.0, 100.0, Some(50.0));
    assert_eq!(model(&reject, None, -1), Some("vah_sweep_rejected"));
    let extended = bar(BASE_MS, 107.0, 108.0, 106.0, 107.5, 100.0, Some(50.0));
    let retest = bar(BASE_MS, 105.5, 107.0, 104.5, 106.5, 100.0, Some(80.0));
    assert_eq!(model(&extended, Some(&retest), 1), Some("poc_retest"));
    assert_eq!(model(&extended, None, 1), None, "a retest needs the later bar to sweep the POC");
    assert_eq!(model(&extended, Some(&extended), 1), None);
    let low_side = bar(BASE_MS, 103.0, 104.0, 102.0, 102.5, 100.0, Some(50.0));
    let retest_down = bar(BASE_MS, 104.5, 105.5, 103.0, 103.5, 100.0, Some(20.0));
    assert_eq!(model(&low_side, Some(&retest_down), -1), Some("poc_retest"));
}

#[test]
fn move_classification_is_chop_in_balance_and_reversal_on_trend_into_opposite_zone() {
    let input = AmtInput::new(
        "SOLUSDT",
        exhaustion_setup(),
        bullish_trigger(trigger_open()),
        four_hour_uptrend(),
    );
    let snap = detect(&input).expect("snapshot");
    assert_eq!(snap.move_classification, "reversal_confirmed", "uptrend_4h + discount");
    // Under a 4h downtrend, a discount bar that swept nothing while the value
    // areas overlap is acceptance = chop.
    let downtrend: Vec<Kline> = four_hour_uptrend()
        .into_iter()
        .rev()
        .enumerate()
        .map(|(i, k)| {
            let t = BASE_MS - (20 - i) as i64 * FOUR_HOUR_MS;
            Kline { time: t as f64, ..k }
        })
        .collect();
    assert_eq!(prior_trend_read(&downtrend), "downtrend_4h");
    let mut quiet = exhaustion_setup();
    quiet[49] = bar(BASE_MS + 49 * TF_30M, 99.9, 99.97, 99.86, 99.95, 10.0, Some(9.0));
    let input = AmtInput::new(
        "SOLUSDT",
        quiet,
        bullish_trigger(trigger_open()),
        downtrend,
    );
    let snap = detect(&input).expect("snapshot");
    assert!(snap.va_overlap_pct >= VA_OVERLAP_MIN_PCT);
    assert_eq!(snap.move_classification, "chop");
}

#[test]
fn weekly_pivot_reads_the_previous_monday_to_sunday_week() {
    // 2023-11-06 00:00 UTC is a Monday; 4h bars up to that second Saturday, so
    // a week cut on any other day would mix the two price levels.
    let monday = 1_699_228_800_000;
    let bars: Vec<Kline> = (0..75)
        .map(|i| {
            let base = if i < 42 { 100.0 } else { 200.0 };
            bar(monday + i as i64 * FOUR_HOUR_MS, base, base + 3.0, base - 3.0, base, 1.0, None)
        })
        .collect();
    assert_eq!(weekly_pivot(&bars, &bars), 100.0, "only the completed Monday-Sunday week counts");
}

#[test]
fn swing_high_ignores_highs_older_than_the_structure_window() {
    let mut h4 = four_hour_uptrend();
    let first = h4[0].time as i64;
    let mut old: Vec<Kline> = (1..=40).rev().map(|i| bar(first - i * FOUR_HOUR_MS, 100.0, 100.5, 99.5, 100.0, 1.0, None)).collect();
    old[0].high = 900.0;
    old.append(&mut h4);
    let input = AmtInput::new("BTCUSDT", exhaustion_setup(), Vec::new(), old);
    assert!(detect(&input).expect("snapshot").levels.swing_high < 200.0);
}

#[test]
fn a_trigger_longer_than_the_setup_is_a_named_error() {
    let mut input = AmtInput::new("BTCUSDT", exhaustion_setup(), exhaustion_setup(), Vec::new());
    input.tf_setup = "15m".to_string();
    input.tf_trigger = "1h".to_string();
    let err = detect(&input).expect_err("a 1h bar would contain the 15m anomaly bar");
    assert!(err.contains("must not be longer"), "{err}");
}

#[test]
fn a_missing_trigger_series_is_named() {
    let input = AmtInput::new("BTCUSDT", exhaustion_setup(), Vec::new(), four_hour_uptrend());
    let snap = detect(&input).expect("snapshot");
    assert!(snap.missing_feeds.iter().any(|f| f == "trigger_klines"), "{:?}", snap.missing_feeds);
    let input = AmtInput::new("BTCUSDT", exhaustion_setup(), bullish_trigger(trigger_open()), four_hour_uptrend());
    let snap = detect(&input).expect("snapshot");
    assert!(!snap.missing_feeds.iter().any(|f| f == "trigger_klines"));
}

#[test]
fn the_btc_filter_is_never_read_from_bars_longer_than_1h() {
    assert_eq!(btc_above_1h_ema(&btc_series(false), FOUR_HOUR_MS), None);
    assert_eq!(btc_above_1h_ema(&btc_series(false), TF_30M), Some(false));
}

#[test]
fn the_next_hvn_is_above_the_price_even_inside_a_node() {
    let bars: Vec<Kline> = (0..48).map(|i| bar(BASE_MS + i as i64 * TF_30M, 100.0, 104.0, 100.0, 102.0, 10.0, None)).collect();
    let profile = build_volume_profile(&bars, VolumeProfileOptions { bins: Some(VA_BINS) }).expect("profile");
    assert!(next_hvn_above(&profile, 101.0, VA_BINS, 100.0, 104.0).is_some_and(|p| p > 101.0));
    assert_eq!(next_hvn_above(&profile, 103.5, VA_BINS, 100.0, 104.0), None, "the node's middle is already below the price");
}

#[test]
fn the_session_is_the_one_the_last_setup_bar_opened_in() {
    let input = AmtInput::new("BTCUSDT", exhaustion_setup(), bullish_trigger(trigger_open()), four_hour_uptrend());
    let snap = detect(&input).expect("snapshot");
    assert_eq!(snap.session, session_of_ms(BASE_MS + 49 * TF_30M));
    // Shift the tape so the setup bar is 06:30-07:00 and the trigger bar opens in London.
    let shift = (6 * HOUR_MS + TF_30M - (BASE_MS + 49 * TF_30M).rem_euclid(24 * HOUR_MS)) as f64;
    let moved = |bars: Vec<Kline>| bars.into_iter().map(|k| Kline { time: k.time + shift, ..k }).collect::<Vec<_>>();
    let input = AmtInput::new("BTCUSDT", moved(exhaustion_setup()), moved(bullish_trigger(trigger_open())), moved(four_hour_uptrend()));
    assert_eq!(detect(&input).expect("snapshot").session, "asian");
}
