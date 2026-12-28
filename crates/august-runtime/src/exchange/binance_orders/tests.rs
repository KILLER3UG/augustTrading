use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde_json::json;

use crate::exchange::{ExchangeMode, ExchangeVenue};

use super::*;

pub(in crate::exchange) const STOP: &str = "POST STOP_MARKET";
const TARGET: &str = "POST TAKE_PROFIT_MARKET";
pub(in crate::exchange) const ENTRY: &str = "POST entry";

/// A scripted Binance: logs every call, answers success unless told otherwise.
#[derive(Default)]
pub(in crate::exchange) struct FakeBinance {
    log: Mutex<Vec<(String, String)>>,
    script: Mutex<HashMap<String, Vec<Result<Value, BinanceFailure>>>>,
    slow: Mutex<HashMap<String, Duration>>,
    clock_offset_ms: AtomicU64,
    placing: tokio::sync::Mutex<()>,
}

impl FakeBinance {
    /// Answers for `key`, in order; the last one repeats.
    pub(in crate::exchange) fn on(self, key: &str, answers: Vec<Result<Value, BinanceFailure>>) -> Self {
        self.script.lock().unwrap().insert(key.into(), answers);
        self
    }
    /// Hold every answer to `key` back for this long.
    pub(in crate::exchange) fn slow(self, key: &str, by: Duration) -> Self {
        self.slow.lock().unwrap().insert(key.into(), by);
        self
    }
    pub(in crate::exchange) fn keys(&self) -> Vec<String> {
        self.log.lock().unwrap().iter().map(|(k, _)| k.clone()).collect()
    }
    pub(in crate::exchange) fn sent(&self, key: &str) -> Option<String> {
        self.log.lock().unwrap().iter().find(|(k, _)| k == key).map(|(_, p)| p.clone())
    }
}

impl BinanceApi for FakeBinance {
    fn entry_lock(&self) -> &tokio::sync::Mutex<()> {
        &self.placing
    }
    fn now_ms(&self) -> u64 {
        super::super::vault::now_ms() + self.clock_offset_ms.load(Ordering::Relaxed)
    }
    fn settle(&self) -> Duration {
        Duration::ZERO
    }
    async fn call(
        &self,
        method: &str,
        path: &str,
        params: &[(&str, String)],
    ) -> Result<Value, BinanceFailure> {
        let get = |k: &str| params.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone());
        let what = match path {
            ORDER_PATH => "entry".to_owned(),
            "/fapi/v3/positionRisk" => "position".to_owned(),
            "/fapi/v1/openOrders" => "open orders".to_owned(),
            "/fapi/v1/openAlgoOrders" => "algo list".to_owned(),
            ALGO_PATH => get("type").unwrap_or_else(|| {
                let id = get("clientAlgoId").unwrap_or_default();
                if id.ends_with("-sl") { "stop".into() } else { "target".into() }
            }),
            _ => "leverage".to_owned(),
        };
        let key = format!("{method} {what}");
        let query = params.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&");
        self.log.lock().unwrap().push((key.clone(), query));
        let wait = self.slow.lock().unwrap().get(&key).copied();
        if let Some(by) = wait {
            self.clock_offset_ms.fetch_add(by.as_millis() as u64, Ordering::Relaxed);
            let real_yield = by.min(Duration::from_millis(10));
            if !real_yield.is_zero() {
                tokio::time::sleep(real_yield).await;
            }
        }
        if let Some(answers) = self.script.lock().unwrap().get_mut(&key) {
            return if answers.len() > 1 { answers.remove(0) } else { answers[0].clone() };
        }
        if key == "GET position" {
            return holding("0");
        }
        if key == "GET open orders" || key == "GET algo list" {
            return Ok(json!([]));
        }
        Ok(json!({
            "orderId": 1001, "clientOrderId": "aug-t", "status": "NEW", "avgPrice": "0",
            "executedQty": "0", "algoId": 7, "algoStatus": "NEW",
        }))
    }
}

