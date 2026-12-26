//! Binance USDT-M order placement: the stop-loss goes FIRST.
//!
//! Binance takes the entry and its stop as separate requests, so one can land
//! without the other. Every opening order here arms the stop, then sends the
//! entry, then reads the stop back. A refused stop means no entry; an entry
//! whose fate is unknown keeps its stop. The exits close the whole position, so
//! an entry is refused while a position or another entry is open on the symbol.

use std::fmt;
use std::future::Future;
use std::time::Duration;

use serde_json::Value;
use tokio::sync::Mutex;

use super::binance_leftovers::{clear_after_close, refuse_if_leftovers};
use super::clients::{fmt_num, parse_f64, validate_order_id, validate_symbol};
use super::vault::{now_ms, random_hex, DecryptedCredentials};
use super::{RealOrderDraft, RealOrderReceipt, RealOrderSide, RealOrderType, StopLossStatus};

/// Why a Binance call failed, split by whether the request can have taken effect.
#[derive(Debug, Clone)]
pub(super) enum BinanceFailure {
    /// It never left this computer.
    NotSent(String),
    /// Binance answered and refused it.
    Rejected { code: i64, msg: String },
    /// No usable answer: it may or may not have gone through.
    Unknown(String),
}

impl BinanceFailure {
    /// Binance's own "status unknown" answers: -1000, -1001, -1006, -1007 and any 5xx.
    pub(super) fn from_reply(http_status: u16, code: i64, msg: &str) -> Self {
        if http_status >= 500 || matches!(code, -1000 | -1001 | -1006 | -1007) {
            Self::Unknown(format!("Binance error ({code}): {msg}"))
        } else {
            Self::Rejected { code, msg: msg.to_owned() }
        }
    }

    fn may_have_landed(&self) -> bool {
        matches!(self, Self::Unknown(_))
    }

    /// The order named in a cancel or lookup is not there (any more).
    pub(super) fn is_no_such_order(&self) -> bool {
        matches!(self, Self::Rejected { code: -2011 | -2013, .. })
    }
}

impl fmt::Display for BinanceFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotSent(text) | Self::Unknown(text) => f.write_str(text),
            Self::Rejected { code, msg } => write!(f, "Binance error ({code}): {msg}"),
        }
    }
}

/// One signed Binance call. A trait so the order sequence is tested without a network.
pub(super) trait BinanceApi: Sync {
    fn call(
        &self,
        method: &str,
        path: &str,
        params: &[(&str, String)],
    ) -> impl Future<Output = Result<Value, BinanceFailure>> + Send;

    /// Held while an entry is checked and placed: two checking side by side would
    /// each find the symbol free.
    fn entry_lock(&self) -> &Mutex<()>;

    /// Current wall-clock ms; overridden by FakeBinance so time-age tests run without real sleeps.
    fn now_ms(&self) -> u64 {
        super::vault::now_ms()
    }

    /// Pause between lagging Binance reads; overridden to zero in unit tests.
    fn settle(&self) -> Duration {
        SETTLE
    }
}

const ORDER_PATH: &str = "/fapi/v1/order";
const ALGO_PATH: &str = "/fapi/v1/algoOrder";
const POSITION_PATH: &str = "/fapi/v3/positionRisk";
const OPEN_ORDERS_PATH: &str = "/fapi/v1/openOrders";
/// Between reads that Binance may answer before its own state has caught up.
pub(super) const SETTLE: Duration = Duration::from_millis(300);
const TAG_PREFIX: &str = "aug-";

/// The entry's client id. Its stop and target are `<tag>-sl` and `<tag>-tp`, which
/// is how a later cancel finds them.
pub(super) fn new_order_tag() -> String {
    format!("{TAG_PREFIX}{}", random_hex(8))
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Exit {
    StopLoss,
    TakeProfit,
}

impl Exit {
    fn order_type(self) -> &'static str {
        match self {
            Self::StopLoss => "STOP_MARKET",
            Self::TakeProfit => "TAKE_PROFIT_MARKET",
        }
    }

    fn client_id(self, tag: &str) -> String {
        match self {
            Self::StopLoss => format!("{tag}-sl"),
            Self::TakeProfit => format!("{tag}-tp"),
        }
    }
}

