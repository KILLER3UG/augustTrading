//! Bitget v2, USDT-M futures.

use std::time::Duration;

use serde_json::{json, Value};

use super::common::{
    fmt_num, has_stop, is_expected_stop, known_price, parse_f64, percent_encode_param, side_word,
    stop_warning, submitted_receipt, text, validate_order_id, validate_symbol,
};
use super::passphrase_api::PassphraseApi;
use super::super::{
    ExchangeAccountSnapshot, ExchangeClosedFill, ExchangeOpenOrder, ExchangePosition,
    RealOrderDraft, RealOrderReceipt, RealOrderType, StopLossStatus,
};
use super::super::vault::{now_ms, DecryptedCredentials};

pub(super) const API: PassphraseApi = PassphraseApi {
    name: "Bitget",
    ok_code: "00000",
    key_header: "ACCESS-KEY",
    sign_header: "ACCESS-SIGN",
    timestamp_header: "ACCESS-TIMESTAMP",
    passphrase_header: "ACCESS-PASSPHRASE",
    demo_header: "paptrading",
    format_timestamp: |ms| ms.to_string(),
};

async fn get(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    path_and_query: &str,
) -> Result<Value, String> {
    API.request(client, creds, "GET", path_and_query, None).await
}

async fn post(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    path: &str,
    body: Value,
) -> Result<Value, String> {
    API.request(client, creds, "POST", path, Some(body)).await
}

/// Bitget wraps some lists in `entrustedList` and sends others bare.
fn order_list(data: &Value) -> &[Value] {
    data.get("entrustedList")
        .and_then(Value::as_array)
        .or_else(|| data.as_array())
        .map_or(&[], Vec::as_slice)
}

fn trade_side(item: &Value) -> String {
    if text(item, "holdSide").eq_ignore_ascii_case("short") {
        "short".into()
    } else {
        "long".into()
    }
}

/// The account. Positions or orders that can't be read are left empty.
pub(super) async fn snapshot(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
) -> Result<ExchangeAccountSnapshot, String> {
    let accounts =
        get(client, creds, "/api/v2/mix/account/accounts?productType=USDT-FUTURES").await?;
    let usdt = accounts
        .as_array()
        .and_then(|all| all.iter().find(|a| text(a, "marginCoin").eq_ignore_ascii_case("USDT")))
        .unwrap_or(&Value::Null);
    let available = parse_f64(usdt.get("available"));
    let equity = parse_f64(usdt.get("accountEquity"));
    let unrealized = parse_f64(usdt.get("unrealizedPL"));
    let wallet = if equity > 0.0 { equity - unrealized } else { available };

    let positions = get(
        client,
        creds,
        "/api/v2/mix/position/all-position?productType=USDT-FUTURES&marginCoin=USDT",
    )
    .await
    .unwrap_or_default();
    let orders = get(client, creds, "/api/v2/mix/order/orders-pending?productType=USDT-FUTURES")
        .await
        .unwrap_or_default();

    Ok(ExchangeAccountSnapshot {
        connection_id: creds.id.clone(),
        venue: creds.venue,
        mode: creds.mode,
        label: creds.label.clone(),
        wallet_balance_usd: wallet,
        available_balance_usd: available,
        unrealized_pnl_usd: unrealized,
        equity_usd: if equity > 0.0 { equity } else { wallet + unrealized },
        positions: positions
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(read_position)
            .collect(),
        open_orders: orders
            .get("entrustedList")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(read_open_order)
            .collect(),
        recent_closed_fills: Vec::new(),
        notes: Vec::new(),
        fetched_at: now_ms(),
    })
}

fn read_position(p: &Value) -> Option<ExchangePosition> {
    let quantity = parse_f64(p.get("total"));
    if quantity <= 0.0 {
        return None;
    }
    Some(ExchangePosition {
        symbol: text(p, "symbol").to_owned(),
        side: trade_side(p),
        quantity,
        entry_price: parse_f64(p.get("openPriceAvg")),
        mark_price: parse_f64(p.get("markPrice")),
        unrealized_pnl_usd: parse_f64(p.get("unrealizedPL")),
        leverage: parse_f64(p.get("leverage")).max(1.0) as u32,
        liquidation_price: known_price(parse_f64(p.get("liquidationPrice"))),
    })
}