pub(in crate::exchange) fn rejected(code: i64) -> Result<Value, BinanceFailure> {
    Err(BinanceFailure::Rejected { code, msg: "refused".into() })
}
pub(in crate::exchange) fn unknown() -> Result<Value, BinanceFailure> {
    Err(BinanceFailure::Unknown("timed out".into()))
}
pub(in crate::exchange) fn holding(amount: &str) -> Result<Value, BinanceFailure> {
    Ok(json!([{ "symbol": "BTCUSDT", "positionAmt": amount }]))
}
fn entry_state(status: &str, qty: &str) -> Result<Value, BinanceFailure> {
    Ok(json!({ "orderId": 1001, "clientOrderId": "aug-t", "status": status, "executedQty": qty }))
}
fn stop_status(s: &str) -> Result<Value, BinanceFailure> {
    Ok(json!({ "algoStatus": s }))
}

fn creds() -> DecryptedCredentials {
    DecryptedCredentials {
        id: "exch-1".into(),
        venue: ExchangeVenue::Binance,
        mode: ExchangeMode::Demo,
        label: "Binance Demo".into(),
        api_key: "k".into(),
        api_secret: "s".into(),
        passphrase: None,
        enabled: true,
        max_risk_pct: 1.0,
        max_leverage: 10,
        max_notional_usd: 1_000.0,
    }
}

pub(in crate::exchange) fn draft(order_type: RealOrderType) -> RealOrderDraft {
    RealOrderDraft {
        connection_id: "exch-1".into(),
        symbol: "BTCUSDT".into(),
        side: RealOrderSide::Buy,
        order_type,
        quantity: 0.01,
        price: matches!(order_type, RealOrderType::Limit).then_some(50_000.0),
        reference_price: Some(50_000.0),
        leverage: Some(5),
        stop_loss: Some(49_000.0),
        take_profit: Some(52_000.0),
        reduce_only: false,
    }
}

pub(in crate::exchange) async fn place(api: &FakeBinance, d: &RealOrderDraft) -> Result<RealOrderReceipt, String> {
    place_order(api, &creds(), d, "aug-t").await
}

const BOTH: [RealOrderType; 2] = [RealOrderType::Limit, RealOrderType::Market];

#[tokio::test]
async fn stop_is_armed_before_the_entry_for_limit_and_market() {
    for kind in BOTH {
        let api = FakeBinance::default();
        let r = place(&api, &draft(kind)).await.unwrap();
        let keys = api.keys();
        let at = |k: &str| keys.iter().position(|x| x == k);
        assert!(at(STOP).is_some(), "{kind:?} sent no stop: {keys:?}");
        assert!(at(STOP) < at(ENTRY), "{kind:?} sent the entry first: {keys:?}");
        assert_eq!(r.stop_loss_status, Some(StopLossStatus::Confirmed));
        if kind == RealOrderType::Market {
            assert!(at(TARGET) > at(ENTRY), "{keys:?}");
            assert!(r.warnings.is_empty(), "{:?}", r.warnings);
        } else {
            // A target could fire before the order fills, so it is left to the trader.
            assert_eq!(at(TARGET), None, "{keys:?}");
            assert!(r.warnings[0].starts_with("Take-profit not set"), "{:?}", r.warnings);
        }
        let stop = api.sent(STOP).unwrap();
        for part in ["side=SELL", "triggerPrice=49000", "closePosition=true", "clientAlgoId=aug-t-sl"] {
            assert!(stop.contains(part), "{stop}");
        }
        assert!(api.sent(ENTRY).unwrap().contains("newClientOrderId=aug-t"));
    }
}

#[tokio::test]
async fn a_short_entry_gets_a_buy_stop() {
    let api = FakeBinance::default();
    let d = RealOrderDraft {
        side: RealOrderSide::Sell,
        stop_loss: Some(51_000.0),
        take_profit: None,
        ..draft(RealOrderType::Limit)
    };
    place(&api, &d).await.unwrap();
    assert!(api.sent(STOP).unwrap().contains("side=BUY&type=STOP_MARKET&triggerPrice=51000"));
}

#[tokio::test]
async fn no_entry_goes_out_without_an_accepted_stop() {
    for kind in BOTH {
        let api = FakeBinance::default().on(STOP, vec![rejected(-2021)]);
        let err = place(&api, &draft(kind)).await.unwrap_err();
        assert!(err.starts_with("Order not sent") && err.contains("-2021"), "{err}");
        assert_eq!(api.sent(ENTRY), None, "{kind:?}");

        // No answer: the stop may exist, so it is removed.
        let api = FakeBinance::default().on(STOP, vec![unknown()]);
        assert!(place(&api, &draft(kind)).await.is_err());
        assert_eq!(api.sent(ENTRY), None);
        assert!(api.sent("DELETE stop").is_some());

        let api = FakeBinance::default();
        let d = RealOrderDraft { stop_loss: None, ..draft(kind) };
        assert!(place(&api, &d).await.unwrap_err().contains("needs a stop-loss"));
        assert_eq!(api.sent(ENTRY), None);
    }
}

