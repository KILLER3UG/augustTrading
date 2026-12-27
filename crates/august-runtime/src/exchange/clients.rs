//! Official REST adapters for Bitget v2 (USDT-M Futures), Binance USDT-M
//! Futures, and OKX v5 (USDT Perpetual Swaps), supporting both Demo/Testnet
//! and Live modes behind a strict host allowlist.

use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE};
use serde_json::{json, Value};

use super::{binance_history, binance_leftovers};
use super::binance_orders::{self, BinanceApi, BinanceFailure};
use super::hmac::{format_iso_utc_ms, sign_base64, sign_hex};
use super::vault::{now_ms, DecryptedCredentials};
use super::{
    ExchangeAccountSnapshot, ExchangeClosedFill, ExchangeMode, ExchangeOpenOrder, ExchangePosition,
    ExchangeVenue, RealOrderDraft, RealOrderReceipt, RealOrderSide, RealOrderType, StopLossStatus,
};

const ALLOWED_HOSTS: &[&str] = &[
    "api.bitget.com",
    "fapi.binance.com",
    "demo-fapi.binance.com",
    "www.okx.com",
];

pub fn base_url_for(venue: ExchangeVenue, mode: ExchangeMode) -> &'static str {
    match (venue, mode) {
        (ExchangeVenue::Bitget, _) => "https://api.bitget.com",
        (ExchangeVenue::Binance, ExchangeMode::Demo) => "https://demo-fapi.binance.com",
        (ExchangeVenue::Binance, ExchangeMode::Live) => "https://fapi.binance.com",
        (ExchangeVenue::Okx, _) => "https://www.okx.com",
    }
}

/// Convert `BTCUSDT` → `BTC-USDT-SWAP` for OKX v5 perpetual swaps.
pub fn to_okx_inst_id(symbol: &str) -> String {
    let clean = symbol.trim().to_uppercase();
    if clean.ends_with("-SWAP") {
        return clean;
    }
    if let Some(base) = clean.strip_suffix("USDT") {
        if !base.is_empty() {
            return format!("{base}-USDT-SWAP");
        }
    }
    clean
}

/// Convert `BTC-USDT-SWAP` → `BTCUSDT`.
pub fn from_okx_inst_id(inst_id: &str) -> String {
    let clean = inst_id.trim().to_uppercase();
    if let Some(stripped) = clean.strip_suffix("-SWAP") {
        return stripped.replace('-', "");
    }
    clean.replace('-', "")
}

pub fn verify_allowed_url(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("invalid exchange URL: {e}"))?;
    if parsed.scheme() != "https" {
        return Err("exchange API calls require HTTPS".into());
    }
    let host = parsed.host_str().unwrap_or("");
    if !ALLOWED_HOSTS.contains(&host) {
        return Err(format!("refusing exchange call to unapproved host '{host}'"));
    }
    Ok(())
}

pub fn validate_symbol(symbol: &str) -> Result<String, String> {
    let clean = symbol.trim().to_uppercase();
    if clean.len() < 4 || clean.len() > 24 || !clean.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("symbol must be a 4-24 character alphanumeric futures pair like BTCUSDT".into());
    }
    Ok(clean)
}

pub fn validate_order_id(order_id: &str) -> Result<String, String> {
    let clean = order_id.trim();
    if clean.is_empty()
        || clean.len() > 64
        || !clean
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("order_id contains invalid characters".into());
    }
    Ok(clean.to_owned())
}

fn percent_encode_param(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Convert a base-coin quantity into OKX v5 contract count (`sz`) using
/// instrument `ctVal`, `lotSz`, and `minSz`. Always floors to `lotSz` so we
/// NEVER round UP past the trader-approved risk/notional cap.
pub fn base_qty_to_okx_contracts(
    base_qty: f64,
    ct_val: f64,
    lot_sz: f64,
    min_sz: f64,
) -> Result<f64, String> {
    if !base_qty.is_finite() || base_qty <= 0.0 || !ct_val.is_finite() || ct_val <= 0.0 {
        return Err("invalid OKX contract sizing inputs".into());
    }
    let raw_contracts = base_qty / ct_val;
    let step = if lot_sz.is_finite() && lot_sz > 0.0 {
        lot_sz
    } else {
        1.0
    };
    let snapped = (((raw_contracts / step) + 1e-9).floor() * step * 1e8).round() / 1e8;
    let floor_min = if min_sz.is_finite() && min_sz > 0.0 {
        min_sz
    } else {
        step
    };
    if snapped < floor_min {
        return Err(format!(
            "order quantity {base_qty} is below OKX minimum contract size ({floor_min} contracts = {} base units)",
            fmt_num(floor_min * ct_val)
        ));
    }
    Ok(snapped)
}

fn http_client() -> Result<reqwest::Client, String> {
    // Redirects MUST be disabled so custom auth headers (API keys, secrets,
    // passphrases) can never be forwarded to an unapproved redirect target.
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("AugustTrading/1.12")
        .build()
        .map_err(|e| format!("failed creating HTTP client: {e}"))
}

pub(super) fn parse_f64(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    }
}

pub(super) fn fmt_num(n: f64) -> String {
    let s = format!("{n:.8}");
    let trimmed = s.trim_end_matches('0').trim_end_matches('.');
    if trimmed.is_empty() || trimmed == "-0" {
        "0".to_owned()
    } else {
        trimmed.to_owned()
    }
}

// ── Bitget v2 ────────────────────────────────────────────────────────────────

fn bitget_headers(
    creds: &DecryptedCredentials,
    method: &str,
    path_and_query: &str,
    body: &str,
    ts_ms: u64,
) -> Result<HeaderMap, String> {
    let ts = ts_ms.to_string();
    let payload = format!("{ts}{method}{path_and_query}{body}");
    let sig = sign_base64(&creds.api_secret, &payload);
    let pass = creds
        .passphrase
        .as_deref()
        .ok_or_else(|| "Bitget requires an API passphrase".to_owned())?;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        "ACCESS-KEY",
        HeaderValue::from_str(&creds.api_key).map_err(|_| "invalid API key characters")?,
    );
    headers.insert(
        "ACCESS-SIGN",
        HeaderValue::from_str(&sig).map_err(|_| "invalid signature header")?,
    );
    headers.insert(
        "ACCESS-TIMESTAMP",
        HeaderValue::from_str(&ts).map_err(|_| "invalid timestamp header")?,
    );
    headers.insert(
        "ACCESS-PASSPHRASE",
        HeaderValue::from_str(pass).map_err(|_| "invalid passphrase characters")?,
    );
    if matches!(creds.mode, ExchangeMode::Demo) {
        headers.insert("paptrading", HeaderValue::from_static("1"));
    }
    Ok(headers)
}

