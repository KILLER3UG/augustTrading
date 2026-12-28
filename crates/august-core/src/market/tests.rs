use super::*;
use serde_json::Value;

const FIXTURE: &str = include_str!("../../tests/fixtures/market_replay.json");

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

fn expected<'a>(root: &'a Value, name: &str) -> &'a Value {
    &case(root, name)["expected"]
}

fn num(expected: &Value, key: &str) -> f64 {
    expected[key].as_f64().unwrap_or_else(|| panic!("{key} is a number"))
}

fn opt_num(expected: &Value, key: &str) -> Option<f64> {
    expected[key].as_f64()
}

fn kline(time: f64, open: f64, high: f64, low: f64, close: f64, volume: f64) -> Kline {
    Kline::new(time, open, high, low, close, volume)
}

/// 40 flat candles at 100, the same as in the fixture.
fn flat() -> Vec<Kline> {
    (0..40).map(|i| kline(i as f64 * 900_000.0, 100.0, 100.0, 100.0, 100.0, 10.0)).collect()
}

fn trade_input() -> TradeMathInput {
    TradeMathInput {
        direction: Direction::Long,
        entry: 100.0,
        stop_loss: 98.0,
        take_profits: vec![Some(104.0), Some(108.0)],
        equity_usd: Some(10_000.0),
        risk_percent: Some(1.0),
        risk_amount_usd: None,
        leverage: Some(5.0),
        tp_weights: Some(vec![0.5, 0.5]),
    }
}

fn assert_trade_math(case_name: &str, input: &TradeMathInput, candles: &[Kline]) {
    let root = fixture();
    let exp = expected(&root, case_name);
    if exp.is_null() {
        assert_eq!(compute_trade_math(input, candles), None, "{case_name}");
        return;
    }
    let read = compute_trade_math(input, candles).unwrap_or_else(|| panic!("{case_name} produced a read"));

    assert_eq!(read.gross.ratio, num(&exp["gross"], "ratio"));
    assert_eq!(read.gross.risk, num(&exp["gross"], "risk"));
    assert_eq!(read.gross.reward, num(&exp["gross"], "reward"));
    assert_eq!(read.gross.inverted, exp["gross"]["inverted"].as_bool().unwrap());

    assert_eq!(read.costs.cost_r, opt_num(&exp["costs"], "costR"));
    assert_eq!(read.costs.net_reward_r, opt_num(&exp["costs"], "netRewardR"));
    assert_eq!(read.costs.break_even_win_rate_pct, opt_num(&exp["costs"], "breakEvenWinRatePct"));
    assert!(!read.costs.slippage_modeled);

    let sz = &exp["sizing"];
    assert_eq!(read.sizing.available, sz["available"].as_bool().unwrap());
    assert_eq!(read.sizing.risk_usd, opt_num(sz, "riskUsd"));
    assert_eq!(read.sizing.qty, opt_num(sz, "qty"));
    assert_eq!(read.sizing.notional_usd, opt_num(sz, "notionalUsd"));
    assert_eq!(read.sizing.leverage_needed, opt_num(sz, "leverageNeeded"));

    let liq = read.liquidation.expect("liquidation estimate");
    assert_eq!(liq.price, num(&exp["liquidation"], "price"));
    assert_eq!(liq.model, exp["liquidation"]["model"].as_str().unwrap());
    assert_eq!(liq.distance_atr, opt_num(&exp["liquidation"], "distanceAtr"));
    assert!(liq.estimate);

    match (&read.blended_multi_tp, &exp["blendedMultiTp"]) {
        (Some(blended), exp_b) if !exp_b.is_null() => {
            assert_eq!(blended.targets_count, exp_b["targetsCount"].as_u64().unwrap() as usize);
            let weights: Vec<f64> = exp_b["weights"].as_array().unwrap().iter().map(|w| w.as_f64().unwrap()).collect();
            assert_eq!(blended.weights, weights);
            assert_eq!(blended.gross_ratio, num(exp_b, "grossRatio"));
            assert_eq!(blended.net_reward_r, opt_num(exp_b, "netRewardR"));
        }
        (None, exp_b) => assert!(exp_b.is_null()),
        _ => panic!("{case_name}: blendedMultiTp presence mismatch"),
    }

    assert_eq!(read.atr, opt_num(exp, "atr"));
}