/// The entry tag and kind behind a `clientAlgoId` August made; `None` for any other.
pub(super) fn exit_of(client_id: &str) -> Option<(&str, Exit)> {
    let (tag, exit) = client_id
        .strip_suffix("-sl")
        .map(|tag| (tag, Exit::StopLoss))
        .or_else(|| client_id.strip_suffix("-tp").map(|tag| (tag, Exit::TakeProfit)))?;
    let body = tag.strip_prefix(TAG_PREFIX)?;
    (!body.is_empty()).then_some((tag, exit))
}

/// `closePosition` sizes the exit to whatever is open when it fires, so a partly
/// filled limit order is covered and an unfilled one has nothing to close.
async fn arm_exit<A: BinanceApi>(
    api: &A,
    exit: Exit,
    symbol: &str,
    entry_side: RealOrderSide,
    trigger: f64,
    tag: &str,
) -> Result<(), BinanceFailure> {
    let close_side = match entry_side {
        RealOrderSide::Buy => "SELL",
        RealOrderSide::Sell => "BUY",
    };
    api.call(
        "POST",
        ALGO_PATH,
        &[
            ("algoType", "CONDITIONAL".to_owned()),
            ("symbol", symbol.to_owned()),
            ("side", close_side.to_owned()),
            ("type", exit.order_type().to_owned()),
            ("triggerPrice", fmt_num(trigger)),
            ("closePosition", "true".to_owned()),
            ("clientAlgoId", exit.client_id(tag)),
        ],
    )
    .await
    .map(|_| ())
}

/// Remove an exit; one that is already gone counts as removed.
pub(super) async fn disarm_exit<A: BinanceApi>(
    api: &A,
    exit: Exit,
    tag: &str,
) -> Result<(), BinanceFailure> {
    match api
        .call("DELETE", ALGO_PATH, &[("clientAlgoId", exit.client_id(tag))])
        .await
    {
        Err(err) if !err.is_no_such_order() => Err(err),
        _ => Ok(()),
    }
}

enum StopState {
    Live,
    /// It triggered. Whether that closed anything depends on when the entry filled.
    Fired,
    Dropped,
    Unreadable(String),
}

/// "Not found" right after placing can be a lagging read, so it is retried and
/// never taken as proof that the stop is gone. A stop still executing is waited for.
async fn read_stop<A: BinanceApi>(api: &A, tag: &str) -> StopState {
    let mut last = StopState::Unreadable(String::new());
    for attempt in 0..3 {
        if attempt > 0 {
            let pause = api.settle();
            if !pause.is_zero() {
                tokio::time::sleep(pause).await;
            }
        }
        let id = Exit::StopLoss.client_id(tag);
        match api.call("GET", ALGO_PATH, &[("clientAlgoId", id)]).await {
            Ok(v) => match v.get("algoStatus").and_then(Value::as_str).unwrap_or("") {
                "NEW" => return StopState::Live,
                "FINISHED" => return StopState::Fired,
                "TRIGGERING" | "TRIGGERED" => last = StopState::Fired,
                "CANCELED" | "CANCELLED" | "EXPIRED" | "REJECTED" => return StopState::Dropped,
                other => {
                    return StopState::Unreadable(format!("Binance reported status '{other}'"));
                }
            },
            Err(err) => last = StopState::Unreadable(err.to_string()),
        }
    }
    last
}

