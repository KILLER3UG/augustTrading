//! What August asks of an exchange, on demo or live: the account, an order, a cancel. One file per
//! exchange holds its requests, and only the hosts listed in `common` can be reached.

mod binance;
mod bitget;
mod common;
mod okx;
mod passphrase_api;
#[cfg(test)]
mod tests;

use self::binance::BinanceHttp;
use self::common::http_client;
pub(super) use self::common::{fmt_num, parse_f64, validate_order_id, validate_symbol};
use super::vault::DecryptedCredentials;
use super::{binance_history, binance_leftovers, binance_orders};
use super::{ExchangeAccountSnapshot, ExchangeVenue, RealOrderDraft, RealOrderReceipt};

pub async fn fetch_account_snapshot(
    creds: &DecryptedCredentials,
) -> Result<ExchangeAccountSnapshot, String> {
    let client = http_client()?;
    match creds.venue {
        ExchangeVenue::Bitget => bitget::snapshot(&client, creds).await,
        ExchangeVenue::Binance => BinanceHttp { client: &client, creds }.snapshot().await,
        ExchangeVenue::Okx => okx::snapshot(&client, creds).await,
    }
}

/// The account and recent closed trades. Also removes exits August left behind on Binance. A
/// disabled connection is only read.
pub async fn sync_account(creds: &DecryptedCredentials) -> Result<ExchangeAccountSnapshot, String> {
    let mut snapshot = fetch_account_snapshot(creds).await?;
    let client = http_client()?;
    let trades = match creds.venue {
        ExchangeVenue::Bitget => bitget::closed_trades(&client, creds).await,
        ExchangeVenue::Okx => okx::closed_trades(&client, creds).await,
        ExchangeVenue::Binance => {
            let api = BinanceHttp { client: &client, creds };
            if creds.enabled {
                snapshot.notes = binance_leftovers::clear_on_sync(&api).await;
            }
            let bnb_usd = api.bnb_usd().await;
            binance_history::closed_trades(&api, bnb_usd).await.map(|(trades, notes)| {
                snapshot.notes.extend(notes);
                trades
            })
        }
    };
    match trades {
        Ok(trades) => snapshot.recent_closed_fills = trades,
        Err(e) => snapshot.notes.push(format!("Closed fill history could not be synced: {e}")),
    }
    Ok(snapshot)
}

/// Sends an order the trader approved.
pub async fn send_order(
    creds: &DecryptedCredentials,
    draft: &RealOrderDraft,
) -> Result<RealOrderReceipt, String> {
    let client = http_client()?;
    match creds.venue {
        ExchangeVenue::Bitget => bitget::place_order(&client, creds, draft).await,
        ExchangeVenue::Binance => {
            let api = BinanceHttp { client: &client, creds };
            binance_orders::place_order(&api, creds, draft, &binance_orders::new_order_tag()).await
        }
        ExchangeVenue::Okx => okx::place_order(&client, creds, draft).await,
    }
}

pub async fn cancel_open_order(
    creds: &DecryptedCredentials,
    symbol: &str,
    order_id: &str,
) -> Result<(), String> {
    let client = http_client()?;
    match creds.venue {
        ExchangeVenue::Bitget => bitget::cancel_order(&client, creds, symbol, order_id).await,
        ExchangeVenue::Binance => {
            let api = BinanceHttp { client: &client, creds };
            binance_orders::cancel_order(&api, symbol, order_id).await
        }
        ExchangeVenue::Okx => okx::cancel_order(&client, creds, symbol, order_id).await,
    }
}