#[test]
fn trade_math_fixture_cases() {
    assert_trade_math("trade-math-blended", &trade_input(), &flat());

    assert_trade_math(
        "trade-math-refuse-nan",
        &TradeMathInput { entry: f64::NAN, ..trade_input() },
        &flat(),
    );
    assert_trade_math(
        "trade-math-refuse-negative-stop",
        &TradeMathInput { stop_loss: -1.0, ..trade_input() },
        &flat(),
    );
    assert_trade_math(
        "trade-math-inverted",
        &TradeMathInput { stop_loss: 101.0, take_profits: vec![Some(99.0)], ..trade_input() },
        &flat(),
    );

    let fixed = compute_trade_math(
        &TradeMathInput {
            equity_usd: None,
            risk_amount_usd: Some(50.0),
            stop_loss: 95.0,
            take_profits: vec![Some(115.0)],
            ..trade_input()
        },
        &flat(),
    )
    .expect("fixed risk_amount_usd sizes even when equity is absent");
    assert!(fixed.sizing.available);
    assert_eq!(fixed.sizing.risk_usd, Some(50.0));
    assert_eq!(fixed.sizing.qty, Some(10.0));
    assert_eq!(fixed.sizing.leverage_needed, None);
}

#[test]
fn funding_drag_fixture_cases() {
    let root = fixture();
    let zero = compute_funding_drag(&FundingDragInput {
        direction: None,
        entry: 100.0,
        stop_loss: 105.0,
        funding_rate: 0.0,
        settlements: 3.0,
    });
    assert_eq!(zero, expected(&root, "funding-drag-zero-short").as_f64().unwrap());
    assert!(zero.is_sign_positive(), "a zero drag is +0, never -0");

    let long = compute_funding_drag(&FundingDragInput {
        direction: None, // the fixture has no direction, which counts as short
        entry: 100.0,
        stop_loss: 95.0,
        funding_rate: 0.0001,
        settlements: 3.0,
    });
    let exp = expected(&root, "funding-drag-long").as_f64().unwrap();
    assert_eq!(long, exp);
    // With an explicit Long direction the same rate is a cost.
    let explicit_long = compute_funding_drag(&FundingDragInput {
        direction: Some(Direction::Long),
        entry: 100.0,
        stop_loss: 95.0,
        funding_rate: 0.0001,
        settlements: 3.0,
    });
    assert_eq!(explicit_long, 0.006);
}

#[test]
fn funding_state_fixture_case() {
    let root = fixture();
    let exp = expected(&root, "funding-ascending-sort");
    let history = vec![
        FundingRow { t: 1000.0, rate: 0.0001 },
        FundingRow { t: 1001.0, rate: 0.0001 },
        FundingRow { t: 1002.0, rate: 0.0001 },
        FundingRow { t: 1003.0, rate: 0.0005 },
        FundingRow { t: 1004.0, rate: 0.0005 },
        FundingRow { t: 1005.0, rate: 0.0005 },
    ];
    let prices = vec![
        PriceRow { t: 1.0, close: 100.0 },
        PriceRow { t: 2.0, close: 101.0 },
        PriceRow { t: 3.0, close: 102.0 },
    ];
    let read = funding_state(&history, None, &prices, None, 2000.0, FundingOptions::default());
    assert_eq!(read.current, opt_num(exp, "current"));
    assert_eq!(read.percentile, opt_num(exp, "percentile"));
    assert_eq!(read.extreme, exp["extreme"].as_bool().unwrap());
    assert_eq!(read.drift, opt_num(exp, "drift"));
    assert_eq!(read.divergence.map(|d| d.as_str()), exp["divergence"].as_str());
    assert_eq!(read.minutes_to_settlement, opt_num(exp, "minutesToSettlement"));
    assert_eq!(read.history_points, exp["historyPoints"].as_u64().unwrap() as usize);
    assert_eq!(read.note, exp["note"].as_str().unwrap());
    assert_eq!(read.thresholds.extreme_abs_rate, num(&exp["thresholds"], "extremeAbsRate"));
    assert_eq!(read.thresholds.drift_points, exp["thresholds"]["driftPoints"].as_u64().unwrap() as usize);
}