/// Whether a position is open on the symbol; `Err` when Binance did not say.
async fn has_position<A: BinanceApi>(api: &A, symbol: &str) -> Result<bool, String> {
    let reply = api
        .call("GET", POSITION_PATH, &[("symbol", symbol.to_owned())])
        .await
        .map_err(|e| e.to_string())?;
    let rows = reply.as_array().ok_or("unexpected position reply")?;
    let mut open = false;
    for row in rows {
        let amount = row.get("positionAmt").and_then(Value::as_str);
        let amount: f64 = amount
            .and_then(|a| a.trim().parse().ok())
            .ok_or("unexpected position reply")?;
        open |= amount != 0.0;
    }
    Ok(open)
}

/// Whether an order that could still open a position is waiting on the symbol.
pub(super) async fn has_waiting_entry<A: BinanceApi>(api: &A, symbol: &str) -> Result<bool, String> {
    let reply = api
        .call("GET", OPEN_ORDERS_PATH, &[("symbol", symbol.to_owned())])
        .await
        .map_err(|e| e.to_string())?;
    let rows = reply.as_array().ok_or("unexpected open-orders reply")?;
    let is_set = |row: &Value, key: &str| row.get(key).and_then(Value::as_bool) == Some(true);
    Ok(rows
        .iter()
        .any(|row| !is_set(row, "reduceOnly") && !is_set(row, "closePosition")))
}

/// One August trade per symbol: its exits would close anything else open there.
async fn refuse_if_busy<A: BinanceApi>(api: &A, symbol: &str) -> Result<(), String> {
    let busy = match has_position(api, symbol).await {
        Ok(true) => Ok(Some("position")),
        Ok(false) => has_waiting_entry(api, symbol)
            .await
            .map(|waiting| waiting.then_some("entry order")),
        Err(why) => Err(why),
    };
    match busy {
        Ok(None) => Ok(()),
        Ok(Some(what)) => Err(format!(
            "Order not sent: a {symbol} {what} is already open on Binance. August opens one trade per coin there, because its stop-loss closes the whole position."
        )),
        Err(why) => Err(format!(
            "Order not sent: August could not check what is already open on {symbol} ({why})."
        )),
    }
}

/// True only when the entry is over, something filled, and the position reads flat
/// twice. Anything less may just be a fill that does not show yet.
async fn stop_closed_it<A: BinanceApi>(api: &A, symbol: &str, tag: &str) -> bool {
    let Ok(order) = find_entry(api, symbol, tag).await else {
        return false;
    };
    if !is_over(&order) || filled_qty(&order).is_none_or(|qty| qty <= 0.0) {
        return false;
    }
    reads_flat(api, symbol).await == Ok(true)
}

/// No position on two reads a moment apart; one flat read may just be lagging.
pub(super) async fn reads_flat<A: BinanceApi>(api: &A, symbol: &str) -> Result<bool, String> {
    if has_position(api, symbol).await? {
        return Ok(false);
    }
    let pause = api.settle();
    if !pause.is_zero() {
        tokio::time::sleep(pause).await;
    }
    Ok(!has_position(api, symbol).await?)
}

pub(super) async fn find_entry<A: BinanceApi>(
    api: &A,
    symbol: &str,
    tag: &str,
) -> Result<Value, BinanceFailure> {
    let lookup = [("symbol", symbol.to_owned()), ("origClientOrderId", tag.to_owned())];
    api.call("GET", ORDER_PATH, &lookup).await
}

async fn cancel_entry<A: BinanceApi>(
    api: &A,
    symbol: &str,
    id: (&str, String),
) -> Result<Value, BinanceFailure> {
    api.call("DELETE", ORDER_PATH, &[("symbol", symbol.to_owned()), id])
        .await
}

/// The filled quantity, only when Binance states it.
fn filled_qty(order: &Value) -> Option<f64> {
    order.get("executedQty")?.as_str()?.trim().parse().ok()
}

fn nothing_filled(order: &Value) -> bool {
    filled_qty(order) == Some(0.0)
}