async fn bitget_request(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    method: &str,
    path_and_query: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let url = format!("{}{}", base_url_for(creds.venue, creds.mode), path_and_query);
    verify_allowed_url(&url)?;
    let body_str = body
        .as_ref()
        .map(|b| serde_json::to_string(b).unwrap_or_default())
        .unwrap_or_default();
    let headers = bitget_headers(creds, method, path_and_query, &body_str, now_ms())?;
    let req = match method {
        "GET" => client.get(&url).headers(headers),
        "POST" => client.post(&url).headers(headers).body(body_str),
        _ => return Err(format!("unsupported Bitget method {method}")),
    };
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Bitget network error: {}", e.without_url()))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Bitget response read failed: {}", e.without_url()))?;
    let json: Value = serde_json::from_str(&text)
        .map_err(|_| format!("Bitget returned non-JSON (HTTP {status})"))?;
    let code = json.get("code").and_then(Value::as_str).unwrap_or("");
    if !status.is_success() || code != "00000" {
        let msg = json
            .get("msg")
            .and_then(Value::as_str)
            .unwrap_or("request rejected");
        return Err(format!("Bitget error ({code}): {msg}"));
    }
    Ok(json.get("data").cloned().unwrap_or(Value::Null))
}

async fn bitget_snapshot(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
) -> Result<ExchangeAccountSnapshot, String> {
    let accts = bitget_request(
        client,
        creds,
        "GET",
        "/api/v2/mix/account/accounts?productType=USDT-FUTURES",
        None,
    )
    .await?;
    let usdt = accts
        .as_array()
        .and_then(|arr| {
            arr.iter().find(|a| {
                a.get("marginCoin")
                    .and_then(Value::as_str)
                    .is_some_and(|c| c.eq_ignore_ascii_case("USDT"))
            })
        })
        .cloned()
        .unwrap_or(Value::Null);
    let available = parse_f64(usdt.get("available"));
    let equity = parse_f64(usdt.get("accountEquity"));
    let unrealized = parse_f64(usdt.get("unrealizedPL"));
    let wallet = if equity > 0.0 {
        equity - unrealized
    } else {
        available
    };

    let pos_data = bitget_request(
        client,
        creds,
        "GET",
        "/api/v2/mix/position/all-position?productType=USDT-FUTURES&marginCoin=USDT",
        None,
    )
    .await
    .unwrap_or(Value::Array(vec![]));
    let positions = pos_data
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| {
            let qty = parse_f64(p.get("total"));
            if qty <= 0.0 {
                return None;
            }
            let hold_side = p.get("holdSide").and_then(Value::as_str).unwrap_or("long");
            Some(ExchangePosition {
                symbol: p
                    .get("symbol")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                side: if hold_side.eq_ignore_ascii_case("short") {
                    "short".into()
                } else {
                    "long".into()
                },
                quantity: qty,
                entry_price: parse_f64(p.get("openPriceAvg")),
                mark_price: parse_f64(p.get("markPrice")),
                unrealized_pnl_usd: parse_f64(p.get("unrealizedPL")),
                leverage: parse_f64(p.get("leverage")).max(1.0) as u32,
                liquidation_price: {
                    let liq = parse_f64(p.get("liquidationPrice"));
                    if liq > 0.0 { Some(liq) } else { None }
                },
            })
        })
        .collect();

    let ord_data = bitget_request(
        client,
        creds,
        "GET",
        "/api/v2/mix/order/orders-pending?productType=USDT-FUTURES",
        None,
    )
    .await
    .unwrap_or(Value::Null);
    let open_orders = ord_data
        .get("entrustedList")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|o| ExchangeOpenOrder {
            order_id: o
                .get("orderId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            symbol: o
                .get("symbol")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            side: o
                .get("side")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase(),
            order_type: o
                .get("orderType")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase(),
            quantity: parse_f64(o.get("size")),
            price: parse_f64(o.get("price")),
            status: o
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("live")
                .to_owned(),
        })
        .collect();

    Ok(ExchangeAccountSnapshot {
        connection_id: creds.id.clone(),
        venue: creds.venue,
        mode: creds.mode,
        label: creds.label.clone(),
        wallet_balance_usd: wallet,
        available_balance_usd: available,
        unrealized_pnl_usd: unrealized,
        equity_usd: if equity > 0.0 { equity } else { wallet + unrealized },
        positions,
        open_orders,
        recent_closed_fills: Vec::new(),
        notes: Vec::new(),
        fetched_at: now_ms(),
    })
}

/// Pure Bitget v2 post-entry stop verification parser. Checks either active
/// `profit_loss` plan orders matching `symbol` and `expected_sl` (within 0.5%)
/// or a resting limit order matching `order_id` with `presetStopLossPrice`.
pub fn bitget_has_live_stop(
    plan_data: &Value,
    pending_orders: Option<&Value>,
    symbol: &str,
    order_id: &str,
    expected_sl: f64,
) -> bool {
    let target_sym = symbol.trim().to_uppercase();
    let price_matches = |px: f64| -> bool {
        px > 0.0 && expected_sl > 0.0 && ((px - expected_sl).abs() / expected_sl) <= 0.005
    };
    let list = plan_data
        .get("entrustedList")
        .and_then(Value::as_array)
        .or_else(|| plan_data.as_array());
    if let Some(items) = list {
        for item in items {
            let sym = item.get("symbol").and_then(Value::as_str).unwrap_or("").to_uppercase();
            if sym.is_empty() || sym != target_sym {
                continue;
            }
            let plan_type = item.get("planType").and_then(Value::as_str).unwrap_or("").to_lowercase();
            let trigger_px = parse_f64(item.get("triggerPrice"));
            if plan_type.contains("loss") && price_matches(trigger_px) {
                return true;
            }
        }
    }
    if let Some(ord_val) = pending_orders {
        let ords = ord_val
            .get("entrustedList")
            .and_then(Value::as_array)
            .or_else(|| ord_val.as_array());
        if let Some(items) = ords {
            for item in items {
                let id = item.get("orderId").and_then(Value::as_str).unwrap_or("");
                let sym = item.get("symbol").and_then(Value::as_str).unwrap_or("").to_uppercase();
                let id_match = if !order_id.is_empty() {
                    id == order_id
                } else {
                    !sym.is_empty() && sym == target_sym
                };
                if id_match && price_matches(parse_f64(item.get("presetStopLossPrice"))) {
                    return true;
                }
            }
        }
    }
    false
}