#[tokio::test]
async fn a_rejected_entry_takes_its_stop_down() {
    let api = FakeBinance::default().on(ENTRY, vec![rejected(-2019)]);
    let err = place(&api, &draft(RealOrderType::Limit)).await.unwrap_err();
    assert!(err.contains("-2019") && !err.contains("may still be open"), "{err}");
    assert!(api.sent("DELETE stop").unwrap().contains("aug-t-sl"));

    let api = FakeBinance::default()
        .on(ENTRY, vec![rejected(-2019)])
        .on("DELETE stop", vec![unknown()]);
    let err = place(&api, &draft(RealOrderType::Limit)).await.unwrap_err();
    assert!(err.contains("may still be open"), "{err}");
}

#[tokio::test]
async fn an_unanswered_entry_is_looked_up_and_keeps_its_stop() {
    // Found: it did land.
    let api = FakeBinance::default().on(ENTRY, vec![unknown()]);
    let r = place(&api, &draft(RealOrderType::Market)).await.unwrap();
    assert_eq!(r.order_id, "1001");
    assert_eq!(r.stop_loss_status, Some(StopLossStatus::Confirmed));

    // Not found is not proof it never will be: the stop stays.
    for lookup in [unknown(), rejected(-2013)] {
        let api = FakeBinance::default().on(ENTRY, vec![unknown()]).on("GET entry", vec![lookup]);
        let err = place(&api, &draft(RealOrderType::Market)).await.unwrap_err();
        assert!(err.contains("may be open") && err.contains("left in place"), "{err}");
        assert_eq!(api.sent("DELETE stop"), None);
    }
}

#[tokio::test]
async fn a_limit_order_whose_stop_vanished_is_cancelled_unfilled() {
    let api = FakeBinance::default().on("GET stop", vec![stop_status("EXPIRED")]);
    let err = place(&api, &draft(RealOrderType::Limit)).await.unwrap_err();
    assert!(err.starts_with("Order cancelled"), "{err}");
    assert!(api.sent("DELETE entry").unwrap().contains("origClientOrderId=aug-t"));
}

#[tokio::test]
async fn anything_filled_gets_its_stop_again_or_says_it_is_missing() {
    let gone_then_live = || vec![stop_status("EXPIRED"), stop_status("NEW")];
    // Market, and a limit order that could not be cancelled or may have filled.
    for (kind, cancel) in [
        (RealOrderType::Market, None),
        (RealOrderType::Limit, Some(Ok(json!({})))),
        (RealOrderType::Limit, Some(rejected(-2011))),
    ] {
        let mut api = FakeBinance::default().on("GET stop", gone_then_live());
        if let Some(answer) = cancel {
            api = api.on("DELETE entry", vec![answer]);
        }
        let r = place(&api, &draft(kind)).await.unwrap();
        assert_eq!(r.stop_loss_status, Some(StopLossStatus::Confirmed));
        assert_eq!(api.keys().iter().filter(|k| *k == STOP).count(), 2);
    }

    let api = FakeBinance::default()
        .on("GET stop", vec![stop_status("EXPIRED")])
        .on(STOP, vec![Ok(json!({})), rejected(-2021)]);
    let r = place(&api, &draft(RealOrderType::Market)).await.unwrap();
    assert_eq!(r.stop_loss_status, Some(StopLossStatus::Missing));
    assert!(r.warnings[0].contains("Set a stop on Binance now"), "{:?}", r.warnings);
}

#[tokio::test]
async fn an_unreadable_or_not_found_stop_is_never_called_confirmed_or_gone() {
    for answer in [unknown(), stop_status("SOMETHING_NEW"), Ok(json!({})), rejected(-2013)] {
        let api = FakeBinance::default().on("GET stop", vec![answer]);
        let r = place(&api, &draft(RealOrderType::Market)).await.unwrap();
        assert_eq!(r.stop_loss_status, Some(StopLossStatus::Unconfirmed));
        assert_eq!(r.warnings.len(), 1);
        assert_eq!(api.sent("DELETE entry"), None);
    }
    // A read that merely lags is retried.
    let api = FakeBinance::default().on("GET stop", vec![rejected(-2013), stop_status("NEW")]);
    let r = place(&api, &draft(RealOrderType::Market)).await.unwrap();
    assert_eq!(r.stop_loss_status, Some(StopLossStatus::Confirmed));
}