#[test]
fn funding_state_sorts_newest_first_inputs_and_reads_divergence() {
    // Given newest first. The newest rates are the low ones, so funding is falling.
    let history = vec![
        FundingRow { t: 1005.0, rate: 0.0001 },
        FundingRow { t: 1004.0, rate: 0.0001 },
        FundingRow { t: 1003.0, rate: 0.0001 },
        FundingRow { t: 1002.0, rate: 0.0005 },
        FundingRow { t: 1001.0, rate: 0.0005 },
        FundingRow { t: 1000.0, rate: 0.0005 },
    ];
    let prices = vec![
        PriceRow { t: 1.0, close: 100.0 },
        PriceRow { t: 2.0, close: 101.0 },
        PriceRow { t: 3.0, close: 102.0 },
    ];
    let read = funding_state(&history, None, &prices, Some(2000.0 + 90_000.0), 2000.0, FundingOptions::default());
    assert_eq!(read.drift, Some(-0.0004));
    // Price up while funding falls.
    assert_eq!(read.divergence, Some(FundingDivergence::PriceUpFundingFalling));
    // 90,000 ms is 1.5 minutes, which rounds up.
    assert_eq!(read.minutes_to_settlement, Some(2.0));
}

#[test]
fn oi_price_fixture_case() {
    let root = fixture();
    let exp = expected(&root, "oi-price-divergence");
    let prices = vec![
        PriceRow { t: 1.0, close: 100.0 },
        PriceRow { t: 2.0, close: 101.0 },
        PriceRow { t: 3.0, close: 102.0 },
        PriceRow { t: 4.0, close: 103.0 },
    ];
    let oi = vec![
        OiRow { t: 1.0, oi: 1000.0 },
        OiRow { t: 2.0, oi: 990.0 },
        OiRow { t: 3.0, oi: 980.0 },
        OiRow { t: 4.0, oi: 970.0 },
    ];
    let read = oi_price_state(&prices, &oi, OiPriceOptions::default()).unwrap();
    assert_eq!(read.quadrant.as_str(), exp["quadrant"].as_str().unwrap());
    assert_eq!(read.price_change_pct, num(exp, "priceChangePct"));
    assert_eq!(read.oi_change_pct, num(exp, "oiChangePct"));
    assert_eq!(read.oi_change.h1, opt_num(&exp["oiChange"], "1h"));
    assert_eq!(read.oi_change.h4, opt_num(&exp["oiChange"], "4h"));
    assert_eq!(read.oi_change.h24, opt_num(&exp["oiChange"], "24h"));
    assert_eq!(read.divergence.kind.map(|k| k.as_str()), exp["divergence"]["kind"].as_str());
    assert_eq!(read.divergence.consecutive_bars, exp["divergence"]["consecutiveBars"].as_u64().unwrap() as usize);
    assert_eq!(read.divergence.persistence_required, exp["divergence"]["persistenceRequired"].as_u64().unwrap() as usize);
    assert_eq!(read.aligned_bars, exp["alignedBars"].as_u64().unwrap() as usize);
    assert_eq!(read.thresholds.deadband_pct, num(&exp["thresholds"], "deadbandPct"));
    assert_eq!(read.thresholds.persistence_bars, exp["thresholds"]["persistenceBars"].as_u64().unwrap() as usize);
}