/// Pure parser for Bitget v2 `/api/v2/mix/position/history-position`.
pub fn parse_bitget_closed_fills(data: &Value) -> Vec<ExchangeClosedFill> {
    let list = data
        .get("list")
        .and_then(Value::as_array)
        .or_else(|| data.as_array())
        .cloned()
        .unwrap_or_default();
    list.into_iter()
        .filter_map(|item| {
            let symbol = item.get("symbol").and_then(Value::as_str).unwrap_or("").to_uppercase();
            let closed_at = parse_f64(item.get("uTime").or_else(|| item.get("cTime"))) as u64;
            if symbol.is_empty() || closed_at == 0 {
                return None;
            }
            let pos_id = item
                .get("positionId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("{symbol}-{closed_at}"));
            let hold_side = item.get("holdSide").and_then(Value::as_str).unwrap_or("long");
            let entry_px = parse_f64(item.get("openAvgPrice"));
            let exit_px = parse_f64(item.get("closeAvgPrice"));
            let opened_at = parse_f64(item.get("cTime")) as u64;
            let open_fee = parse_f64(item.get("openFee"));
            let close_fee = parse_f64(item.get("closeFee"));
            // Bitget reports paid fees as negative and maker rebates as positive; negate so fees paid > 0 and rebates < 0.
            let net_fees = -(open_fee + close_fee);
            Some(ExchangeClosedFill {
                fill_id: pos_id,
                symbol,
                side: if hold_side.eq_ignore_ascii_case("short") { "short".into() } else { "long".into() },
                quantity: parse_f64(item.get("closeTotalPos")).abs(),
                entry_price: if entry_px > 0.0 { Some(entry_px) } else { None },
                exit_price: if exit_px > 0.0 { Some(exit_px) } else { None },
                realized_pnl_usd: parse_f64(item.get("netProfit").or_else(|| item.get("pnl"))),
                fees_usd: if net_fees == 0.0 { 0.0 } else { net_fees },
                funding_usd: parse_f64(item.get("totalFunding")),
                leverage: None,
                opened_at: if opened_at > 0 { Some(opened_at) } else { None },
                closed_at,
                still_open: false,
                entry_order_ids: Vec::new(),
            })
        })
        .collect()
}

async fn bitget_place_order(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    draft: &RealOrderDraft,
) -> Result<RealOrderReceipt, String> {
    let symbol = validate_symbol(&draft.symbol)?;
    if !draft.reduce_only && !draft.stop_loss.is_some_and(|s| s.is_finite() && s > 0.0) {
        return Err("a Bitget entry needs a stop-loss".into());
    }
    let mut warnings = Vec::new();
    if !draft.reduce_only {
        if let Some(lev) = draft.leverage {
            let lev_res = bitget_request(
                client,
                creds,
                "POST",
                "/api/v2/mix/account/set-leverage",
                Some(json!({
                    "symbol": symbol,
                    "productType": "USDT-FUTURES",
                    "marginCoin": "USDT",
                    "leverage": lev.to_string(),
                })),
            )
            .await;
            if let Err(err) = lev_res {
                warnings.push(format!("Leverage update warning: {err}"));
            }
        }
    }

    let side = match draft.side {
        RealOrderSide::Buy => "buy",
        RealOrderSide::Sell => "sell",
    };
    let mut body = json!({
        "symbol": symbol,
        "productType": "USDT-FUTURES",
        "marginMode": "isolated",
        "marginCoin": "USDT",
        "size": fmt_num(draft.quantity),
        "side": side,
        "orderType": match draft.order_type {
            RealOrderType::Market => "market",
            RealOrderType::Limit => "limit",
        },
        "reduceOnly": if draft.reduce_only { "yes" } else { "no" },
    });
    if matches!(draft.order_type, RealOrderType::Limit) {
        if let Some(px) = draft.price {
            body["price"] = json!(fmt_num(px));
            body["force"] = json!("gtc");
        }
    }
    if !draft.reduce_only {
        if let Some(tp) = draft.take_profit {
            body["presetStopSurplusPrice"] = json!(fmt_num(tp));
        }
        if let Some(sl) = draft.stop_loss {
            body["presetStopLossPrice"] = json!(fmt_num(sl));
        }
    }

    let data = bitget_request(client, creds, "POST", "/api/v2/mix/order/place-order", Some(body))
        .await?;
    let order_id = data
        .get("orderId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();

    // Post-entry live stop-loss verification (2 attempts with 250ms settle for async plan creation)
    let stop_loss_status = if draft.reduce_only {
        None
    } else {
        let expected_sl = draft.stop_loss.unwrap_or(0.0);
        let plan_path = format!(
            "/api/v2/mix/order/orders-plan-pending?productType=USDT-FUTURES&planType=profit_loss&symbol={}",
            percent_encode_param(&symbol)
        );
        let ord_path = format!(
            "/api/v2/mix/order/orders-pending?productType=USDT-FUTURES&symbol={}",
            percent_encode_param(&symbol)
        );
        let mut status = StopLossStatus::Missing;
        let mut last_err: Option<String> = None;
        for attempt in 0..2 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            match bitget_request(client, creds, "GET", &plan_path, None).await {
                Ok(plan_data) => {
                    if bitget_has_live_stop(&plan_data, None, &symbol, &order_id, expected_sl) {
                        status = StopLossStatus::Confirmed;
                        break;
                    }
                    if matches!(draft.order_type, RealOrderType::Limit) {
                        match bitget_request(client, creds, "GET", &ord_path, None).await {
                            Ok(pending) if bitget_has_live_stop(&plan_data, Some(&pending), &symbol, &order_id, expected_sl) => {
                                status = StopLossStatus::Confirmed;
                                break;
                            }
                            Ok(_) => { status = StopLossStatus::Missing; }
                            Err(e) => { last_err = Some(e); status = StopLossStatus::Unconfirmed; }
                        }
                    } else {
                        status = StopLossStatus::Missing;
                    }
                }
                Err(e) => {
                    last_err = Some(e);
                    status = StopLossStatus::Unconfirmed;
                }
            }
        }
        if status == StopLossStatus::Missing {
            warnings.push("Stop-loss could not be found on Bitget after order submission — check your position immediately.".into());
        } else if status == StopLossStatus::Unconfirmed {
            warnings.push(format!("Could not verify Bitget stop-loss status: {}", last_err.unwrap_or_else(|| "request failed".into())));
        }
        Some(status)
    };

    Ok(RealOrderReceipt {
        ok: true,
        connection_id: creds.id.clone(),
        venue: creds.venue,
        mode: creds.mode,
        symbol: draft.symbol.clone(),
        side: draft.side,
        order_type: draft.order_type,
        order_id,
        status: "submitted".into(),
        quantity: draft.quantity,
        price: draft.price.or(draft.reference_price),
        stop_loss_status,
        warnings,
        executed_at: now_ms(),
        error: None,
    })
}

async fn bitget_cancel_order(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    symbol: &str,
    order_id: &str,
) -> Result<(), String> {
    let clean_sym = validate_symbol(symbol)?;
    let clean_id = validate_order_id(order_id)?;
    bitget_request(
        client,
        creds,
        "POST",
        "/api/v2/mix/order/cancel-order",
        Some(json!({
            "symbol": clean_sym,
            "productType": "USDT-FUTURES",
            "orderId": clean_id,
        })),
    )
    .await?;
    Ok(())
}

// ── Binance USDT-M Futures ───────────────────────────────────────────────────

/// The signed Binance transport behind `binance_orders`.
struct BinanceHttp<'a> {
    client: &'a reqwest::Client,
    creds: &'a DecryptedCredentials,
}