fn read_open_order(o: &Value) -> ExchangeOpenOrder {
    ExchangeOpenOrder {
        order_id: text(o, "orderId").to_owned(),
        symbol: text(o, "symbol").to_owned(),
        side: text(o, "side").to_lowercase(),
        order_type: text(o, "orderType").to_lowercase(),
        quantity: parse_f64(o.get("size")),
        price: parse_f64(o.get("price")),
        status: o.get("status").and_then(Value::as_str).unwrap_or("live").to_owned(),
    }
}

/// The last 20 closed trades.
pub(super) async fn closed_trades(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
) -> Result<Vec<ExchangeClosedFill>, String> {
    let path = "/api/v2/mix/position/history-position?productType=USDT-FUTURES&limit=20";
    Ok(parse_closed_fills(&get(client, creds, path).await?))
}

pub(super) fn parse_closed_fills(data: &Value) -> Vec<ExchangeClosedFill> {
    data.get("list")
        .and_then(Value::as_array)
        .or_else(|| data.as_array())
        .into_iter()
        .flatten()
        .filter_map(read_closed_fill)
        .collect()
}

fn read_closed_fill(item: &Value) -> Option<ExchangeClosedFill> {
    let symbol = text(item, "symbol").to_uppercase();
    let closed_at = parse_f64(item.get("uTime").or_else(|| item.get("cTime"))) as u64;
    if symbol.is_empty() || closed_at == 0 {
        return None;
    }
    let fill_id = match text(item, "positionId") {
        "" => format!("{symbol}-{closed_at}"),
        id => id.to_owned(),
    };
    let opened_at = parse_f64(item.get("cTime")) as u64;
    // Bitget writes a paid fee as a negative number and a rebate as a positive one. August does the
    // opposite.
    let fees = -(parse_f64(item.get("openFee")) + parse_f64(item.get("closeFee")));
    Some(ExchangeClosedFill {
        fill_id,
        symbol,
        side: trade_side(item),
        quantity: parse_f64(item.get("closeTotalPos")).abs(),
        entry_price: known_price(parse_f64(item.get("openAvgPrice"))),
        exit_price: known_price(parse_f64(item.get("closeAvgPrice"))),
        realized_pnl_usd: parse_f64(item.get("netProfit").or_else(|| item.get("pnl"))),
        // Turns -0 into 0.
        fees_usd: if fees == 0.0 { 0.0 } else { fees },
        funding_usd: parse_f64(item.get("totalFunding")),
        leverage: None,
        opened_at: (opened_at > 0).then_some(opened_at),
        closed_at,
        still_open: false,
        entry_order_ids: Vec::new(),
    })
}

/// Places the order with its stop and target attached, then looks the stop up on Bitget.
pub(super) async fn place_order(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    draft: &RealOrderDraft,
) -> Result<RealOrderReceipt, String> {
    let symbol = validate_symbol(&draft.symbol)?;
    if !draft.reduce_only && !has_stop(draft) {
        return Err("a Bitget entry needs a stop-loss".into());
    }
    let mut warnings = Vec::new();
    if let (false, Some(leverage)) = (draft.reduce_only, draft.leverage) {
        let body = json!({
            "symbol": symbol,
            "productType": "USDT-FUTURES",
            "marginCoin": "USDT",
            "leverage": leverage.to_string(),
        });
        if let Err(err) = post(client, creds, "/api/v2/mix/account/set-leverage", body).await {
            warnings.push(format!("Leverage update warning: {err}"));
        }
    }

    let body = order_body(draft, &symbol);
    let data = post(client, creds, "/api/v2/mix/order/place-order", body).await?;
    let order_id = text(&data, "orderId").to_owned();

    let stop_loss_status = if draft.reduce_only {
        None
    } else {
        let (status, last_error) = find_stop(client, creds, draft, &symbol, &order_id).await;
        warnings.extend(stop_warning(API.name, status, last_error));
        Some(status)
    };
    Ok(submitted_receipt(creds, draft, order_id, draft.quantity, stop_loss_status, warnings))
}

