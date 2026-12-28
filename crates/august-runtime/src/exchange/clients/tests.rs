use std::collections::HashMap;

use serde_json::json;

use super::{bitget, okx};
use super::common::{validate_order_id, validate_symbol, verify_allowed_url};
use super::okx::ContractSize;
use super::super::{ExchangeMode, ExchangeVenue};
use super::super::vault::DecryptedCredentials;

#[test]
fn okx_symbol_round_trip() {
    assert_eq!(okx::to_inst_id("btcusdt"), "BTC-USDT-SWAP");
    assert_eq!(okx::to_inst_id("BTC-USDT-SWAP"), "BTC-USDT-SWAP");
    assert_eq!(okx::from_inst_id("BTC-USDT-SWAP"), "BTCUSDT");
}

#[test]
fn host_allowlist_blocks_unapproved_targets() {
    assert!(verify_allowed_url("https://api.bitget.com/api/v2/mix/order/place-order").is_ok());
    assert!(verify_allowed_url("https://demo-fapi.binance.com/fapi/v1/order").is_ok());
    assert!(verify_allowed_url("https://fapi.binance.com/fapi/v2/account").is_ok());
    assert!(verify_allowed_url("https://www.okx.com/api/v5/trade/order").is_ok());
    assert!(verify_allowed_url("http://api.bitget.com/api/v2/mix/order/place-order").is_err());
    assert!(verify_allowed_url("https://evil.example.com/steal").is_err());
    assert!(verify_allowed_url("http://127.0.0.1:8080/steal").is_err());
}

#[test]
fn demo_headers_are_set_only_in_demo_mode() {
    let demo = DecryptedCredentials {
        id: "exch-1".into(),
        venue: ExchangeVenue::Bitget,
        mode: ExchangeMode::Demo,
        label: "Bitget Demo".into(),
        api_key: "k".into(),
        api_secret: "s".into(),
        passphrase: Some("p".into()),
        enabled: true,
        max_risk_pct: 1.0,
        max_leverage: 10,
        max_notional_usd: 1000.0,
    };
    let h_demo = bitget::API.headers(&demo, "POST", "/api/v2/mix/order/place-order", "{}", 1700000000000).unwrap();
    assert_eq!(h_demo.get("paptrading").and_then(|v| v.to_str().ok()), Some("1"));

    let mut live = demo.clone();
    live.mode = ExchangeMode::Live;
    let h_live = bitget::API.headers(&live, "POST", "/api/v2/mix/order/place-order", "{}", 1700000000000).unwrap();
    assert!(h_live.get("paptrading").is_none());

    let mut okx_demo = demo.clone();
    okx_demo.venue = ExchangeVenue::Okx;
    let h_okx = okx::API.headers(&okx_demo, "POST", "/api/v5/trade/order", "{}", 1700000000000).unwrap();
    assert_eq!(h_okx.get("x-simulated-trading").and_then(|v| v.to_str().ok()), Some("1"));
}

#[test]
fn okx_contract_conversion_never_rounds_up_and_blocks_under_min() {
    let contracts = |coins, contract_coins| {
        ContractSize { coins: contract_coins, step: 1.0, min: 1.0 }.contracts(coins)
    };
    // BTC-USDT-SWAP: ctVal = 0.01 BTC, lotSz = 1, minSz = 1
    assert_eq!(contracts(0.055, 0.01).unwrap(), 5.0);
    // IEEE-754 exact decimal multiple (0.29 / 0.01 = 28.999999999999996) must not drop 1 contract
    assert_eq!(contracts(0.29, 0.01).unwrap(), 29.0);
    // XRP-USDT-SWAP: ctVal = 100 XRP -> 1000 XRP = 10 contracts (NEVER 1000 contracts!)
    assert_eq!(contracts(1000.0, 100.0).unwrap(), 10.0);
    // Below minSz refused
    assert!(contracts(50.0, 100.0).is_err());
}

#[test]
fn symbol_and_order_id_validation_blocks_query_injection() {
    assert_eq!(validate_symbol("btcusdt").unwrap(), "BTCUSDT");
    assert!(validate_symbol("BTCUSDT&side=BUY").is_err());
    assert!(validate_symbol("").is_err());
    assert!(validate_order_id("123456_abc-1").is_ok());
    assert!(validate_order_id("123&reduceOnly=false").is_err());
    assert!(validate_order_id("123#frag").is_err());
}

