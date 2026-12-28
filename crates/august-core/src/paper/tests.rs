use std::collections::HashMap;

use serde_json::Value;

use super::account::{
    create_paper_account, isolated_liquidation_price, utc_funding_slots_between, PaperAccount,
    PaperExitReason, PaperPendingOrder, PaperPosition, PaperSide,
};
use super::config::{default_paper_risk_limits, normalize_paper_config, PaperConfigInput};
use super::fill::{resolve_market_fill, BookLevel, FillSource, OrderBookDepth, PaperQuote};
use super::funding::accrue_paper_funding;
use super::FUNDING_INTERVAL_MS;
use super::sizing::{resolve_paper_sizing, SizingInput, SizingOutcome};
use super::tick::{evaluate_paper_tick, PaperTick};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../tests/fixtures/paper_csv.json"))
        .expect("paper_csv fixture is valid JSON")
}

fn case<'a>(fx: &'a Value, name: &str) -> &'a Value {
    fx["cases"]
        .as_array()
        .expect("cases array")
        .iter()
        .find(|c| c["name"] == Value::String(name.to_string()))
        .unwrap_or_else(|| panic!("fixture case {name} exists"))
}

/// Numeric-aware JSON equality: the fixture stores JS integers (640) while
/// serde renders the same f64 as 640.0.
fn json_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => match (x.as_f64(), y.as_f64()) {
            (Some(x), Some(y)) => x == y || (x.is_nan() && y.is_nan()),
            _ => false,
        },
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(x, y)| json_eq(x, y))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).map(|w| json_eq(v, w)).unwrap_or(false))
        }
        _ => a == b,
    }
}

fn fixture_case_json(c: &Value) -> String {
    serde_json::to_string(c).expect("case serializes")
}

#[test]
fn normalize_config_clamps() {
    let fx = fixture();
    let c = case(&fx, "normalize-config-clamps");
    // The input that scripts/export-rust-parity-fixtures.ts uses.
    let input = PaperConfigInput {
        enabled: Some(false),
        starting_balance_usd: Some(50.0),
        max_leverage: Some(12.9),
        max_concurrent_positions: Some(f64::NAN),
        maker_fee_bps: Some(999.0),
        ..Default::default()
    };
    let got = serde_json::to_value(normalize_paper_config(Some(&input))).unwrap();
    assert!(json_eq(&got, &c["expected"]), "config mismatch: {}", fixture_case_json(c));
}

#[test]
fn funding_slots() {
    let fx = fixture();
    for name in ["funding-slots-boundaries", "funding-slots-empty"] {
        let c = case(&fx, name);
        let input = c["input"].as_array().expect("pair");
        let from = input[0].as_f64().unwrap();
        let to = input[1].as_f64().unwrap();
        let got: Vec<f64> = utc_funding_slots_between(from, to);
        let expected: Vec<f64> = c["expected"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_f64().unwrap())
            .collect();
        assert_eq!(got, expected, "funding slots mismatch: {name}");
    }
}

#[test]
fn isolated_liquidation() {
    let fx = fixture();
    for name in [
        "isolated-liquidation-long-10x",
        "isolated-liquidation-short-10x",
    ] {
        let c = case(&fx, name);
        let input = c["input"].as_array().unwrap();
        let entry = input[0].as_f64().unwrap();
        let side = match input[1].as_str().unwrap() {
            "long" => PaperSide::Long,
            "short" => PaperSide::Short,
            other => panic!("unknown side {other}"),
        };
        let leverage = input[2].as_f64().unwrap();
        let got = isolated_liquidation_price(entry, side, leverage);
        let expected = c["expected"].as_f64().unwrap();
        assert_eq!(got, expected, "liquidation mismatch: {name}");
    }
}

