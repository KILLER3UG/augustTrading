//! Places orders on Binance USDT-M, stop-loss first.
//!
//! Binance takes the entry and the stop as separate requests, so one can fail alone. Every order
//! here sets the stop, sends the entry, then reads the stop back. A refused stop means no entry.
//! When the fate of an entry is unknown, its stop stays.
//!
//! The exits close the whole position, so an entry is refused while the symbol has a position or
//! another open entry.

#[cfg(test)]
pub(super) mod tests;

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

/// Set an exit with `closePosition`, which closes whatever is open when it fires. So a partly
/// filled order is covered, and an unfilled one has nothing to close.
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

/// Read a stop back. "Not found" right after placing can be a late read, so it is retried and never
/// means that the stop is gone. A stop that is executing is waited for.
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

/// Whether the stop closed the position: the entry is over, something filled, and the position
/// reads flat twice. Anything less can be a fill that does not show yet.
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

    // 4. The target. It also closes the whole position, so on a waiting limit order it could fire
    //    before the fill. There the trader adds it later. Without a target, only a warning.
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

/// Read the stop back after the entry. If it is gone, an unfilled limit order is cancelled (`Err`),
/// and a filled part gets the stop again. `None` means that the stop already closed the position.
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

/// Cancel an open order. When August placed it and nothing filled, its stop and target go too. A
/// partly filled order keeps them.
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