#[test]
fn oi_price_quadrants_and_short_series() {
    let base = [100.0, 101.0, 102.0, 103.0];
    let prices: Vec<PriceRow> = base.iter().enumerate().map(|(i, c)| PriceRow { t: i as f64, close: *c }).collect();
    let rising = vec![
        OiRow { t: 0.0, oi: 1000.0 },
        OiRow { t: 1.0, oi: 1010.0 },
        OiRow { t: 2.0, oi: 1020.0 },
        OiRow { t: 3.0, oi: 1030.0 },
    ];
    assert_eq!(oi_price_state(&prices, &rising, OiPriceOptions::default()).unwrap().quadrant, OiPriceQuadrant::NewLongs);
    let falling_prices: Vec<PriceRow> = [103.0, 102.0, 101.0, 100.0].iter().enumerate().map(|(i, c)| PriceRow { t: i as f64, close: *c }).collect();
    assert_eq!(oi_price_state(&falling_prices, &rising, OiPriceOptions::default()).unwrap().quadrant, OiPriceQuadrant::NewShorts);
    let falling_oi = vec![
        OiRow { t: 0.0, oi: 1030.0 },
        OiRow { t: 1.0, oi: 1020.0 },
        OiRow { t: 2.0, oi: 1010.0 },
        OiRow { t: 3.0, oi: 1000.0 },
    ];
    assert_eq!(oi_price_state(&prices, &falling_oi, OiPriceOptions::default()).unwrap().quadrant, OiPriceQuadrant::ShortCovering);
    assert_eq!(oi_price_state(&falling_prices, &falling_oi, OiPriceOptions::default()).unwrap().quadrant, OiPriceQuadrant::LongLiquidation);
    let flat_prices: Vec<PriceRow> = [100.0, 100.0, 100.0].iter().enumerate().map(|(i, c)| PriceRow { t: i as f64, close: *c }).collect();
    let flat_oi = vec![OiRow { t: 0.0, oi: 1000.0 }, OiRow { t: 1.0, oi: 1000.0 }, OiRow { t: 2.0, oi: 1000.0 }];
    assert_eq!(oi_price_state(&flat_prices, &flat_oi, OiPriceOptions::default()).unwrap().quadrant, OiPriceQuadrant::Flat);
    assert_eq!(oi_price_state(&flat_prices[..2], &flat_oi, OiPriceOptions::default()), None);
    // A price move on unchanged open interest is flat, never a liquidation.
    assert_eq!(oi_price_state(&prices[..3], &flat_oi, OiPriceOptions::default()).unwrap().quadrant, OiPriceQuadrant::Flat);
    assert_eq!(oi_price_state(&falling_prices[..3], &flat_oi, OiPriceOptions::default()).unwrap().quadrant, OiPriceQuadrant::Flat);
}

#[test]
fn positioning_labels_against_the_trend() {
    let prices = vec![PriceRow { t: 0.0, close: 100.0 }, PriceRow { t: 1.0, close: 110.0 }];
    let read = positioning_state(
        PositioningParts { taker_ratio: Some(1.2), top_trader_ratio: Some(0.8), long_short_ratio: None },
        &prices,
    );
    assert_eq!(read.trend, Some(RatioTrend::Up));
    assert_eq!(read.taker.read, "long-heavy WITH the uptrend");
    assert_eq!(read.top_traders.read, "short-heavy AGAINST the uptrend");
    assert_eq!(read.retail.read, "no trend context");
    assert_eq!(read.retail.ratio, None);
}

#[test]
fn liquidation_fixture_cases() {
    let root = fixture();

    let stressed = liquidation_risk(
        LiquidationParts { liquidations_usd: Some(30.0), oi_usd: Some(1000.0), dominant_side: Some(DominantSide::Longs), unavailable_reason: None },
        LiquidationOptions::default(),
    );
    let exp = expected(&root, "liquidation-bands-stressed");
    assert!(stressed.available);
    assert_eq!(stressed.intensity_pct, opt_num(exp, "intensityPct"));
    assert_eq!(stressed.band.map(|b| b.as_str()), exp["band"].as_str());
    assert_eq!(stressed.dominant_side.map(|s| s.as_str()), exp["dominantSide"].as_str());
    assert_eq!(stressed.thresholds.stressed_pct, num(&exp["thresholds"], "stressedPct"));
    assert_eq!(stressed.thresholds.cascade_pct, num(&exp["thresholds"], "cascadePct"));

    let cascade = liquidation_risk(
        LiquidationParts { liquidations_usd: Some(60.0), oi_usd: Some(1000.0), dominant_side: Some(DominantSide::Shorts), unavailable_reason: None },
        LiquidationOptions::default(),
    );
    let exp = expected(&root, "liquidation-bands-cascade");
    assert_eq!(cascade.intensity_pct, opt_num(exp, "intensityPct"));
    assert_eq!(cascade.band.map(|b| b.as_str()), exp["band"].as_str());
    assert_eq!(cascade.dominant_side.map(|s| s.as_str()), exp["dominantSide"].as_str());

    let unavailable = liquidation_risk(
        LiquidationParts { liquidations_usd: Some(10.0), oi_usd: Some(0.0), dominant_side: None, unavailable_reason: None },
        LiquidationOptions::default(),
    );
    let exp = expected(&root, "liquidation-unavailable");
    assert!(!unavailable.available);
    assert_eq!(unavailable.reason.as_deref(), exp["reason"].as_str());
    assert_eq!(unavailable.intensity_pct, None);
    assert_eq!(unavailable.band, None);
    assert_eq!(unavailable.dominant_side, None);

    let retired = liquidation_risk(
        LiquidationParts { liquidations_usd: None, oi_usd: None, dominant_side: None, unavailable_reason: Some(LiquidationUnavailableReason::SourceRetired) },
        LiquidationOptions::default(),
    );
    assert!(retired.reason.as_deref().unwrap().contains("retired"));
}