#[test]
fn sizing() {
    let fx = fixture();
    let limits = default_paper_risk_limits();
    for name in [
        "sizing-notional",
        "sizing-risk-exceeded",
        "sizing-invalid-geometry",
    ] {
        let c = case(&fx, name);
        let over = &c["input"];
        // The fixture stores only the case's overrides over the generator's
        // base input; the base below reproduces it.
        let mut input = SizingInput {
            entry_price: 100.0,
            stop_loss: 99.0,
            side: PaperSide::Long,
            equity_usd: 10_000.0,
            free_margin_usd: 10_000.0,
            risk_pct: None,
            notional_usd: None,
            leverage: Some(5.0),
            limits,
        };
        if let Some(v) = over.get("entryPrice").and_then(Value::as_f64) {
            input.entry_price = v;
        }
        if let Some(v) = over.get("stopLoss").and_then(Value::as_f64) {
            input.stop_loss = v;
        }
        if let Some(v) = over.get("side").and_then(Value::as_str) {
            input.side = if v == "long" {
                PaperSide::Long
            } else {
                PaperSide::Short
            };
        }
        if let Some(v) = over.get("equityUsd").and_then(Value::as_f64) {
            input.equity_usd = v;
        }
        if let Some(v) = over.get("freeMarginUsd").and_then(Value::as_f64) {
            input.free_margin_usd = v;
        }
        if let Some(v) = over.get("riskPct").and_then(Value::as_f64) {
            input.risk_pct = Some(v);
        }
        if let Some(v) = over.get("notionalUsd").and_then(Value::as_f64) {
            input.notional_usd = Some(v);
        }
        if let Some(v) = over.get("leverage").and_then(Value::as_f64) {
            input.leverage = Some(v);
        }
        if over.get("limits").is_some() {
            input.limits = serde_json::from_value(over["limits"].clone()).unwrap();
        }

        let expected = &c["expected"];
        match resolve_paper_sizing(input) {
            SizingOutcome::Ok(value) => {
                assert_eq!(expected["ok"], Value::Bool(true), "{name}: expected refusal");
                let got = serde_json::to_value(value).unwrap();
                assert!(
                    json_eq(&got, &expected["value"]),
                    "{name}: sizing value mismatch: {}",
                    fixture_case_json(c)
                );
            }
            SizingOutcome::Refused { error, reason } => {
                assert_eq!(expected["ok"], Value::Bool(false), "{name}: expected ok");
                assert_eq!(error, expected["error"].as_str().unwrap(), "{name}: error");
                assert_eq!(reason, expected["reason"].as_str().unwrap(), "{name}: reason");
            }
        }
    }
}

#[test]
fn market_fill_l2_walk() {
    let fx = fixture();
    let c = case(&fx, "fill-l2-walk");
    let notional = c["input"]["notionalUsd"].as_f64().unwrap();
    let quote: PaperQuote = serde_json::from_value(c["input"]["quote"].clone()).unwrap();
    let fill = resolve_market_fill(PaperSide::Long, notional, &quote).expect("l2 fill");
    assert_eq!(fill.price, c["expected"]["price"].as_f64().unwrap());
    assert_eq!(fill.source, FillSource::L2);
    assert!(!fill.fallback);
}

#[test]
fn kill_switch_arms_on_equity_drawdown() {
    let fx = fixture();
    let c = case(&fx, "kill-switch-arms-on-equity-drawdown");
    let account: PaperAccount = serde_json::from_value(c["input"]["account"].clone()).unwrap();
    let mut mark_prices = HashMap::new();
    mark_prices.insert("BTCUSDT".to_string(), 100.0);
    let tick = PaperTick {
        symbol: "BTCUSDT".to_string(),
        timestamp: 2_000_000_000_000.0, // T0, the day the account's dayKey names
        price: Some(100.0),
        mark_price: Some(100.0),
        mark_prices: Some(mark_prices),
        ..Default::default()
    };
    let outcome = evaluate_paper_tick(&account, &tick);
    assert_eq!(
        outcome.account.kill_switch_active,
        c["expected"]["active"].as_bool().unwrap()
    );
    assert_eq!(
        outcome.events.len() as u64,
        c["expected"]["events"].as_u64().unwrap()
    );
}

#[test]
fn market_fill_fallbacks() {
    // No depth, two-sided book: flagged spread fallback.
    let quote = PaperQuote {
        best_bid: Some(99.9),
        best_ask: Some(100.1),
        ..Default::default()
    };
    let long = resolve_market_fill(PaperSide::Long, 500.0, &quote).unwrap();
    assert_eq!(long.source, FillSource::SpreadFallback);
    assert!(long.fallback);
    assert_eq!(long.note.as_deref(), Some("order book unavailable"));
    assert!((long.price - 100.1 * 1.0005).abs() < 1e-12);
    let short = resolve_market_fill(PaperSide::Short, 500.0, &quote).unwrap();
    assert!((short.price - 99.9 * 0.9995).abs() < 1e-12);

    // Depth too thin for the notional: still a flagged spread fallback.
    let thin = PaperQuote {
        best_bid: Some(99.9),
        best_ask: Some(100.1),
        depth: Some(OrderBookDepth {
            bids: vec![BookLevel { price: 99.9, qty: 0.1 }],
            asks: vec![BookLevel { price: 100.1, qty: 0.1 }],
        }),
        ..Default::default()
    };
    let thin_fill = resolve_market_fill(PaperSide::Long, 500.0, &thin).unwrap();
    assert_eq!(thin_fill.source, FillSource::SpreadFallback);
    assert_eq!(
        thin_fill.note.as_deref(),
        Some("order book too thin for this notional")
    );

    // Last-only: price fallback.
    let last_only = PaperQuote {
        last: Some(100.0),
        ..Default::default()
    };
    let last = resolve_market_fill(PaperSide::Long, 500.0, &last_only).unwrap();
    assert_eq!(last.source, FillSource::PriceFallback);
    assert!((last.price - 100.05).abs() < 1e-12);

    // No price at all, or a non-positive notional: no fill.
    assert!(resolve_market_fill(PaperSide::Long, 500.0, &PaperQuote::default()).is_none());
    assert!(resolve_market_fill(PaperSide::Long, 0.0, &quote).is_none());
}

