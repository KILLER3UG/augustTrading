//! OKX v5, USDT perpetual swaps. OKX counts sizes in contracts and names a coin `BTC-USDT-SWAP`.

use std::collections::HashMap;
use std::time::Duration;

use serde_json::{json, Value};

use super::super::hmac::format_iso_utc_ms;
use super::super::vault::{now_ms, DecryptedCredentials};
use super::super::{
    ExchangeAccountSnapshot, ExchangeClosedFill, ExchangeOpenOrder, ExchangePosition,
    RealOrderDraft, RealOrderReceipt, RealOrderType, StopLossStatus,
};
use super::common::{
    fmt_num, has_stop, is_expected_stop, known_price, parse_f64, percent_encode_param, side_word,
    stop_warning, submitted_receipt, text, validate_order_id, validate_symbol,
};
use super::passphrase_api::PassphraseApi;

pub(super) const API: PassphraseApi = PassphraseApi {
    name: "OKX",
    ok_code: "0",
    key_header: "OK-ACCESS-KEY",
    sign_header: "OK-ACCESS-SIGN",
    timestamp_header: "OK-ACCESS-TIMESTAMP",
    passphrase_header: "OK-ACCESS-PASSPHRASE",
    demo_header: "x-simulated-trading",
    format_timestamp: format_iso_utc_ms,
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

/// `BTCUSDT` as `BTC-USDT-SWAP`.
pub(super) fn to_inst_id(symbol: &str) -> String {
    let clean = symbol.trim().to_uppercase();
    match clean.strip_suffix("USDT") {
        Some(base) if !base.is_empty() => format!("{base}-USDT-SWAP"),
        _ => clean,
    }
}

/// `BTC-USDT-SWAP` as `BTCUSDT`.
pub(super) fn from_inst_id(inst_id: &str) -> String {
    let clean = inst_id.trim().to_uppercase();
    clean.strip_suffix("-SWAP").unwrap_or(&clean).replace('-', "")
}

/// How OKX sizes one instrument.
#[derive(Clone, Copy)]
pub(super) struct ContractSize {
    /// Coins in one contract.
    pub coins: f64,
    /// Contracts are ordered in steps of this many.
    pub step: f64,
    /// The smallest order, in contracts.
    pub min: f64,
}

impl ContractSize {
    /// A coin amount in contracts. Always rounds down, so an order never exceeds what the trader
    /// approved.
    pub fn contracts(&self, coins: f64) -> Result<f64, String> {
        let is_size = |n: f64| n.is_finite() && n > 0.0;
        if !is_size(coins) || !is_size(self.coins) {
            return Err("invalid OKX contract sizing inputs".into());
        }
        let step = if is_size(self.step) { self.step } else { 1.0 };
        let min = if is_size(self.min) { self.min } else { step };
        // The small amount keeps 0.29 / 0.01 from losing a contract to rounding.
        let steps = (coins / self.coins / step + 1e-9).floor();
        let contracts = round8(steps * step);
        if contracts < min {
            return Err(format!(
                "order quantity {coins} is below OKX minimum contract size ({min} contracts = {} base units)",
                fmt_num(min * self.coins)
            ));
        }
        Ok(contracts)
    }

    fn coins_in(&self, contracts: f64) -> f64 {
        round8(contracts * self.coins)
    }
}

fn round8(n: f64) -> f64 {
    (n * 1e8).round() / 1e8
}

async fn contract_size(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    inst_id: &str,
) -> Result<ContractSize, String> {
    let path = format!(
        "/api/v5/public/instruments?instType=SWAP&instId={}",
        percent_encode_param(inst_id)
    );
    let data = get(client, creds, &path).await?;
    let item = data
        .get(0)
        .ok_or_else(|| format!("OKX instrument spec not found for {inst_id}"))?;
    let size = ContractSize {
        coins: parse_f64(item.get("ctVal")),
        step: parse_f64(item.get("lotSz")),
        min: parse_f64(item.get("minSz")),
    };
    if size.coins <= 0.0 {
        return Err(format!("OKX returned invalid ctVal for {inst_id}"));
    }
    Ok(size)
}

/// The account. Positions or orders that can't be read are left empty.
pub(super) async fn snapshot(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
) -> Result<ExchangeAccountSnapshot, String> {
    let balance = get(client, creds, "/api/v5/account/balance?ccy=USDT").await?;
    let total = balance.get(0).unwrap_or(&Value::Null);
    let usdt = total.pointer("/details/0").unwrap_or(&Value::Null);
    let equity = parse_f64(usdt.get("eq").or_else(|| total.get("totalEq")));
    let unrealized = parse_f64(usdt.get("upl"));
    let wallet = parse_f64(usdt.get("cashBal"));

    let rows = get(client, creds, "/api/v5/account/positions?instType=SWAP")
        .await
        .unwrap_or_default();
    let mut positions = Vec::new();
    for row in rows.as_array().into_iter().flatten() {
        if parse_f64(row.get("pos")) == 0.0 {
            continue;
        }
        // Without the contract size, one contract counts as one coin.
        let size = contract_size(client, creds, text(row, "instId"))
            .await
            .unwrap_or(ContractSize { coins: 1.0, step: 1.0, min: 1.0 });
        positions.push(read_position(row, size));
    }

    let orders = get(client, creds, "/api/v5/trade/orders-pending?instType=SWAP")
        .await
        .unwrap_or_default();

    Ok(ExchangeAccountSnapshot {
        connection_id: creds.id.clone(),
        venue: creds.venue,
        mode: creds.mode,
        label: creds.label.clone(),
        wallet_balance_usd: if wallet > 0.0 { wallet } else { equity - unrealized },
        available_balance_usd: parse_f64(usdt.get("availBal")),
        unrealized_pnl_usd: unrealized,
        equity_usd: equity,
        positions,
        open_orders: orders.as_array().into_iter().flatten().map(read_open_order).collect(),
        recent_closed_fills: Vec::new(),
        notes: Vec::new(),
        fetched_at: now_ms(),
    })
}

fn read_position(p: &Value, size: ContractSize) -> ExchangePosition {
    let contracts = parse_f64(p.get("pos"));
    let pos_side = p.get("posSide").and_then(Value::as_str).unwrap_or("net");
    // A `net` position shows its side in the sign of its size.
    let is_short =
        pos_side.eq_ignore_ascii_case("short") || (pos_side == "net" && contracts < 0.0);
    ExchangePosition {
        symbol: from_inst_id(text(p, "instId")),
        side: if is_short { "short".into() } else { "long".into() },
        quantity: size.coins_in(contracts.abs()),
        entry_price: parse_f64(p.get("avgPx")),
        mark_price: parse_f64(p.get("markPx")),
        unrealized_pnl_usd: parse_f64(p.get("upl")),
        leverage: parse_f64(p.get("lever")).max(1.0) as u32,
        liquidation_price: known_price(parse_f64(p.get("liqPx"))),
    }
}

/// The quantity stays in contracts.
fn read_open_order(o: &Value) -> ExchangeOpenOrder {
    ExchangeOpenOrder {
        order_id: text(o, "ordId").to_owned(),
        symbol: from_inst_id(text(o, "instId")),
        side: text(o, "side").to_lowercase(),
        order_type: text(o, "ordType").to_lowercase(),
        quantity: parse_f64(o.get("sz")),
        price: parse_f64(o.get("px")),
        status: o.get("state").and_then(Value::as_str).unwrap_or("live").to_owned(),
    }
}

/// The last 20 closed trades.
pub(super) async fn closed_trades(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
) -> Result<Vec<ExchangeClosedFill>, String> {
    let path = "/api/v5/account/positions-history?instType=SWAP&limit=20";
    let rows = get(client, creds, path).await?;
    let mut contract_coins = HashMap::new();
    for row in rows.as_array().into_iter().flatten() {
        let inst_id = text(row, "instId");
        if inst_id.is_empty() || contract_coins.contains_key(inst_id) {
            continue;
        }
        if let Ok(size) = contract_size(client, creds, inst_id).await {
            contract_coins.insert(inst_id.to_owned(), size.coins);
        }
    }
    Ok(parse_closed_fills(&rows, &contract_coins))
}

/// `contract_coins` holds the coins in one contract by `instId`. A missing one counts as 1.
pub(super) fn parse_closed_fills(
    rows: &Value,
    contract_coins: &HashMap<String, f64>,
) -> Vec<ExchangeClosedFill> {
    rows.as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let coins = contract_coins.get(text(row, "instId")).copied();
            read_closed_fill(row, coins.filter(|n| *n > 0.0).unwrap_or(1.0))
        })
        .collect()
}