fn profile_candles() -> Vec<Kline> {
    vec![
        kline(0.0, 100.0, 101.0, 99.0, 100.0, 5.0),
        kline(1.0, 101.0, 102.0, 100.0, 101.0, 5.0),
        kline(2.0, 102.0, 103.0, 101.0, 102.0, 5.0),
        kline(3.0, 103.0, 104.0, 102.0, 103.0, 5.0),
        kline(4.0, 104.0, 105.0, 103.0, 104.0, 5.0),
    ]
}

#[test]
fn volume_profile_fixture_case() {
    let root = fixture();
    let exp = expected(&root, "volume-profile-tie");
    let read = build_volume_profile(&profile_candles(), VolumeProfileOptions { bins: Some(8) }).unwrap();

    let exp_bins = exp["bins"].as_array().unwrap();
    assert_eq!(read.bins.len(), exp_bins.len());
    for (bin, exp_bin) in read.bins.iter().zip(exp_bins) {
        assert_eq!(bin.price_low, num(exp_bin, "priceLow"));
        assert_eq!(bin.price_high, num(exp_bin, "priceHigh"));
        assert_eq!(bin.volume, num(exp_bin, "volume"));
        assert_eq!(bin.buy_volume, None);
    }
    assert_eq!(read.poc, num(exp, "poc"));
    assert_eq!(read.value_area_high, num(exp, "valueAreaHigh"));
    assert_eq!(read.value_area_low, num(exp, "valueAreaLow"));

    let exp_hvn = exp["hvn"].as_array().unwrap();
    assert_eq!(read.hvn.len(), exp_hvn.len());
    for (node, exp_node) in read.hvn.iter().zip(exp_hvn) {
        assert_eq!(node.price, num(exp_node, "price"));
        assert_eq!(node.volume, num(exp_node, "volume"));
    }
    assert!(read.lvn.is_empty());

    let developing = read.developing_poc.unwrap();
    let exp_dev = &exp["developingPoc"];
    assert_eq!(developing.early, num(exp_dev, "early"));
    assert_eq!(developing.now, num(exp_dev, "now"));
    assert_eq!(developing.migration.as_str(), exp_dev["migration"].as_str().unwrap());

    assert_eq!(read.total_volume, num(exp, "totalVolume"));
    assert_eq!(read.buy_sell_known, exp["buySellKnown"].as_bool().unwrap());
}

#[test]
fn volume_profile_buy_volume_only_when_every_candle_has_it() {
    let mut candles = profile_candles();
    for (i, c) in candles.iter_mut().enumerate() {
        c.taker_buy_volume = Some(2.0 + i as f64);
    }
    let read = build_volume_profile(&candles, VolumeProfileOptions { bins: Some(8) }).unwrap();
    assert!(read.buy_sell_known);
    assert!(read.bins.iter().all(|b| b.buy_volume.is_some()));

    candles[2].taker_buy_volume = None;
    let read = build_volume_profile(&candles, VolumeProfileOptions { bins: Some(8) }).unwrap();
    assert!(!read.buy_sell_known);
    assert!(read.bins.iter().all(|b| b.buy_volume.is_none()));

    // Too few candles, or a window with one price: no profile.
    assert_eq!(build_volume_profile(&candles[..4], VolumeProfileOptions::default()), None);
    let flat: Vec<Kline> = (0..5).map(|i| kline(i as f64, 100.0, 100.0, 100.0, 100.0, 1.0)).collect();
    assert_eq!(build_volume_profile(&flat, VolumeProfileOptions::default()), None);
}