impl BinanceApi for BinanceHttp<'_> {
    async fn call(
        &self,
        method: &str,
        path: &str,
        params: &[(&str, String)],
    ) -> Result<Value, BinanceFailure> {
        binance_call(self.client, self.creds, method, path, params).await
    }

    fn entry_lock(&self) -> &tokio::sync::Mutex<()> {
        static PLACING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        &PLACING
    }
}

async fn binance_request(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    method: &str,
    path: &str,
    params: &[(&str, String)],
) -> Result<Value, String> {
    binance_call(client, creds, method, path, params)
        .await
        .map_err(|e| e.to_string())
}

async fn binance_call(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    method: &str,
    path: &str,
    params: &[(&str, String)],
) -> Result<Value, BinanceFailure> {
    let mut parts: Vec<String> = params
        .iter()
        .map(|(k, v)| format!("{}={}", percent_encode_param(k), percent_encode_param(v)))
        .collect();
    parts.push("recvWindow=5000".to_owned());
    parts.push(format!("timestamp={}", now_ms()));
    let query = parts.join("&");
    let sig = sign_hex(&creds.api_secret, &query);
    let url = format!(
        "{}{}?{}&signature={}",
        base_url_for(creds.venue, creds.mode),
        path,
        query,
        sig
    );
    verify_allowed_url(&url).map_err(BinanceFailure::NotSent)?;
    let mut headers = HeaderMap::new();
    headers.insert(
        "X-MBX-APIKEY",
        HeaderValue::from_str(&creds.api_key)
            .map_err(|_| BinanceFailure::NotSent("invalid API key characters".into()))?,
    );
    let req = match method {
        "GET" => client.get(&url).headers(headers),
        "POST" => client.post(&url).headers(headers),
        "DELETE" => client.delete(&url).headers(headers),
        _ => return Err(BinanceFailure::NotSent(format!("unsupported Binance method {method}"))),
    };
    let resp = req
        .send()
        .await
        .map_err(|e| {
            // A connection that never opened cannot have carried the request;
            // anything later (timeout, reset) may have reached Binance.
            let never_sent = e.is_connect();
            let text = format!("Binance network error: {}", e.without_url());
            if never_sent {
                BinanceFailure::NotSent(text)
            } else {
                BinanceFailure::Unknown(text)
            }
        })?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| {
            BinanceFailure::Unknown(format!("Binance response read failed: {}", e.without_url()))
        })?;
    let json: Value = serde_json::from_str(&text)
        .map_err(|_| BinanceFailure::Unknown(format!("Binance returned non-JSON (HTTP {status})")))?;
    if !status.is_success() || json.get("code").and_then(Value::as_i64).is_some_and(|c| c < 0) {
        let code = json.get("code").and_then(Value::as_i64).unwrap_or(status.as_u16() as i64);
        let msg = json
            .get("msg")
            .and_then(Value::as_str)
            .unwrap_or("request rejected");
        return Err(BinanceFailure::from_reply(status.as_u16(), code, msg));
    }
    Ok(json)
}

async fn binance_snapshot(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
) -> Result<ExchangeAccountSnapshot, String> {
    let acct = binance_request(client, creds, "GET", "/fapi/v2/account", &[]).await?;
    let wallet = parse_f64(acct.get("totalWalletBalance"));
    let available = parse_f64(acct.get("availableBalance"));
    let unrealized = parse_f64(acct.get("totalUnrealizedProfit"));
    let equity = parse_f64(acct.get("totalMarginBalance"));

    let positions = acct
        .get("positions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| {
            let amt = parse_f64(p.get("positionAmt"));
            if amt.abs() <= 0.0 {
                return None;
            }
            Some(ExchangePosition {
                symbol: p
                    .get("symbol")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                side: if amt > 0.0 { "long".into() } else { "short".into() },
                quantity: amt.abs(),
                entry_price: parse_f64(p.get("entryPrice")),
                mark_price: parse_f64(p.get("markPrice")),
                unrealized_pnl_usd: parse_f64(p.get("unrealizedProfit")),
                leverage: parse_f64(p.get("leverage")).max(1.0) as u32,
                liquidation_price: None,
            })
        })
        .collect();

    let ord_data = binance_request(client, creds, "GET", "/fapi/v1/openOrders", &[])
        .await
        .unwrap_or(Value::Array(vec![]));
    let open_orders = ord_data
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|o| ExchangeOpenOrder {
            order_id: o
                .get("orderId")
                .map(|v| v.to_string().trim_matches('"').to_owned())
                .unwrap_or_default(),
            symbol: o
                .get("symbol")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            side: o
                .get("side")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase(),
            order_type: o
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase(),
            quantity: parse_f64(o.get("origQty")),
            price: parse_f64(o.get("price")),
            status: o
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("NEW")
                .to_owned(),
        })
        .collect();

    Ok(ExchangeAccountSnapshot {
        connection_id: creds.id.clone(),
        venue: creds.venue,
        mode: creds.mode,
        label: creds.label.clone(),
        wallet_balance_usd: wallet,
        available_balance_usd: available,
        unrealized_pnl_usd: unrealized,
        equity_usd: if equity > 0.0 { equity } else { wallet + unrealized },
        positions,
        open_orders,
        recent_closed_fills: Vec::new(),
        notes: Vec::new(),
        fetched_at: now_ms(),
    })
}

/// What one BNB costs now, for fees paid in BNB. The endpoint is public and refuses signed parameters.
async fn binance_bnb_usd(client: &reqwest::Client, mode: ExchangeMode) -> Option<f64> {
    let url = format!("{}/fapi/v1/ticker/price?symbol=BNBUSDT", base_url_for(ExchangeVenue::Binance, mode));
    verify_allowed_url(&url).ok()?;
    let json: Value = client.get(&url).send().await.ok()?.json().await.ok()?;
    Some(parse_f64(json.get("price"))).filter(|p| *p > 0.0)
}

// ── OKX v5 ───────────────────────────────────────────────────────────────────