fn read_closed_fill(item: &Value, contract_coins: f64) -> Option<ExchangeClosedFill> {
    let symbol = from_inst_id(text(item, "instId"));
    let closed_at = parse_f64(item.get("uTime").or_else(|| item.get("cTime"))) as u64;
    if symbol.is_empty() || closed_at == 0 {
        return None;
    }
    let opened_at = parse_f64(item.get("cTime")) as u64;
    let fill_id = match text(item, "posId") {
        "" => format!("{symbol}-{closed_at}"),
        // OKX uses a position id again for the next trade, so the id here includes the opening time.
        id => format!("{id}-{}", if opened_at > 0 { opened_at } else { closed_at }),
    };
    let is_short = text(item, "direction").eq_ignore_ascii_case("short");
    let leverage = parse_f64(item.get("lever"));
    // OKX writes a paid fee as a negative number and a rebate as a positive one. August does the
    // opposite.
    let fees = -parse_f64(item.get("fee"));
    Some(ExchangeClosedFill {
        fill_id,
        symbol,
        side: if is_short { "short".into() } else { "long".into() },
        quantity: round8(parse_f64(item.get("closeTotalPos")).abs() * contract_coins),
        entry_price: known_price(parse_f64(item.get("openAvgPx"))),
        exit_price: known_price(parse_f64(item.get("closeAvgPx"))),
        realized_pnl_usd: parse_f64(item.get("realizedPnl").or_else(|| item.get("pnl"))),
        // Turns -0 into 0.
        fees_usd: if fees == 0.0 { 0.0 } else { fees },
        funding_usd: parse_f64(item.get("fundingFee")),
        leverage: (leverage >= 1.0).then_some(leverage as u32),
        opened_at: (opened_at > 0).then_some(opened_at),
        closed_at,
        // How the last close went: 1 in part, 4 liquidated in part, 5 reduced by the exchange.
        still_open: matches!(text(item, "type"), "1" | "4" | "5"),
        entry_order_ids: Vec::new(),
    })
}