#[test]
fn session_pocs_fixture_case_and_strict_window() {
    let root = fixture();
    let exp = expected(&root, "session-pocs-previous-day");
    let candles = vec![
        kline(500.0, 100.0, 102.0, 98.0, 101.0, 3.0),
        kline(600.0, 101.0, 103.0, 99.0, 102.0, 3.0),
        kline(700.0, 102.0, 104.0, 100.0, 103.0, 3.0),
        kline(800.0, 103.0, 105.0, 101.0, 104.0, 3.0),
        kline(900.0, 104.0, 106.0, 102.0, 105.0, 3.0),
        // Opens at the end of the window, so it belongs to the next one.
        kline(1000.0, 105.0, 107.0, 103.0, 106.0, 3.0),
    ];
    let windows = vec![("previous_utc_day".to_string(), 0.0, 1000.0)];
    let read = session_pocs(&windows, &candles, 48);
    let exp_arr = exp.as_array().unwrap();
    assert_eq!(read.len(), exp_arr.len());
    let first = &read[0];
    assert_eq!(first.label, exp_arr[0]["label"].as_str().unwrap());
    assert_eq!(first.start_ms, num(&exp_arr[0], "startMs"));
    assert_eq!(first.end_ms, num(&exp_arr[0], "endMs"));
    assert_eq!(first.poc, num(&exp_arr[0], "poc"));
    assert_eq!(first.poc_share, num(&exp_arr[0], "pocShare"));

    let only_boundary = session_pocs(&windows, &candles[5..], 48);
    assert!(only_boundary.is_empty());
}

#[test]
fn naked_pocs_fixture_case_and_visits() {
    let root = fixture();
    let exp = expected(&root, "naked-pocs");
    let pocs = vec![SessionPoc { label: "w".to_string(), start_ms: 0.0, end_ms: 1000.0, poc: 100.0, poc_share: 0.5 }];
    let after = vec![kline(2000.0, 100.0, 101.0, 99.0, 100.0, 1.0)];
    assert_eq!(naked_pocs(&pocs, &after, 1500.0), Vec::<NakedPoc>::new());
    assert_eq!(exp.as_array().unwrap().len(), 0);

    // An open session does not count yet. A POC no later candle touched is naked.
    let open_session = vec![SessionPoc { label: "later".to_string(), start_ms: 0.0, end_ms: 2000.0, poc: 100.0, poc_share: 0.5 }];
    assert!(naked_pocs(&open_session, &after, 1500.0).is_empty());
    let naked = naked_pocs(&pocs, &[kline(2000.0, 103.0, 104.0, 102.0, 103.0, 1.0)], 2500.0);
    assert_eq!(naked.len(), 1);
    assert_eq!(naked[0].poc, 100.0);
    assert_eq!(naked[0].distance_atr, None);
}

#[test]
fn price_position_against_value() {
    assert_eq!(price_position_vs_value(105.0, 95.0, 106.0), ValuePosition::AboveValue);
    assert_eq!(price_position_vs_value(105.0, 95.0, 94.0), ValuePosition::BelowValue);
    assert_eq!(price_position_vs_value(105.0, 95.0, 100.0), ValuePosition::InsideValue);
    // The edges belong to the value area.
    assert_eq!(price_position_vs_value(105.0, 95.0, 105.0), ValuePosition::InsideValue);
    assert_eq!(price_position_vs_value(105.0, 95.0, 95.0), ValuePosition::InsideValue);
}

#[test]
fn to_precision_keeps_significant_digits() {
    assert_eq!(to_precision(123_456.789, 6), 123_457.0);
    assert_eq!(to_precision(0.000123456789, 6), 0.000123457);
}