/// The order is over and will not fill any further.
fn is_dead(order: &Value) -> bool {
    matches!(
        order.get("status").and_then(Value::as_str),
        Some("CANCELED" | "EXPIRED" | "EXPIRED_IN_MATCH" | "REJECTED")
    )
}

fn is_filled(order: &Value) -> bool {
    order.get("status").and_then(Value::as_str) == Some("FILLED")
}

pub(super) fn is_over(order: &Value) -> bool {
    is_dead(order) || is_filled(order)
}

pub(super) async fn place_order<A: BinanceApi>(
    api: &A,
    creds: &DecryptedCredentials,
    draft: &RealOrderDraft,
    tag: &str,
) -> Result<RealOrderReceipt, String> {
    let symbol = validate_symbol(&draft.symbol)?;
    if draft.reduce_only {
        let reply = match send_entry(api, &symbol, draft, tag).await {
            Err(err) if err.may_have_landed() => {
                find_entry(api, &symbol, tag).await.map_err(|_| {
                    format!("Binance did not confirm this close ({err}). It may have gone through. Check Binance before trying again.")
                })?
            }
            other => other.map_err(|e| e.to_string())?,
        };
        if is_dead(&reply) && nothing_filled(&reply) {
            return Err("Binance ended the close order before it filled. Nothing was closed.".into());
        }
        let notes = clear_after_close(api, &symbol).await;
        return Ok(receipt(creds, draft, &reply, notes, None));
    }

    let stop = draft
        .stop_loss
        .filter(|sl| sl.is_finite() && *sl > 0.0)
        .ok_or("Order not sent: a Binance entry needs a stop-loss.")?;
    // Refused, not queued: a wait would send it at a price the trader never saw.
    let Ok(_placing) = api.entry_lock().try_lock() else {
        return Err("Order not sent: another order is still being placed. Preview it again in a moment.".into());
    };
    refuse_if_busy(api, &symbol).await?;
    refuse_if_leftovers(api, &symbol).await?;
    let mut warnings = Vec::new();
    if let Some(lev) = draft.leverage {
        let params = [("symbol", symbol.clone()), ("leverage", lev.to_string())];
        if let Err(err) = api.call("POST", "/fapi/v1/leverage", &params).await {
            warnings.push(format!("Leverage update warning: {err}"));
        }
    }

    // 1. The stop. No stop, no entry.
    if let Err(err) = arm_exit(api, Exit::StopLoss, &symbol, draft.side, stop, tag).await {
        let mut text = format!(
            "Order not sent: Binance did not accept the stop-loss at {} ({err}).",
            fmt_num(stop)
        );
        if err.may_have_landed() && disarm_exit(api, Exit::StopLoss, tag).await.is_err() {
            text.push_str(" That stop may still be open on Binance; cancel it there.");
        }
        return Err(text);
    }

    // 2. The entry.
    let sent = match send_entry(api, &symbol, draft, tag).await {
        Err(err) if err.may_have_landed() => {
            Ok(find_entry(api, &symbol, tag).await.map_err(|_| {
                format!(
                    "Binance did not confirm this order ({err}). It may be open. Its stop-loss at {} was left in place. Check Binance before trying again.",
                    fmt_num(stop)
                )
            })?)
        }
        other => other.map_err(|e| e.to_string()),
    };
    let sent = match sent {
        Ok(order) if is_dead(&order) && nothing_filled(&order) => {
            Err("Binance ended the order before anything filled".to_owned())
        }
        other => other,
    };
    let mut reply = match sent {
        Ok(reply) => reply,
        Err(why) => {
            let mut text = format!("Order not placed: {why}.");
            if disarm_exit(api, Exit::StopLoss, tag).await.is_err() {
                text.push_str(&format!(
                    " Its stop-loss at {} may still be open on Binance; cancel it there.",
                    fmt_num(stop)
                ));
            }
            return Err(text);
        }
    };

    // 3. Read the stop back: accepted is not the same as still there.
    let stop_status =
        confirm_stop(api, &symbol, draft, stop, tag, &mut reply, &mut warnings).await?;

    // 4. The target. It closes the whole position too, so on a resting limit order it
    // could fire before the fill; there the trader adds it. Losing it only warns.
    if let Some(tp) = draft.take_profit {
        if matches!(draft.order_type, RealOrderType::Limit) {
            warnings.push(format!(
                "Take-profit not set. Add it at {} on Binance after the order fills.",
                fmt_num(tp)
            ));
        } else if matches!(stop_status, Some(StopLossStatus::Confirmed | StopLossStatus::Unconfirmed)) {
            if let Err(err) = arm_exit(api, Exit::TakeProfit, &symbol, draft.side, tp, tag).await {
                warnings.push(format!("Take-profit not attached: {err}"));
            }
        }
    }
    Ok(receipt(creds, draft, &reply, warnings, stop_status))
}

