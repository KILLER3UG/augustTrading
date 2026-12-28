//! What the exchange clients share: the allowed hosts, checks of symbols and order ids, and reading
//! and writing numbers and receipts.

use std::time::Duration;

use serde_json::Value;

use super::super::vault::{now_ms, DecryptedCredentials};
use super::super::{
    ExchangeMode, ExchangeVenue, RealOrderDraft, RealOrderReceipt, RealOrderSide, StopLossStatus,
};

const ALLOWED_HOSTS: &[&str] = &[
    "api.bitget.com",
    "fapi.binance.com",
    "demo-fapi.binance.com",
    "www.okx.com",
];

/// Bitget and OKX use one address for both modes. A header marks their demo requests.
pub fn base_url_for(venue: ExchangeVenue, mode: ExchangeMode) -> &'static str {
    match (venue, mode) {
        (ExchangeVenue::Bitget, _) => "https://api.bitget.com",
        (ExchangeVenue::Binance, ExchangeMode::Demo) => "https://demo-fapi.binance.com",
        (ExchangeVenue::Binance, ExchangeMode::Live) => "https://fapi.binance.com",
        (ExchangeVenue::Okx, _) => "https://www.okx.com",
    }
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

pub(super) fn http_client() -> Result<reqwest::Client, String> {
    // No redirects, because the key headers would go along to the new address.
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("AugustTrading/1.12")
        .build()
        .map_err(|e| format!("failed creating HTTP client: {e}"))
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

pub(super) fn percent_encode_param(value: &str) -> String {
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

/// A number sent as a number or as text. Anything else counts as 0.
pub fn parse_f64(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    }
}

/// The text under `key`, or an empty text.
pub(super) fn text<'a>(item: &'a Value, key: &str) -> &'a str {
    item.get(key).and_then(Value::as_str).unwrap_or("")
}

/// Exchanges write 0 for a price that is not known.
pub(super) fn known_price(price: f64) -> Option<f64> {
    (price > 0.0).then_some(price)
}

/// At most 8 decimals, without zeros at the end.
pub fn fmt_num(n: f64) -> String {
    let s = format!("{n:.8}");
    let trimmed = s.trim_end_matches('0').trim_end_matches('.');
    if trimmed.is_empty() || trimmed == "-0" {
        "0".to_owned()
    } else {
        trimmed.to_owned()
    }
}

pub(super) fn has_stop(draft: &RealOrderDraft) -> bool {
    draft.stop_loss.is_some_and(|s| s.is_finite() && s > 0.0)
}

pub(super) fn side_word(side: RealOrderSide) -> &'static str {
    match side {
        RealOrderSide::Buy => "buy",
        RealOrderSide::Sell => "sell",
    }
}

/// Whether a stop on the exchange is the one asked for: within 0.5% of its price.
pub(super) fn is_expected_stop(price: f64, expected: f64) -> bool {
    price > 0.0 && expected > 0.0 && ((price - expected).abs() / expected) <= 0.005
}

/// What the trader must know when the stop was not found, or could not be looked up.
pub(super) fn stop_warning(
    exchange: &str,
    status: StopLossStatus,
    last_error: Option<String>,
) -> Option<String> {
    match status {
        StopLossStatus::Missing => Some(format!(
            "Stop-loss could not be found on {exchange} after order submission — check your position immediately."
        )),
        StopLossStatus::Unconfirmed => Some(format!(
            "Could not verify {exchange} stop-loss status: {}",
            last_error.unwrap_or_else(|| "request failed".into())
        )),
        _ => None,
    }
}

/// The receipt for an order the exchange accepted.
pub(super) fn submitted_receipt(
    creds: &DecryptedCredentials,
    draft: &RealOrderDraft,
    order_id: String,
    quantity: f64,
    stop_loss_status: Option<StopLossStatus>,
    warnings: Vec<String>,
) -> RealOrderReceipt {
    RealOrderReceipt {
        ok: true,
        connection_id: creds.id.clone(),
        venue: creds.venue,
        mode: creds.mode,
        symbol: draft.symbol.clone(),
        side: draft.side,
        order_type: draft.order_type,
        order_id,
        status: "submitted".into(),
        quantity,
        price: draft.price.or(draft.reference_price),
        stop_loss_status,
        warnings,
        executed_at: now_ms(),
        error: None,
    }
}