#[tokio::test]
async fn a_stop_that_already_fired_is_not_called_live() {
    for fired in ["TRIGGERING", "TRIGGERED", "FINISHED"] {
        // Fired before the entry filled: the position is open and bare.
        let api = FakeBinance::default()
            .on("GET stop", vec![stop_status(fired)])
            .on("GET position", vec![holding("0"), holding("0.01")])
            .on(STOP, vec![Ok(json!({})), rejected(-2021)]);
        let r = place(&api, &draft(RealOrderType::Market)).await.unwrap();
        assert_eq!(r.stop_loss_status, Some(StopLossStatus::Missing), "{fired}");
        assert_eq!(api.sent(TARGET), None, "{fired}");

        // Fired after it filled: nothing is open, so nothing is armed again.
        let api = FakeBinance::default()
            .on("GET stop", vec![stop_status(fired)])
            .on("GET entry", vec![entry_state("FILLED", "0.01")]);
        let r = place(&api, &draft(RealOrderType::Market)).await.unwrap();
        assert_eq!(r.stop_loss_status, None, "{fired}");
        assert!(r.warnings[0].contains("already fired"), "{:?}", r.warnings);
        assert_eq!(api.keys().iter().filter(|k| *k == STOP).count(), 1);
        assert_eq!(api.sent(TARGET), None, "{fired}");

        // A resting limit order is cancelled.
        let api = FakeBinance::default().on("GET stop", vec![stop_status(fired)]);
        let err = place(&api, &draft(RealOrderType::Limit)).await.unwrap_err();
        assert!(err.starts_with("Order cancelled"), "{err}");
    }
}

#[tokio::test]
async fn flat_is_believed_only_for_a_finished_fill_read_twice() {
    // The fill, or the position, may simply not show yet.
    let (flat, open) = (|| holding("0"), || holding("0.01"));
    for (entry, positions) in [
        (entry_state("NEW", "0"), vec![flat()]),
        (entry_state("PARTIALLY_FILLED", "0.004"), vec![flat()]),
        (unknown(), vec![flat()]),
        // Preflight, first read, second read.
        (entry_state("FILLED", "0.01"), vec![flat(), flat(), open()]),
        (entry_state("FILLED", "0.01"), vec![flat(), unknown()]),
    ] {
        let api = FakeBinance::default()
            .on("GET stop", vec![stop_status("FINISHED"), stop_status("NEW")])
            .on("GET entry", vec![entry])
            .on("GET position", positions);
        let r = place(&api, &draft(RealOrderType::Market)).await.unwrap();
        assert_eq!(r.stop_loss_status, Some(StopLossStatus::Confirmed));
        assert_eq!(api.keys().iter().filter(|k| *k == STOP).count(), 2);
    }
}

#[tokio::test]
async fn a_limit_order_that_could_not_be_cancelled_gets_its_stop_back_and_says_so() {
    for lookup in [entry_state("NEW", "0"), unknown()] {
        let api = FakeBinance::default()
            .on("GET stop", vec![stop_status("FINISHED"), stop_status("NEW")])
            .on("DELETE entry", vec![unknown()])
            .on("GET entry", vec![lookup]);
        let r = place(&api, &draft(RealOrderType::Limit)).await.unwrap();
        assert_eq!(r.stop_loss_status, Some(StopLossStatus::Confirmed));
        assert!(r.warnings[0].contains("may still be open"), "{:?}", r.warnings);
    }
    // The cancel did work; only its reply was lost.
    let api = FakeBinance::default()
        .on("GET stop", vec![stop_status("FINISHED")])
        .on("DELETE entry", vec![unknown()])
        .on("GET entry", vec![entry_state("CANCELED", "0")]);
    let err = place(&api, &draft(RealOrderType::Limit)).await.unwrap_err();
    assert!(err.starts_with("Order cancelled"), "{err}");
}