/// Read the stop back after the entry is in. If it is no longer live, a limit order
/// that has not filled is cancelled (`Err`) and anything filled gets the stop again.
/// `None` means the stop already closed the position.
async fn confirm_stop<A: BinanceApi>(
    api: &A,
    symbol: &str,
    draft: &RealOrderDraft,
    stop: f64,
    tag: &str,
    reply: &mut Value,
    warnings: &mut Vec<String>,
) -> Result<Option<StopLossStatus>, String> {
    let unreadable = |why: String| {
        format!("Binance accepted the stop-loss, but it could not be read back ({why}). Check it on Binance.")
    };
    let state = read_stop(api, tag).await;
    match state {
        StopState::Live => return Ok(Some(StopLossStatus::Confirmed)),
        StopState::Unreadable(why) => {
            warnings.push(unreadable(why));
            return Ok(Some(StopLossStatus::Unconfirmed));
        }
        StopState::Fired | StopState::Dropped => {}
    }
    if matches!(draft.order_type, RealOrderType::Limit) {
        let ended = match cancel_entry(api, symbol, ("origClientOrderId", tag.to_owned())).await {
            Ok(order) => Some(order),
            Err(_) => find_entry(api, symbol, tag).await.ok().filter(is_over),
        };
        match ended {
            Some(order) if nothing_filled(&order) => {
                return Err("Order cancelled: its stop-loss was no longer live on Binance before the order filled. Nothing was bought or sold.".into());
            }
            Some(order) => {
                if !is_filled(&order) {
                    warnings.push(match filled_qty(&order) {
                        Some(qty) => format!("Only {} filled; the rest was cancelled.", fmt_num(qty)),
                        None => "The unfilled part of this order was cancelled. Check the filled size on Binance.".into(),
                    });
                }
                *reply = order;
            }
            None => warnings.push("Its stop-loss was not live, so August tried to cancel this order, but Binance did not confirm. The order may still be open. Check it on Binance.".into()),
        }
    }
    if matches!(state, StopState::Fired) && stop_closed_it(api, symbol, tag).await {
        warnings.push("The stop-loss already fired and no position is open. Check the result on Binance.".into());
        return Ok(None);
    }
    let why = match arm_exit(api, Exit::StopLoss, symbol, draft.side, stop, tag).await {
        Err(err) if !err.may_have_landed() => err.to_string(),
        _ => match read_stop(api, tag).await {
            StopState::Live => return Ok(Some(StopLossStatus::Confirmed)),
            StopState::Unreadable(why) => {
                warnings.push(unreadable(why));
                return Ok(Some(StopLossStatus::Unconfirmed));
            }
            StopState::Fired => "the stop fired again; check whether a position is still open".to_owned(),
            StopState::Dropped => "Binance dropped it twice".to_owned(),
        },
    };
    warnings.push(format!("Set a stop on Binance now, or close the position ({why})."));
    Ok(Some(StopLossStatus::Missing))
}