#[test]
fn bitget_and_okx_stop_verifiers_detect_confirmed_and_missing_stops() {
    let bg_plan = json!({
        "entrustedList": [
            { "symbol": "BTCUSDT", "planType": "pos_loss", "triggerPrice": "92000" }
        ]
    });
    assert!(bitget::has_live_stop(&bg_plan, None, "BTCUSDT", "ord-1", 92000.0));
    // Wrong trigger price or generic normal_plan must NOT falsely confirm
    assert!(!bitget::has_live_stop(&bg_plan, None, "BTCUSDT", "ord-1", 85000.0));
    assert!(!bitget::has_live_stop(&json!({ "entrustedList": [{ "symbol": "BTCUSDT", "planType": "normal_plan", "triggerPrice": "92000" }] }), None, "BTCUSDT", "ord-1", 92000.0));
    assert!(!bitget::has_live_stop(&json!({ "entrustedList": [] }), None, "BTCUSDT", "ord-1", 92000.0));
    let bg_pending = json!({
        "entrustedList": [
            { "orderId": "ord-1", "symbol": "BTCUSDT", "presetStopLossPrice": "92000" }
        ]
    });
    assert!(bitget::has_live_stop(&json!({}), Some(&bg_pending), "BTCUSDT", "ord-1", 92000.0));
    // Different orderId on same symbol must NOT confirm ord-2
    assert!(!bitget::has_live_stop(&json!({}), Some(&bg_pending), "BTCUSDT", "ord-2", 92000.0));

    let okx_algo = json!([
        { "instId": "BTC-USDT-SWAP", "slTriggerPx": "92000", "tpTriggerPx": "98000" }
    ]);
    assert!(okx::has_live_stop(&okx_algo, None, "BTC-USDT-SWAP", "ok-1", 92000.0));
    assert!(!okx::has_live_stop(&okx_algo, None, "BTC-USDT-SWAP", "ok-1", 80000.0));
    assert!(!okx::has_live_stop(&json!([]), None, "BTC-USDT-SWAP", "ok-1", 92000.0));
    let okx_pending = json!([
        { "ordId": "ok-1", "instId": "BTC-USDT-SWAP", "attachAlgoOrds": [{ "slTriggerPx": "92000" }] }
    ]);
    assert!(okx::has_live_stop(&json!([]), Some(&okx_pending), "BTC-USDT-SWAP", "ok-1", 92000.0));
    assert!(!okx::has_live_stop(&json!([]), Some(&okx_pending), "BTC-USDT-SWAP", "ok-2", 92000.0));
}

#[test]
fn closed_fill_parsers_decode_bitget_and_okx_payloads() {
    let bg = bitget::parse_closed_fills(&json!({
        "list": [{
            "positionId": "bg-p1",
            "symbol": "ETHUSDT",
            "holdSide": "long",
            "closeTotalPos": "0.5",
            "openAvgPrice": "3000",
            "closeAvgPrice": "3120",
            "netProfit": "58.5",
            "openFee": "-0.75",
            "closeFee": "-0.75",
            "totalFunding": "0.1",
            "cTime": "1700000000000",
            "uTime": "1700003600000"
        }]
    }));
    assert_eq!(bg.len(), 1);
    assert_eq!(bg[0].fill_id, "bg-p1");
    assert_eq!(bg[0].realized_pnl_usd, 58.5);
    assert_eq!(bg[0].fees_usd, 1.5);

    let mut ct_vals = HashMap::new();
    ct_vals.insert("BTC-USDT-SWAP".to_owned(), 0.01);
    let okx = okx::parse_closed_fills(
        &json!([{
            "posId": "ok-p1",
            "instId": "BTC-USDT-SWAP",
            "direction": "short",
            "closeTotalPos": "2",
            "openAvgPx": "95000",
            "closeAvgPx": "93500",
            "realizedPnl": "29.4",
            "fee": "-0.6",
            "fundingFee": "0.05",
            "lever": "5",
            "cTime": "1700000000000",
            "uTime": "1700007200000"
        }]),
        &ct_vals,
    );
    assert_eq!(okx.len(), 1);
    assert_eq!(okx[0].symbol, "BTCUSDT");
    assert_eq!(okx[0].side, "short");
    assert_eq!(okx[0].quantity, 0.02); // 2 contracts * 0.01 ctVal = 0.02 BTC
    assert_eq!(okx[0].fees_usd, 0.6);
    assert_eq!(okx[0].leverage, Some(5));

    assert!(!okx[0].still_open);

    let okx_row = |kind: &str, updated: &str| {
        let row = json!([{ "posId": "ok-p1", "instId": "BTC-USDT-SWAP", "type": kind, "realizedPnl": "5",
            "cTime": "1700000000000", "uTime": updated }]);
        okx::parse_closed_fills(&row, &ct_vals).remove(0)
    };
    let (part, done) = (okx_row("1", "1700003600000"), okx_row("2", "1700007200000"));
    assert_eq!((part.still_open, done.still_open), (true, false));
    assert_eq!(part.fill_id, done.fill_id, "a partial close and the full close are one trade");
}