#[tokio::test]
async fn a_stop_still_executing_is_waited_for() {
    let api = FakeBinance::default()
        .on("GET stop", vec![stop_status("TRIGGERING"), stop_status("TRIGGERED"), stop_status("FINISHED")])
        .on("GET entry", vec![entry_state("FILLED", "0.01")]);
    let r = place(&api, &draft(RealOrderType::Market)).await.unwrap();
    assert_eq!(r.stop_loss_status, None);
    assert_eq!(api.keys().iter().filter(|k| *k == "GET stop").count(), 3);
    assert_eq!(api.keys().iter().filter(|k| *k == STOP).count(), 1);
}

#[tokio::test]
async fn a_waiting_entry_on_the_same_coin_blocks_a_new_one() {
    let order = |reduce: bool, close: bool| Ok(json!([{ "reduceOnly": reduce, "closePosition": close }]));
    for answer in [order(false, false), Ok(json!([{}])), unknown(), Ok(json!({}))] {
        let api = FakeBinance::default().on("GET open orders", vec![answer]);
        let err = place(&api, &draft(RealOrderType::Market)).await.unwrap_err();
        assert!(err.starts_with("Order not sent"), "{err}");
        assert_eq!(api.sent(STOP), None);
    }
    for answer in [order(true, false), order(false, true)] {
        let api = FakeBinance::default().on("GET open orders", vec![answer]);
        assert!(place(&api, &draft(RealOrderType::Market)).await.is_ok());
    }
}

#[tokio::test]
async fn an_open_or_unreadable_position_blocks_a_new_entry() {
    for (answer, says) in [
        (holding("1"), "already open"),
        (holding("-0.02"), "already open"),
        (unknown(), "could not check"),
        (holding("?"), "could not check"),
        (Ok(json!({})), "could not check"),
    ] {
        let api = FakeBinance::default().on("GET position", vec![answer]);
        let err = place(&api, &draft(RealOrderType::Market)).await.unwrap_err();
        assert!(err.starts_with("Order not sent") && err.contains(says), "{err}");
        assert_eq!(api.keys(), ["GET position"]);
    }
}

#[tokio::test]
async fn a_part_fill_that_august_cancels_is_reported_as_one() {
    let api = FakeBinance::default()
        .on("GET stop", vec![stop_status("EXPIRED"), stop_status("NEW")])
        .on("DELETE entry", vec![Ok(json!({ "orderId": 1001, "status": "CANCELED", "executedQty": "0.004" }))]);
    let r = place(&api, &draft(RealOrderType::Limit)).await.unwrap();
    assert_eq!(r.stop_loss_status, Some(StopLossStatus::Confirmed));
    assert_eq!((r.quantity, r.status.as_str()), (0.004, "canceled"));
    assert!(r.warnings[0].contains("Only 0.004 filled"), "{:?}", r.warnings);
}

#[tokio::test]
async fn an_entry_binance_killed_is_not_reported_as_submitted() {
    let dead = || Ok(json!({ "status": "EXPIRED", "executedQty": "0" }));
    for api in [
        FakeBinance::default().on(ENTRY, vec![dead()]),
        FakeBinance::default().on(ENTRY, vec![unknown()]).on("GET entry", vec![dead()]),
    ] {
        let err = place(&api, &draft(RealOrderType::Market)).await.unwrap_err();
        assert!(err.starts_with("Order not placed"), "{err}");
        assert!(api.sent("DELETE stop").is_some());
    }
}

#[tokio::test]
async fn a_cancel_with_no_clear_answer_is_looked_up() {
    for lost in [unknown(), rejected(-2011)] {
        let gone = json!({ "clientOrderId": "aug-t", "status": "CANCELED", "executedQty": "0" });
        let api = FakeBinance::default()
            .on("DELETE entry", vec![lost.clone()])
            .on("GET entry", vec![Ok(gone)]);
        cancel_order(&api, "BTCUSDT", "1001").await.unwrap();
        assert!(api.sent("DELETE stop").is_some() && api.sent("DELETE target").is_some());

        for state in [Ok(json!({ "clientOrderId": "aug-t", "status": "FILLED", "executedQty": "0.01" })), unknown()] {
            let api = FakeBinance::default()
                .on("DELETE entry", vec![lost.clone()])
                .on("GET entry", vec![state]);
            let err = cancel_order(&api, "BTCUSDT", "1001").await.unwrap_err();
            assert!(err.contains("stop-loss was left in place"), "{err}");
            assert_eq!(api.sent("DELETE stop"), None);
        }
    }
}