async fn send_entry<A: BinanceApi>(
    api: &A,
    symbol: &str,
    draft: &RealOrderDraft,
    tag: &str,
) -> Result<Value, BinanceFailure> {
    let side = match draft.side {
        RealOrderSide::Buy => "BUY",
        RealOrderSide::Sell => "SELL",
    };
    let mut params = vec![
        ("symbol", symbol.to_owned()),
        ("side", side.to_owned()),
        (
            "type",
            match draft.order_type {
                RealOrderType::Market => "MARKET".to_owned(),
                RealOrderType::Limit => "LIMIT".to_owned(),
            },
        ),
        ("quantity", fmt_num(draft.quantity)),
        ("newClientOrderId", tag.to_owned()),
    ];
    if matches!(draft.order_type, RealOrderType::Limit) {
        if let Some(px) = draft.price {
            params.push(("price", fmt_num(px)));
            params.push(("timeInForce", "GTC".to_owned()));
        }
    }
    if draft.reduce_only {
        params.push(("reduceOnly", "true".to_owned()));
    }
    api.call("POST", ORDER_PATH, &params).await
}

fn receipt(
    creds: &DecryptedCredentials,
    draft: &RealOrderDraft,
    reply: &Value,
    warnings: Vec<String>,
    stop_loss_status: Option<StopLossStatus>,
) -> RealOrderReceipt {
    let avg_px = parse_f64(reply.get("avgPrice"));
    // A dead order that partly filled is only as big as its fill.
    let quantity = filled_qty(reply)
        .filter(|qty| is_dead(reply) && *qty > 0.0)
        .unwrap_or(draft.quantity);
    RealOrderReceipt {
        ok: true,
        connection_id: creds.id.clone(),
        venue: creds.venue,
        mode: creds.mode,
        symbol: draft.symbol.clone(),
        side: draft.side,
        order_type: draft.order_type,
        order_id: reply
            .get("orderId")
            .map(|v| v.to_string().trim_matches('"').to_owned())
            .unwrap_or_default(),
        status: reply
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("SUBMITTED")
            .to_lowercase(),
        quantity,
        price: if avg_px > 0.0 {
            Some(avg_px)
        } else {
            draft.price.or(draft.reference_price)
        },
        stop_loss_status,
        warnings,
        executed_at: now_ms(),
        error: None,
    }
}

/// Cancel an open order. If August placed it and none of it filled, its stop and
/// target go too; a partly filled order keeps them, because a position is open.
pub(super) async fn cancel_order<A: BinanceApi>(
    api: &A,
    symbol: &str,
    order_id: &str,
) -> Result<(), String> {
    let symbol = validate_symbol(symbol)?;
    let order_id = validate_order_id(order_id)?;
    let order = match cancel_entry(api, &symbol, ("orderId", order_id.clone())).await {
        Ok(order) => order,
        // The cancel may have worked, or the order ended earlier: ask which.
        Err(err) if err.may_have_landed() || err.is_no_such_order() => {
            let lookup = [("symbol", symbol), ("orderId", order_id)];
            match api.call("GET", ORDER_PATH, &lookup).await {
                Ok(order) if is_dead(&order) => order,
                _ => {
                    return Err(format!(
                        "{err}. If August placed this order, its stop-loss was left in place. Check it on Binance."
                    ));
                }
            }
        }
        Err(err) => return Err(err.to_string()),
    };
    let tag = order.get("clientOrderId").and_then(Value::as_str).unwrap_or("");
    if !tag.starts_with(TAG_PREFIX) || !nothing_filled(&order) {
        return Ok(());
    }
    let stop = disarm_exit(api, Exit::StopLoss, tag).await;
    let target = disarm_exit(api, Exit::TakeProfit, tag).await;
    stop.and(target).map_err(|err| {
        format!("Order cancelled, but its stop-loss or target may still be open on Binance; cancel it there ({err}).")
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::exchange::{ExchangeMode, ExchangeVenue};
    use serde_json::json;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;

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
}
