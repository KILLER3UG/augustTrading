//! The signed Binance USDT-M futures connection, and the account it shows. Orders are in
//! `binance_orders`, closed trades in `binance_history`.

use reqwest::header::HeaderValue;
use serde_json::Value;

use super::super::binance_orders::{BinanceApi, BinanceFailure};
use super::super::hmac::sign_hex;
use super::super::vault::{now_ms, DecryptedCredentials};
use super::super::{
    ExchangeAccountSnapshot, ExchangeOpenOrder, ExchangePosition, ExchangeVenue,
};
use super::common::{base_url_for, parse_f64, percent_encode_param, text, verify_allowed_url};

pub(super) struct BinanceHttp<'a> {
    pub client: &'a reqwest::Client,
    pub creds: &'a DecryptedCredentials,
}

impl BinanceApi for BinanceHttp<'_> {
    async fn call(
        &self,
        method: &str,
        path: &str,
        params: &[(&str, String)],
    ) -> Result<Value, BinanceFailure> {
        let req = self.signed_request(method, path, params).map_err(BinanceFailure::NotSent)?;
        let resp = req.send().await.map_err(|e| {
            // Without a connection the request was never sent. After any later error, Binance may
            // have it.
            let never_sent = e.is_connect();
            let why = format!("Binance network error: {}", e.without_url());
            if never_sent {
                BinanceFailure::NotSent(why)
            } else {
                BinanceFailure::Unknown(why)
            }
        })?;
        let status = resp.status();
        let answer = resp.text().await.map_err(|e| {
            BinanceFailure::Unknown(format!("Binance response read failed: {}", e.without_url()))
        })?;
        let json: Value = serde_json::from_str(&answer).map_err(|_| {
            BinanceFailure::Unknown(format!("Binance returned non-JSON (HTTP {status})"))
        })?;
        // Binance reports some errors with a negative `code` in an answer that looks fine.
        let code = json.get("code").and_then(Value::as_i64);
        if !status.is_success() || code.is_some_and(|c| c < 0) {
            let msg = json.get("msg").and_then(Value::as_str).unwrap_or("request rejected");
            let code = code.unwrap_or(status.as_u16() as i64);
            return Err(BinanceFailure::from_reply(status.as_u16(), code, msg));
        }
        Ok(json)
    }

    fn entry_lock(&self) -> &tokio::sync::Mutex<()> {
        static PLACING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        &PLACING
    }
}

impl BinanceHttp<'_> {
    /// Everything goes in the address, orders too, with the signature last.
    fn signed_request(
        &self,
        method: &str,
        path: &str,
        params: &[(&str, String)],
    ) -> Result<reqwest::RequestBuilder, String> {
        let mut parts: Vec<String> = params
            .iter()
            .map(|(k, v)| format!("{}={}", percent_encode_param(k), percent_encode_param(v)))
            .collect();
        parts.push("recvWindow=5000".to_owned());
        parts.push(format!("timestamp={}", now_ms()));
        let query = parts.join("&");
        let signature = sign_hex(&self.creds.api_secret, &query);
        let base = base_url_for(self.creds.venue, self.creds.mode);
        let url = format!("{base}{path}?{query}&signature={signature}");
        verify_allowed_url(&url)?;
        let key =
            HeaderValue::from_str(&self.creds.api_key).map_err(|_| "invalid API key characters")?;
        let req = match method {
            "GET" => self.client.get(&url),
            "POST" => self.client.post(&url),
            "DELETE" => self.client.delete(&url),
            _ => return Err(format!("unsupported Binance method {method}")),
        };
        Ok(req.header("X-MBX-APIKEY", key))
    }

    /// The account. Open orders that can't be read are left empty.
    pub async fn snapshot(&self) -> Result<ExchangeAccountSnapshot, String> {
        let account =
            self.call("GET", "/fapi/v2/account", &[]).await.map_err(|e| e.to_string())?;
        let orders = self.call("GET", "/fapi/v1/openOrders", &[]).await.unwrap_or_default();
        let wallet = parse_f64(account.get("totalWalletBalance"));
        let unrealized = parse_f64(account.get("totalUnrealizedProfit"));
        let equity = parse_f64(account.get("totalMarginBalance"));
        Ok(ExchangeAccountSnapshot {
            connection_id: self.creds.id.clone(),
            venue: self.creds.venue,
            mode: self.creds.mode,
            label: self.creds.label.clone(),
            wallet_balance_usd: wallet,
            available_balance_usd: parse_f64(account.get("availableBalance")),
            unrealized_pnl_usd: unrealized,
            equity_usd: if equity > 0.0 { equity } else { wallet + unrealized },
            positions: account
                .get("positions")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(read_position)
                .collect(),
            open_orders: orders.as_array().into_iter().flatten().map(read_open_order).collect(),
            recent_closed_fills: Vec::new(),
            notes: Vec::new(),
            fetched_at: now_ms(),
        })
    }

    /// What one BNB costs now, for fees paid in BNB. The endpoint is public and refuses signed
    /// parameters.
    pub async fn bnb_usd(&self) -> Option<f64> {
        let base = base_url_for(ExchangeVenue::Binance, self.creds.mode);
        let url = format!("{base}/fapi/v1/ticker/price?symbol=BNBUSDT");
        verify_allowed_url(&url).ok()?;
        let json: Value = self.client.get(&url).send().await.ok()?.json().await.ok()?;
        Some(parse_f64(json.get("price"))).filter(|p| *p > 0.0)
    }
}

/// `None` for a coin without a position. Binance lists those too.
fn read_position(p: &Value) -> Option<ExchangePosition> {
    let amount = parse_f64(p.get("positionAmt"));
    if amount == 0.0 {
        return None;
    }
    Some(ExchangePosition {
        symbol: text(p, "symbol").to_owned(),
        side: if amount > 0.0 { "long".into() } else { "short".into() },
        quantity: amount.abs(),
        entry_price: parse_f64(p.get("entryPrice")),
        mark_price: parse_f64(p.get("markPrice")),
        unrealized_pnl_usd: parse_f64(p.get("unrealizedProfit")),
        leverage: parse_f64(p.get("leverage")).max(1.0) as u32,
        liquidation_price: None,
    })
}

fn read_open_order(o: &Value) -> ExchangeOpenOrder {
    ExchangeOpenOrder {
        order_id: o
            .get("orderId")
            .map(|id| id.to_string().trim_matches('"').to_owned())
            .unwrap_or_default(),
        symbol: text(o, "symbol").to_owned(),
        side: text(o, "side").to_lowercase(),
        order_type: text(o, "type").to_lowercase(),
        quantity: parse_f64(o.get("origQty")),
        price: parse_f64(o.get("price")),
        status: o.get("status").and_then(Value::as_str).unwrap_or("NEW").to_owned(),
    }
}