#[test]
fn funding_is_signed_and_per_slot() {
    let mut account = create_paper_account(None, 2_000_000_000_000.0);
    let slot = ((2_000_000_000_000.0 / FUNDING_INTERVAL_MS).floor() + 1.0) * FUNDING_INTERVAL_MS;
    account.positions.push(PaperPosition {
        id: "pos-1".to_string(),
        symbol: "BTCUSDT".to_string(),
        side: PaperSide::Short,
        qty: 1.0,
        entry_price: 100.0,
        liquidation_price: 100.0,
        stop_loss: 200.0,
        take_profits: vec![],
        leverage: 10.0,
        margin_usd: 10.0,
        risk_usd: 10.0,
        entry_fee_usd: 0.0,
        opened_at: 2_000_000_000_000.0,
        funding_paid_usd: 0.0,
        last_funding_slot_ms: slot - 1.0,
        closed_qty: 0.0,
        skill_slug: None,
        thesis: None,
    });
    let cash_before = account.cash_balance_usd;
    let mut events = Vec::new();
    accrue_paper_funding(
        &mut account,
        slot,
        Some(0.001),
        None,
        Some(100.0),
        &mut events,
        Some("BTCUSDT"),
    );
    assert_eq!(events.len(), 1);
    // A short receiving positive funding has NEGATIVE fundingPaidUsd and a
    // cash CREDIT.
    assert!((account.positions[0].funding_paid_usd + 0.1).abs() < 1e-12);
    assert!((account.cash_balance_usd - (cash_before + 0.1)).abs() < 1e-12);
    assert_eq!(account.positions[0].last_funding_slot_ms, slot);
}

#[test]
fn tick_fills_limit_scales_out_and_stops() {
    let now = 2_000_000_000_000.0;
    let mut account = create_paper_account(None, now);
    account.pending_orders.push(PaperPendingOrder {
        id: "ord-abc".to_string(),
        symbol: "BTCUSDT".to_string(),
        side: PaperSide::Long,
        limit_price: 100.0,
        qty: 1.0,
        stop_loss: 90.0,
        take_profits: vec![110.0, 120.0],
        leverage: 10.0,
        risk_usd: 10.0,
        created_at: now,
        skill_slug: None,
        thesis: None,
    });
    let tick = |low: f64, high: f64, mark: f64| PaperTick {
        symbol: "BTCUSDT".to_string(),
        timestamp: now,
        price: Some(mark),
        low: Some(low),
        high: Some(high),
        mark_price: Some(mark),
        ..Default::default()
    };

    // A touch at the limit does NOT fill; a strict cross does.
    let touched = evaluate_paper_tick(&account, &tick(100.0, 101.0, 100.0));
    assert_eq!(touched.account.positions.len(), 0);
    assert_eq!(touched.account.pending_orders.len(), 1);
    let filled = evaluate_paper_tick(&account, &tick(99.0, 101.0, 100.0));
    assert_eq!(filled.account.positions.len(), 1);
    assert_eq!(filled.account.pending_orders.len(), 0);
    assert_eq!(filled.account.positions[0].id, "pos-abc");
    account = filled.account;

    // Nearest crossed TP scales out: qty halves, level 110 is gone.
    let scaled = evaluate_paper_tick(&account, &tick(105.0, 115.0, 105.0));
    assert_eq!(scaled.settlements.len(), 1);
    assert_eq!(scaled.account.positions.len(), 1);
    assert!((scaled.account.positions[0].qty - 0.5).abs() < 1e-12);
    assert_eq!(scaled.account.positions[0].take_profits, vec![120.0]);
    account = scaled.account;

    // The stop closes the rest (mark stays above the liquidation price).
    let stopped = evaluate_paper_tick(&account, &tick(85.0, 96.0, 95.0));
    assert_eq!(stopped.settlements.len(), 1);
    assert_eq!(stopped.settlements[0].exit_reason, PaperExitReason::Sl);
    assert_eq!(stopped.account.positions.len(), 0);
    assert_eq!(stopped.account.closed_trades.len(), 2);
}