/// Places the order with its stop and target attached, then looks the stop up on OKX.
pub(super) async fn place_order(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    draft: &RealOrderDraft,
) -> Result<RealOrderReceipt, String> {
    let symbol = validate_symbol(&draft.symbol)?;
    if !draft.reduce_only && !has_stop(draft) {
        return Err("an OKX entry needs a stop-loss".into());
    }
    let inst_id = to_inst_id(&symbol);
    let size = contract_size(client, creds, &inst_id).await?;
    let contracts = size.contracts(draft.quantity)?;

    let mut warnings = Vec::new();
    if let (false, Some(leverage)) = (draft.reduce_only, draft.leverage) {
        let body = json!({
            "instId": inst_id,
            "lever": leverage.to_string(),
            "mgnMode": "isolated",
        });
        if let Err(err) = post(client, creds, "/api/v5/account/set-leverage", body).await {
            warnings.push(format!("Leverage update warning: {err}"));
        }
    }

    let body = order_body(draft, &inst_id, contracts);
    let data = post(client, creds, "/api/v5/trade/order", body).await?;
    refuse_failed_row(&data, "order")?;
    let order_id = data.get(0).map_or("", |row| text(row, "ordId")).to_owned();

    let stop_loss_status = if draft.reduce_only {
        None
    } else {
        let (status, last_error) = find_stop(client, creds, draft, &inst_id, &order_id).await;
        warnings.extend(stop_warning(API.name, status, last_error));
        Some(status)
    };
    let quantity = size.coins_in(contracts);
    Ok(submitted_receipt(creds, draft, order_id, quantity, stop_loss_status, warnings))
}

fn order_body(draft: &RealOrderDraft, inst_id: &str, contracts: f64) -> Value {
    let mut body = json!({
        "instId": inst_id,
        "tdMode": "isolated",
        "side": side_word(draft.side),
        "ordType": match draft.order_type {
            RealOrderType::Market => "market",
            RealOrderType::Limit => "limit",
        },
        "sz": fmt_num(contracts),
        "reduceOnly": draft.reduce_only,
    });
    if let (RealOrderType::Limit, Some(price)) = (draft.order_type, draft.price) {
        body["px"] = json!(fmt_num(price));
    }
    if !draft.reduce_only && (draft.stop_loss.is_some() || draft.take_profit.is_some()) {
        // An order price of -1 closes at market.
        let mut exits = json!({});
        if let Some(stop) = draft.stop_loss {
            exits["slTriggerPx"] = json!(fmt_num(stop));
            exits["slOrdPx"] = json!("-1");
        }
        if let Some(target) = draft.take_profit {
            exits["tpTriggerPx"] = json!(fmt_num(target));
            exits["tpOrdPx"] = json!("-1");
        }
        body["attachAlgoOrds"] = json!([exits]);
    }
    body
}