fn okx_headers(
    creds: &DecryptedCredentials,
    method: &str,
    path_and_query: &str,
    body: &str,
    ts_ms: u64,
) -> Result<HeaderMap, String> {
    let ts = format_iso_utc_ms(ts_ms);
    let payload = format!("{ts}{method}{path_and_query}{body}");
    let sig = sign_base64(&creds.api_secret, &payload);
    let pass = creds
        .passphrase
        .as_deref()
        .ok_or_else(|| "OKX requires an API passphrase".to_owned())?;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        "OK-ACCESS-KEY",
        HeaderValue::from_str(&creds.api_key).map_err(|_| "invalid API key characters")?,
    );
    headers.insert(
        "OK-ACCESS-SIGN",
        HeaderValue::from_str(&sig).map_err(|_| "invalid signature header")?,
    );
    headers.insert(
        "OK-ACCESS-TIMESTAMP",
        HeaderValue::from_str(&ts).map_err(|_| "invalid timestamp header")?,
    );
    headers.insert(
        "OK-ACCESS-PASSPHRASE",
        HeaderValue::from_str(pass).map_err(|_| "invalid passphrase characters")?,
    );
    if matches!(creds.mode, ExchangeMode::Demo) {
        headers.insert("x-simulated-trading", HeaderValue::from_static("1"));
    }
    Ok(headers)
}

async fn okx_request(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    method: &str,
    path_and_query: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let url = format!("{}{}", base_url_for(creds.venue, creds.mode), path_and_query);
    verify_allowed_url(&url)?;
    let body_str = body
        .as_ref()
        .map(|b| serde_json::to_string(b).unwrap_or_default())
        .unwrap_or_default();
    let headers = okx_headers(creds, method, path_and_query, &body_str, now_ms())?;
    let req = match method {
        "GET" => client.get(&url).headers(headers),
        "POST" => client.post(&url).headers(headers).body(body_str),
        _ => return Err(format!("unsupported OKX method {method}")),
    };
    let resp = req
        .send()
        .await
        .map_err(|e| format!("OKX network error: {}", e.without_url()))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("OKX response read failed: {}", e.without_url()))?;
    let json: Value = serde_json::from_str(&text)
        .map_err(|_| format!("OKX returned non-JSON (HTTP {status})"))?;
    let code = json.get("code").and_then(Value::as_str).unwrap_or("");
    if !status.is_success() || code != "0" {
        let msg = json
            .get("msg")
            .and_then(Value::as_str)
            .unwrap_or("request rejected");
        return Err(format!("OKX error ({code}): {msg}"));
    }
    Ok(json.get("data").cloned().unwrap_or(Value::Null))
}

async fn okx_fetch_instrument_spec(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    inst_id: &str,
) -> Result<(f64, f64, f64), String> {
    let path = format!(
        "/api/v5/public/instruments?instType=SWAP&instId={}",
        percent_encode_param(inst_id)
    );
    let data = okx_request(client, creds, "GET", &path, None).await?;
    let item = data
        .as_array()
        .and_then(|arr| arr.first())
        .ok_or_else(|| format!("OKX instrument spec not found for {inst_id}"))?;
    let ct_val = parse_f64(item.get("ctVal"));
    let lot_sz = parse_f64(item.get("lotSz"));
    let min_sz = parse_f64(item.get("minSz"));
    if ct_val <= 0.0 {
        return Err(format!("OKX returned invalid ctVal for {inst_id}"));
    }
    Ok((ct_val, lot_sz, min_sz))
}

async fn okx_snapshot(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
) -> Result<ExchangeAccountSnapshot, String> {
    let bal_data = okx_request(client, creds, "GET", "/api/v5/account/balance?ccy=USDT", None).await?;
    let first = bal_data
        .as_array()
        .and_then(|arr| arr.first())
        .cloned()
        .unwrap_or(Value::Null);
    let usdt = first
        .get("details")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .cloned()
        .unwrap_or(Value::Null);
    let equity = parse_f64(usdt.get("eq").or_else(|| first.get("totalEq")));
    let available = parse_f64(usdt.get("availBal"));
    let unrealized = parse_f64(usdt.get("upl"));
    let wallet = parse_f64(usdt.get("cashBal"));

    let pos_data = okx_request(client, creds, "GET", "/api/v5/account/positions?instType=SWAP", None)
        .await
        .unwrap_or(Value::Array(vec![]));
    let mut positions = Vec::new();
    for p in pos_data.as_array().cloned().unwrap_or_default() {
        let pos = parse_f64(p.get("pos"));
        if pos.abs() <= 0.0 {
            continue;
        }
        let inst_id = p.get("instId").and_then(Value::as_str).unwrap_or("");
        let ct_val = okx_fetch_instrument_spec(client, creds, inst_id)
            .await
            .map(|(ct, _, _)| ct)
            .unwrap_or(1.0);
        let pos_side = p.get("posSide").and_then(Value::as_str).unwrap_or("net");
        let side = if pos_side.eq_ignore_ascii_case("short") || (pos_side == "net" && pos < 0.0) {
            "short".to_owned()
        } else {
            "long".to_owned()
        };
        let liq = parse_f64(p.get("liqPx"));
        positions.push(ExchangePosition {
            symbol: from_okx_inst_id(inst_id),
            side,
            quantity: (pos.abs() * ct_val * 1e8).round() / 1e8,
            entry_price: parse_f64(p.get("avgPx")),
            mark_price: parse_f64(p.get("markPx")),
            unrealized_pnl_usd: parse_f64(p.get("upl")),
            leverage: parse_f64(p.get("lever")).max(1.0) as u32,
            liquidation_price: if liq > 0.0 { Some(liq) } else { None },
        });
    }

    let ord_data = okx_request(client, creds, "GET", "/api/v5/trade/orders-pending?instType=SWAP", None)
        .await
        .unwrap_or(Value::Array(vec![]));
    let open_orders = ord_data
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|o| ExchangeOpenOrder {
            order_id: o.get("ordId").and_then(Value::as_str).unwrap_or("").to_owned(),
            symbol: from_okx_inst_id(o.get("instId").and_then(Value::as_str).unwrap_or("")),
            side: o.get("side").and_then(Value::as_str).unwrap_or("").to_lowercase(),
            order_type: o.get("ordType").and_then(Value::as_str).unwrap_or("").to_lowercase(),
            quantity: parse_f64(o.get("sz")),
            price: parse_f64(o.get("px")),
            status: o.get("state").and_then(Value::as_str).unwrap_or("live").to_owned(),
        })
        .collect();

    Ok(ExchangeAccountSnapshot {
        connection_id: creds.id.clone(),
        venue: creds.venue,
        mode: creds.mode,
        label: creds.label.clone(),
        wallet_balance_usd: if wallet > 0.0 { wallet } else { equity - unrealized },
        available_balance_usd: available,
        unrealized_pnl_usd: unrealized,
        equity_usd: equity,
        positions,
        open_orders,
        recent_closed_fills: Vec::new(),
        notes: Vec::new(),
        fetched_at: now_ms(),
    })
}