fn order_body(draft: &RealOrderDraft, symbol: &str) -> Value {
    let mut body = json!({
        "symbol": symbol,
        "productType": "USDT-FUTURES",
        "marginMode": "isolated",
        "marginCoin": "USDT",
        "size": fmt_num(draft.quantity),
        "side": side_word(draft.side),
        "orderType": match draft.order_type {
            RealOrderType::Market => "market",
            RealOrderType::Limit => "limit",
        },
        "reduceOnly": if draft.reduce_only { "yes" } else { "no" },
    });
    if let (RealOrderType::Limit, Some(price)) = (draft.order_type, draft.price) {
        body["price"] = json!(fmt_num(price));
        body["force"] = json!("gtc");
    }
    if !draft.reduce_only {
        if let Some(target) = draft.take_profit {
            body["presetStopSurplusPrice"] = json!(fmt_num(target));
        }
        if let Some(stop) = draft.stop_loss {
            body["presetStopLossPrice"] = json!(fmt_num(stop));
        }
    }
    body
}

/// Looks for the stop twice, 250 ms apart, because Bitget creates it a moment after the order. Also
/// returns the last error.
async fn find_stop(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    draft: &RealOrderDraft,
    symbol: &str,
    order_id: &str,
) -> (StopLossStatus, Option<String>) {
    let expected = draft.stop_loss.unwrap_or(0.0);
    let coin = percent_encode_param(symbol);
    let plans_path = format!(
        "/api/v2/mix/order/orders-plan-pending?productType=USDT-FUTURES&planType=profit_loss&symbol={coin}"
    );
    let orders_path =
        format!("/api/v2/mix/order/orders-pending?productType=USDT-FUTURES&symbol={coin}");
    let mut status = StopLossStatus::Missing;
    let mut last_error = None;
    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let found = async {
            let plans = get(client, creds, &plans_path).await?;
            if has_live_stop(&plans, None, symbol, order_id, expected) {
                return Ok(true);
            }
            // A limit order that still waits keeps its stop on the order itself.
            if !matches!(draft.order_type, RealOrderType::Limit) {
                return Ok(false);
            }
            let orders = get(client, creds, &orders_path).await?;
            Ok(has_live_stop(&plans, Some(&orders), symbol, order_id, expected))
        };
        status = match found.await {
            Ok(true) => return (StopLossStatus::Confirmed, last_error),
            Ok(false) => StopLossStatus::Missing,
            Err(e) => {
                last_error = Some(e);
                StopLossStatus::Unconfirmed
            }
        };
    }
    (status, last_error)
}

/// Whether Bitget has the stop: as an active `profit_loss` plan for the symbol, or on the waiting
/// limit order `order_id`.
pub(super) fn has_live_stop(
    plans: &Value,
    pending_orders: Option<&Value>,
    symbol: &str,
    order_id: &str,
    expected: f64,
) -> bool {
    let wanted = symbol.trim().to_uppercase();
    let same_symbol = |item: &Value| {
        let found = text(item, "symbol").to_uppercase();
        !found.is_empty() && found == wanted
    };
    let on_plan = order_list(plans).iter().any(|plan| {
        same_symbol(plan)
            && text(plan, "planType").to_lowercase().contains("loss")
            && is_expected_stop(parse_f64(plan.get("triggerPrice")), expected)
    });
    on_plan
        || pending_orders.map_or(&[][..], order_list).iter().any(|order| {
            let is_ours = if order_id.is_empty() {
                same_symbol(order)
            } else {
                text(order, "orderId") == order_id
            };
            is_ours && is_expected_stop(parse_f64(order.get("presetStopLossPrice")), expected)
        })
}

pub(super) async fn cancel_order(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    symbol: &str,
    order_id: &str,
) -> Result<(), String> {
    let body = json!({
        "symbol": validate_symbol(symbol)?,
        "productType": "USDT-FUTURES",
        "orderId": validate_order_id(order_id)?,
    });
    post(client, creds, "/api/v2/mix/order/cancel-order", body).await?;
    Ok(())
}