/// OKX can accept a request and still refuse the order in it, which shows in the row's `sCode`.
fn refuse_failed_row(data: &Value, what: &str) -> Result<(), String> {
    let row = data.get(0).unwrap_or(&Value::Null);
    let code = row.get("sCode").and_then(Value::as_str).unwrap_or("0");
    if code == "0" {
        return Ok(());
    }
    let reason = row
        .get("sMsg")
        .and_then(Value::as_str)
        .map_or_else(|| format!("{what} rejected"), ToOwned::to_owned);
    Err(format!("OKX {what} rejected ({code}): {reason}"))
}

/// Looks for the stop twice, 250 ms apart, because OKX creates it a moment after the order. Also
/// returns the last error.
async fn find_stop(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    draft: &RealOrderDraft,
    inst_id: &str,
    order_id: &str,
) -> (StopLossStatus, Option<String>) {
    let expected = draft.stop_loss.unwrap_or(0.0);
    let coin = percent_encode_param(inst_id);
    let algo_path = |kind: &str| {
        format!("/api/v5/trade/orders-algo-pending?ordType={kind}&instType=SWAP&instId={coin}")
    };
    // OKX accepts one kind per request. A stop with a target is an `oco` order, so that kind goes
    // first when there is a target.
    let mut paths = vec![algo_path("conditional"), algo_path("oco")];
    if draft.take_profit.is_some() {
        paths.reverse();
    }
    // A limit order that still waits keeps its stop on the order itself.
    let orders_path = format!("/api/v5/trade/orders-pending?instType=SWAP&instId={coin}");
    if matches!(draft.order_type, RealOrderType::Limit) {
        paths.push(orders_path.clone());
    }

    let mut status = StopLossStatus::Missing;
    let mut last_error = None;
    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let mut any_answer = false;
        for path in &paths {
            match get(client, creds, path).await {
                Ok(rows) => {
                    any_answer = true;
                    let found = if *path == orders_path {
                        has_live_stop(&Value::Null, Some(&rows), inst_id, order_id, expected)
                    } else {
                        has_live_stop(&rows, None, inst_id, order_id, expected)
                    };
                    if found {
                        return (StopLossStatus::Confirmed, last_error);
                    }
                }
                Err(e) => last_error = Some(e),
            }
        }
        status = if any_answer { StopLossStatus::Missing } else { StopLossStatus::Unconfirmed };
    }
    (status, last_error)
}

/// Whether OKX has the stop: as a live conditional or OCO order for the coin, or on the waiting
/// limit order `order_id`.
pub(super) fn has_live_stop(
    algo_orders: &Value,
    pending_orders: Option<&Value>,
    inst_id: &str,
    order_id: &str,
    expected: f64,
) -> bool {
    let wanted = inst_id.trim().to_uppercase();
    let same_coin = |item: &Value| {
        let found = text(item, "instId").to_uppercase();
        !found.is_empty() && found == wanted
    };
    let stop_fits = |item: &Value| is_expected_stop(parse_f64(item.get("slTriggerPx")), expected);
    let mut algo_rows = algo_orders.as_array().into_iter().flatten();
    let mut pending_rows = pending_orders.and_then(Value::as_array).into_iter().flatten();
    algo_rows.any(|algo| same_coin(algo) && stop_fits(algo))
        || pending_rows.any(|order| {
            let is_ours = if order_id.is_empty() {
                same_coin(order)
            } else {
                text(order, "ordId") == order_id
            };
            let mut attached =
                order.get("attachAlgoOrds").and_then(Value::as_array).into_iter().flatten();
            is_ours && (stop_fits(order) || attached.any(stop_fits))
        })
}

pub(super) async fn cancel_order(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    symbol: &str,
    order_id: &str,
) -> Result<(), String> {
    let body = json!({
        "instId": to_inst_id(&validate_symbol(symbol)?),
        "ordId": validate_order_id(order_id)?,
    });
    let data = post(client, creds, "/api/v5/trade/cancel-order", body).await?;
    refuse_failed_row(&data, "cancel")
}