/// Pure OKX v5 post-entry stop verification parser. Checks either live algo
/// conditional/OCO orders matching `inst_id` and `expected_sl` (within 0.5%)
/// or a resting limit order matching `order_id` with `attachAlgoOrds`.
pub fn okx_has_live_stop(
    algo_data: &Value,
    pending_orders: Option<&Value>,
    inst_id: &str,
    order_id: &str,
    expected_sl: f64,
) -> bool {
    let target_inst = inst_id.trim().to_uppercase();
    let price_matches = |px: f64| -> bool {
        px > 0.0 && expected_sl > 0.0 && ((px - expected_sl).abs() / expected_sl) <= 0.005
    };
    if let Some(items) = algo_data.as_array() {
        for item in items {
            let inst = item.get("instId").and_then(Value::as_str).unwrap_or("").to_uppercase();
            if inst.is_empty() || inst != target_inst {
                continue;
            }
            if price_matches(parse_f64(item.get("slTriggerPx"))) {
                return true;
            }
        }
    }
    if let Some(items) = pending_orders.and_then(Value::as_array) {
        for item in items {
            let id = item.get("ordId").and_then(Value::as_str).unwrap_or("");
            let inst = item.get("instId").and_then(Value::as_str).unwrap_or("").to_uppercase();
            let id_match = if !order_id.is_empty() {
                id == order_id
            } else {
                !inst.is_empty() && inst == target_inst
            };
            if id_match {
                if price_matches(parse_f64(item.get("slTriggerPx"))) {
                    return true;
                }
                if let Some(attached) = item.get("attachAlgoOrds").and_then(Value::as_array) {
                    if attached.iter().any(|a| price_matches(parse_f64(a.get("slTriggerPx")))) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Pure parser for OKX v5 `/api/v5/account/positions-history?instType=SWAP`.
/// Converts contract count `closeTotalPos` into base units via `ct_vals` map
/// (`instId -> ctVal`, defaulting to `1.0` only when caller has no spec).
pub fn parse_okx_closed_fills_with_ct_vals(
    data: &Value,
    ct_vals: &std::collections::HashMap<String, f64>,
) -> Vec<ExchangeClosedFill> {
    data.as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|item| {
            let inst_id = item.get("instId").and_then(Value::as_str).unwrap_or("");
            let symbol = from_okx_inst_id(inst_id);
            let closed_at = parse_f64(item.get("uTime").or_else(|| item.get("cTime"))) as u64;
            if symbol.is_empty() || closed_at == 0 {
                return None;
            }
            let opened_at = parse_f64(item.get("cTime")) as u64;
            let pos_id = item
                .get("posId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                // OKX reuses a position id for the next trade, and updates one row until the position is closed.
                // Together with the opening time the id stays the same for the whole trade.
                .map(|id| format!("{id}-{}", if opened_at > 0 { opened_at } else { closed_at }))
                .unwrap_or_else(|| format!("{symbol}-{closed_at}"));
            let dir = item.get("direction").and_then(Value::as_str).unwrap_or("long");
            let entry_px = parse_f64(item.get("openAvgPx"));
            let exit_px = parse_f64(item.get("closeAvgPx"));
            let lev = parse_f64(item.get("lever"));
            let ct_val = ct_vals.get(inst_id).copied().filter(|v| *v > 0.0).unwrap_or(1.0);
            let contracts = parse_f64(item.get("closeTotalPos")).abs();
            let base_qty = (contracts * ct_val * 1e8).round() / 1e8;
            // OKX reports paid fees as negative and rebates as positive; negate so paid > 0, rebate < 0.
            let net_fees = -parse_f64(item.get("fee"));
            Some(ExchangeClosedFill {
                fill_id: pos_id,
                symbol,
                side: if dir.eq_ignore_ascii_case("short") { "short".into() } else { "long".into() },
                quantity: base_qty,
                entry_price: if entry_px > 0.0 { Some(entry_px) } else { None },
                exit_price: if exit_px > 0.0 { Some(exit_px) } else { None },
                realized_pnl_usd: parse_f64(item.get("realizedPnl").or_else(|| item.get("pnl"))),
                fees_usd: if net_fees == 0.0 { 0.0 } else { net_fees },
                funding_usd: parse_f64(item.get("fundingFee")),
                leverage: if lev >= 1.0 { Some(lev as u32) } else { None },
                opened_at: if opened_at > 0 { Some(opened_at) } else { None },
                closed_at,
                // How the last close went: 1 in part, 4 liquidated in part, 5 reduced by the exchange.
                still_open: matches!(item.get("type").and_then(Value::as_str), Some("1" | "4" | "5")),
                entry_order_ids: Vec::new(),
            })
        })
        .collect()
}

async fn okx_place_order(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    draft: &RealOrderDraft,
) -> Result<RealOrderReceipt, String> {
    let symbol = validate_symbol(&draft.symbol)?;
    if !draft.reduce_only && !draft.stop_loss.is_some_and(|s| s.is_finite() && s > 0.0) {
        return Err("an OKX entry needs a stop-loss".into());
    }
    let inst_id = to_okx_inst_id(&symbol);
    // OKX v5 swap `sz` is in CONTRACTS (`1 contract = ctVal base coins`).
    // Always fetch `ctVal` and floor to `lotSz` so we never exceed approved size.
    let (ct_val, lot_sz, min_sz) = okx_fetch_instrument_spec(client, creds, &inst_id).await?;
    let contracts = base_qty_to_okx_contracts(draft.quantity, ct_val, lot_sz, min_sz)?;
    let actual_base_qty = (contracts * ct_val * 1e8).round() / 1e8;

    let mut warnings = Vec::new();
    if !draft.reduce_only {
        if let Some(lev) = draft.leverage {
            let lev_res = okx_request(
                client,
                creds,
                "POST",
                "/api/v5/account/set-leverage",
                Some(json!({
                    "instId": inst_id,
                    "lever": lev.to_string(),
                    "mgnMode": "isolated",
                })),
            )
            .await;
            if let Err(err) = lev_res {
                warnings.push(format!("Leverage update warning: {err}"));
            }
        }
    }

    let side = match draft.side {
        RealOrderSide::Buy => "buy",
        RealOrderSide::Sell => "sell",
    };
    let mut body = json!({
        "instId": inst_id,
        "tdMode": "isolated",
        "side": side,
        "ordType": match draft.order_type {
            RealOrderType::Market => "market",
            RealOrderType::Limit => "limit",
        },
        "sz": fmt_num(contracts),
        "reduceOnly": draft.reduce_only,
    });
    if matches!(draft.order_type, RealOrderType::Limit) {
        if let Some(px) = draft.price {
            body["px"] = json!(fmt_num(px));
        }
    }
    if !draft.reduce_only && (draft.stop_loss.is_some() || draft.take_profit.is_some()) {
        let mut algo = serde_json::Map::new();
        if let Some(sl) = draft.stop_loss {
            algo.insert("slTriggerPx".into(), json!(fmt_num(sl)));
            algo.insert("slOrdPx".into(), json!("-1"));
        }
        if let Some(tp) = draft.take_profit {
            algo.insert("tpTriggerPx".into(), json!(fmt_num(tp)));
            algo.insert("tpOrdPx".into(), json!("-1"));
        }
        body["attachAlgoOrds"] = Value::Array(vec![Value::Object(algo)]);
    }

    let data = okx_request(client, creds, "POST", "/api/v5/trade/order", Some(body)).await?;
    let first = data
        .as_array()
        .and_then(|arr| arr.first())
        .cloned()
        .unwrap_or(Value::Null);
    let s_code = first.get("sCode").and_then(Value::as_str).unwrap_or("0");
    if s_code != "0" {
        let s_msg = first
            .get("sMsg")
            .and_then(Value::as_str)
            .unwrap_or("order rejected");
        return Err(format!("OKX order rejected ({s_code}): {s_msg}"));
    }
    let order_id = first
        .get("ordId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();

    // Post-entry live stop-loss verification (single-enum ordType queries, 2 attempts with 250ms settle)
    let stop_loss_status = if draft.reduce_only {
        None
    } else {
        let expected_sl = draft.stop_loss.unwrap_or(0.0);
        let ord_types: [&str; 2] = if draft.take_profit.is_some() {
            ["oco", "conditional"]
        } else {
            ["conditional", "oco"]
        };
        let ord_path = format!(
            "/api/v5/trade/orders-pending?instType=SWAP&instId={}",
            percent_encode_param(&inst_id)
        );
        let mut status = StopLossStatus::Missing;
        let mut last_err: Option<String> = None;
        'verify: for attempt in 0..2 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            let mut any_ok = false;
            for ot in ord_types {
                let algo_path = format!(
                    "/api/v5/trade/orders-algo-pending?ordType={ot}&instType=SWAP&instId={}",
                    percent_encode_param(&inst_id)
                );
                match okx_request(client, creds, "GET", &algo_path, None).await {
                    Ok(algo_data) => {
                        any_ok = true;
                        if okx_has_live_stop(&algo_data, None, &inst_id, &order_id, expected_sl) {
                            status = StopLossStatus::Confirmed;
                            break 'verify;
                        }
                    }
                    Err(e) => { last_err = Some(e); }
                }
            }
            if matches!(draft.order_type, RealOrderType::Limit) {
                match okx_request(client, creds, "GET", &ord_path, None).await {
                    Ok(pending) => {
                        any_ok = true;
                        if okx_has_live_stop(&json!([]), Some(&pending), &inst_id, &order_id, expected_sl) {
                            status = StopLossStatus::Confirmed;
                            break 'verify;
                        }
                    }
                    Err(e) => { last_err = Some(e); }
                }
            }
            status = if any_ok { StopLossStatus::Missing } else { StopLossStatus::Unconfirmed };
        }
        if status == StopLossStatus::Missing {
            warnings.push("Stop-loss could not be found on OKX after order submission — check your position immediately.".into());
        } else if status == StopLossStatus::Unconfirmed {
            warnings.push(format!("Could not verify OKX stop-loss status: {}", last_err.unwrap_or_else(|| "request failed".into())));
        }
        Some(status)
    };

    Ok(RealOrderReceipt {
        ok: true,
        connection_id: creds.id.clone(),
        venue: creds.venue,
        mode: creds.mode,
        symbol: draft.symbol.clone(),
        side: draft.side,
        order_type: draft.order_type,
        order_id,
        status: "submitted".into(),
        quantity: actual_base_qty,
        price: draft.price.or(draft.reference_price),
        stop_loss_status,
        warnings,
        executed_at: now_ms(),
        error: None,
    })
}

async fn okx_cancel_order(
    client: &reqwest::Client,
    creds: &DecryptedCredentials,
    symbol: &str,
    order_id: &str,
) -> Result<(), String> {
    let clean_sym = validate_symbol(symbol)?;
    let clean_id = validate_order_id(order_id)?;
    let data = okx_request(
        client,
        creds,
        "POST",
        "/api/v5/trade/cancel-order",
        Some(json!({
            "instId": to_okx_inst_id(&clean_sym),
            "ordId": clean_id,
        })),
    )
    .await?;
    if let Some(first) = data.as_array().and_then(|arr| arr.first()) {
        let s_code = first.get("sCode").and_then(Value::as_str).unwrap_or("0");
        if s_code != "0" {
            let s_msg = first
                .get("sMsg")
                .and_then(Value::as_str)
                .unwrap_or("cancel rejected");
            return Err(format!("OKX cancel rejected ({s_code}): {s_msg}"));
        }
    }
    Ok(())
}

// ── Unified Dispatch ─────────────────────────────────────────────────────────

pub async fn fetch_account_snapshot(
    creds: &DecryptedCredentials,
) -> Result<ExchangeAccountSnapshot, String> {
    let client = http_client()?;
    match creds.venue {
        ExchangeVenue::Bitget => bitget_snapshot(&client, creds).await,
        ExchangeVenue::Binance => binance_snapshot(&client, creds).await,
        ExchangeVenue::Okx => okx_snapshot(&client, creds).await,
    }
}

/// The account, after removing exits August left behind on Binance and reading
/// recent closed fills for Trade Log auto-sync. A disabled connection is only read.
pub async fn sync_account(creds: &DecryptedCredentials) -> Result<ExchangeAccountSnapshot, String> {
    let mut snapshot = fetch_account_snapshot(creds).await?;
    let client = http_client()?;
    if creds.venue == ExchangeVenue::Binance && creds.enabled {
        let api = BinanceHttp { client: &client, creds };
        snapshot.notes = binance_leftovers::clear_on_sync(&api).await;
    }
    let fills_res = match creds.venue {
        ExchangeVenue::Bitget => bitget_request(
            &client,
            creds,
            "GET",
            "/api/v2/mix/position/history-position?productType=USDT-FUTURES&limit=20",
            None,
        )
        .await
        .map(|v| parse_bitget_closed_fills(&v)),
        ExchangeVenue::Okx => match okx_request(
            &client,
            creds,
            "GET",
            "/api/v5/account/positions-history?instType=SWAP&limit=20",
            None,
        )
        .await
        {
            Ok(raw) => {
                let mut ct_vals = std::collections::HashMap::new();
                if let Some(items) = raw.as_array() {
                    for item in items {
                        if let Some(inst) = item.get("instId").and_then(Value::as_str) {
                            if !inst.is_empty() && !ct_vals.contains_key(inst) {
                                if let Ok((ct, _, _)) = okx_fetch_instrument_spec(&client, creds, inst).await {
                                    ct_vals.insert(inst.to_owned(), ct);
                                }
                            }
                        }
                    }
                }
                Ok(parse_okx_closed_fills_with_ct_vals(&raw, &ct_vals))
            }
            Err(e) => Err(e),
        },
        ExchangeVenue::Binance => {
            let bnb_usd = binance_bnb_usd(&client, creds.mode).await;
            let api = BinanceHttp { client: &client, creds };
            binance_history::closed_trades(&api, bnb_usd).await.map(|(trades, notes)| {
                snapshot.notes.extend(notes);
                trades
            })
        }
    };
    match fills_res {
        Ok(fills) => snapshot.recent_closed_fills = fills,
        Err(e) => snapshot.notes.push(format!("Closed fill history could not be synced: {e}")),
    }
    Ok(snapshot)
}

pub async fn send_order(
    creds: &DecryptedCredentials,
    draft: &RealOrderDraft,
) -> Result<RealOrderReceipt, String> {
    let client = http_client()?;
    match creds.venue {
        ExchangeVenue::Bitget => bitget_place_order(&client, creds, draft).await,
        ExchangeVenue::Binance => {
            let api = BinanceHttp { client: &client, creds };
            binance_orders::place_order(&api, creds, draft, &binance_orders::new_order_tag()).await
        }
        ExchangeVenue::Okx => okx_place_order(&client, creds, draft).await,
    }
}

pub async fn cancel_open_order(
    creds: &DecryptedCredentials,
    symbol: &str,
    order_id: &str,
) -> Result<(), String> {
    let client = http_client()?;
    match creds.venue {
        ExchangeVenue::Bitget => bitget_cancel_order(&client, creds, symbol, order_id).await,
        ExchangeVenue::Binance => {
            let api = BinanceHttp { client: &client, creds };
            binance_orders::cancel_order(&api, symbol, order_id).await
        }
        ExchangeVenue::Okx => okx_cancel_order(&client, creds, symbol, order_id).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn okx_symbol_round_trip() {
        assert_eq!(to_okx_inst_id("btcusdt"), "BTC-USDT-SWAP");
        assert_eq!(to_okx_inst_id("BTC-USDT-SWAP"), "BTC-USDT-SWAP");
        assert_eq!(from_okx_inst_id("BTC-USDT-SWAP"), "BTCUSDT");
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
        let h_demo = bitget_headers(&demo, "POST", "/api/v2/mix/order/place-order", "{}", 1700000000000).unwrap();
        assert_eq!(h_demo.get("paptrading").and_then(|v| v.to_str().ok()), Some("1"));

        let mut live = demo.clone();
        live.mode = ExchangeMode::Live;
        let h_live = bitget_headers(&live, "POST", "/api/v2/mix/order/place-order", "{}", 1700000000000).unwrap();
        assert!(h_live.get("paptrading").is_none());

        let mut okx_demo = demo.clone();
        okx_demo.venue = ExchangeVenue::Okx;
        let h_okx = okx_headers(&okx_demo, "POST", "/api/v5/trade/order", "{}", 1700000000000).unwrap();
        assert_eq!(h_okx.get("x-simulated-trading").and_then(|v| v.to_str().ok()), Some("1"));
    }

    #[test]
    fn okx_contract_conversion_never_rounds_up_and_blocks_under_min() {
        // BTC-USDT-SWAP: ctVal = 0.01 BTC, lotSz = 1, minSz = 1
        assert_eq!(base_qty_to_okx_contracts(0.055, 0.01, 1.0, 1.0).unwrap(), 5.0);
        // IEEE-754 exact decimal multiple (0.29 / 0.01 = 28.999999999999996) must not drop 1 contract
        assert_eq!(base_qty_to_okx_contracts(0.29, 0.01, 1.0, 1.0).unwrap(), 29.0);
        // XRP-USDT-SWAP: ctVal = 100 XRP -> 1000 XRP = 10 contracts (NEVER 1000 contracts!)
        assert_eq!(base_qty_to_okx_contracts(1000.0, 100.0, 1.0, 1.0).unwrap(), 10.0);
        // Below minSz refused
        assert!(base_qty_to_okx_contracts(50.0, 100.0, 1.0, 1.0).is_err());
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
        assert!(bitget_has_live_stop(&bg_plan, None, "BTCUSDT", "ord-1", 92000.0));
        // Wrong trigger price or generic normal_plan must NOT falsely confirm
        assert!(!bitget_has_live_stop(&bg_plan, None, "BTCUSDT", "ord-1", 85000.0));
        assert!(!bitget_has_live_stop(&json!({ "entrustedList": [{ "symbol": "BTCUSDT", "planType": "normal_plan", "triggerPrice": "92000" }] }), None, "BTCUSDT", "ord-1", 92000.0));
        assert!(!bitget_has_live_stop(&json!({ "entrustedList": [] }), None, "BTCUSDT", "ord-1", 92000.0));
        let bg_pending = json!({
            "entrustedList": [
                { "orderId": "ord-1", "symbol": "BTCUSDT", "presetStopLossPrice": "92000" }
            ]
        });
        assert!(bitget_has_live_stop(&json!({}), Some(&bg_pending), "BTCUSDT", "ord-1", 92000.0));
        // Different orderId on same symbol must NOT confirm ord-2
        assert!(!bitget_has_live_stop(&json!({}), Some(&bg_pending), "BTCUSDT", "ord-2", 92000.0));

        let okx_algo = json!([
            { "instId": "BTC-USDT-SWAP", "slTriggerPx": "92000", "tpTriggerPx": "98000" }
        ]);
        assert!(okx_has_live_stop(&okx_algo, None, "BTC-USDT-SWAP", "ok-1", 92000.0));
        assert!(!okx_has_live_stop(&okx_algo, None, "BTC-USDT-SWAP", "ok-1", 80000.0));
        assert!(!okx_has_live_stop(&json!([]), None, "BTC-USDT-SWAP", "ok-1", 92000.0));
        let okx_pending = json!([
            { "ordId": "ok-1", "instId": "BTC-USDT-SWAP", "attachAlgoOrds": [{ "slTriggerPx": "92000" }] }
        ]);
        assert!(okx_has_live_stop(&json!([]), Some(&okx_pending), "BTC-USDT-SWAP", "ok-1", 92000.0));
        assert!(!okx_has_live_stop(&json!([]), Some(&okx_pending), "BTC-USDT-SWAP", "ok-2", 92000.0));
    }

    #[test]
    fn closed_fill_parsers_decode_bitget_and_okx_payloads() {
        let bg = parse_bitget_closed_fills(&json!({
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

        let mut ct_vals = std::collections::HashMap::new();
        ct_vals.insert("BTC-USDT-SWAP".to_owned(), 0.01);
        let okx = parse_okx_closed_fills_with_ct_vals(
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
            parse_okx_closed_fills_with_ct_vals(&row, &ct_vals).remove(0)
        };
        let (part, done) = (okx_row("1", "1700003600000"), okx_row("2", "1700007200000"));
        assert_eq!((part.still_open, done.still_open), (true, false));
        assert_eq!(part.fill_id, done.fill_id, "a partial close and the full close are one trade");
    }
}