#[tokio::test]
async fn a_lost_target_warns_but_keeps_the_order() {
    let api = FakeBinance::default().on(TARGET, vec![rejected(-2021)]);
    let r = place(&api, &draft(RealOrderType::Market)).await.unwrap();
    assert_eq!(r.stop_loss_status, Some(StopLossStatus::Confirmed));
    assert!(r.warnings[0].contains("Take-profit not attached"));
}

#[tokio::test]
async fn a_close_needs_no_stop() {
    let api = FakeBinance::default();
    let d = RealOrderDraft { reduce_only: true, stop_loss: None, ..draft(RealOrderType::Market) };
    let r = place(&api, &d).await.unwrap();
    assert_eq!(api.keys(), [ENTRY, "GET algo list"]);
    assert!(api.sent(ENTRY).unwrap().contains("reduceOnly=true"));
    assert_eq!(r.stop_loss_status, None);
}

#[tokio::test]
async fn a_close_with_no_clear_answer_is_looked_up_and_never_called_failed() {
    let close = RealOrderDraft { reduce_only: true, stop_loss: None, ..draft(RealOrderType::Market) };
    let api = FakeBinance::default()
        .on(ENTRY, vec![unknown()])
        .on("GET entry", vec![entry_state("FILLED", "0.01")]);
    assert_eq!(place(&api, &close).await.unwrap().status, "filled");
    assert!(api.sent("GET algo list").is_some());

    let api = FakeBinance::default().on(ENTRY, vec![unknown()]).on("GET entry", vec![unknown()]);
    let err = place(&api, &close).await.unwrap_err();
    assert!(err.contains("did not confirm this close") && err.contains("may have gone through"), "{err}");

    let api = FakeBinance::default()
        .on(ENTRY, vec![unknown()])
        .on("GET entry", vec![entry_state("EXPIRED", "0")]);
    assert!(place(&api, &close).await.unwrap_err().contains("Nothing was closed"));
}

#[tokio::test]
async fn a_second_entry_is_refused_not_queued_while_one_is_being_placed() {
    let api = FakeBinance::default().slow("GET position", Duration::from_millis(50));
    let order = draft(RealOrderType::Market);
    let (a, b) = tokio::join!(place(&api, &order), place(&api, &order));
    assert!(a.is_ok());
    assert!(b.unwrap_err().contains("another order is still being placed"));
    assert_eq!(api.keys().iter().filter(|k| *k == ENTRY).count(), 1);
    assert!(place(&api, &order).await.is_ok(), "free again afterwards");
}

#[tokio::test]
async fn cancelling_removes_the_exits_only_when_nothing_filled() {
    let api = FakeBinance::default();
    cancel_order(&api, "BTCUSDT", "1001").await.unwrap();
    assert_eq!(api.keys(), ["DELETE entry", "DELETE stop", "DELETE target"]);

    for reply in [
        json!({ "clientOrderId": "aug-t", "executedQty": "0.004" }),
        json!({ "clientOrderId": "aug-t" }),
        json!({ "clientOrderId": "aug-t", "executedQty": "?" }),
        json!({ "clientOrderId": "web_abc", "executedQty": "0" }),
    ] {
        let api = FakeBinance::default().on("DELETE entry", vec![Ok(reply)]);
        cancel_order(&api, "BTCUSDT", "1001").await.unwrap();
        assert_eq!(api.keys(), ["DELETE entry"]);
    }

    // Already gone is fine; a failed removal is reported.
    let api = FakeBinance::default().on("DELETE target", vec![rejected(-2011)]);
    assert!(cancel_order(&api, "BTCUSDT", "1001").await.is_ok());
    let api = FakeBinance::default().on("DELETE stop", vec![unknown()]);
    let err = cancel_order(&api, "BTCUSDT", "1001").await.unwrap_err();
    assert!(err.starts_with("Order cancelled, but"), "{err}");
    assert!(api.sent("DELETE target").is_some());
}

#[test]
fn only_a_clear_refusal_counts_as_refused() {
    assert!(!BinanceFailure::from_reply(400, -2021, "x").may_have_landed());
    assert!(BinanceFailure::from_reply(400, -1007, "x").may_have_landed());
    assert!(BinanceFailure::from_reply(503, -1008, "x").may_have_landed());
    assert!(!BinanceFailure::NotSent("x".into()).may_have_landed());
    assert!(new_order_tag().len() + 3 <= 36);
}
