//! Real exchange execution backend (Bitget v2, Binance USDT-M Futures, OKX v5).
//!
//! Owner ruling (2026-12-25): the trader approves EVERY real order inside the
//! app; no agent sends or approves one. Credentials stay inside the Rust DPAPI
//! vault (`<appData>/exchange-vault.json`) and every order requires a single-use
//! 60-second confirmation token minted by `preview_order`.

mod binance_history;
mod binance_leftovers;
mod binance_orders;
pub mod clients;
pub mod hmac;
pub mod vault;

use serde::{Deserialize, Serialize};

pub use vault::{now_ms, ExchangeVault};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExchangeVenue {
    Bitget,
    Binance,
    Okx,
}

impl ExchangeVenue {
    pub fn label(self) -> &'static str {
        match self {
            Self::Bitget => "Bitget",
            Self::Binance => "Binance Futures",
            Self::Okx => "OKX",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExchangeMode {
    Demo,
    Live,
}

impl ExchangeMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::Demo => "Demo",
            Self::Live => "Live",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RealOrderSide {
    Buy,
    Sell,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RealOrderType {
    Market,
    Limit,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeConnectionMeta {
    pub id: String,
    pub venue: ExchangeVenue,
    pub mode: ExchangeMode,
    pub label: String,
    pub api_key_last4: String,
    pub has_passphrase: bool,
    pub enabled: bool,
    pub max_risk_pct: f64,
    pub max_leverage: u32,
    pub max_notional_usd: f64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveExchangeConnectionInput {
    pub id: Option<String>,
    pub venue: ExchangeVenue,
    pub mode: ExchangeMode,
    pub label: Option<String>,
    pub api_key: Option<String>,
    pub api_secret: Option<String>,
    pub passphrase: Option<String>,
    pub enabled: Option<bool>,
    pub max_risk_pct: Option<f64>,
    pub max_leverage: Option<u32>,
    pub max_notional_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangePosition {
    pub symbol: String,
    pub side: String,
    pub quantity: f64,
    pub entry_price: f64,
    pub mark_price: f64,
    pub unrealized_pnl_usd: f64,
    pub leverage: u32,
    pub liquidation_price: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeOpenOrder {
    pub order_id: String,
    pub symbol: String,
    pub side: String,
    pub order_type: String,
    pub quantity: f64,
    pub price: f64,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeClosedFill {
    pub fill_id: String,
    pub symbol: String,
    pub side: String,
    pub quantity: f64,
    pub entry_price: Option<f64>,
    pub exit_price: Option<f64>,
    pub realized_pnl_usd: f64,
    pub fees_usd: f64,
    pub funding_usd: f64,
    pub leverage: Option<u32>,
    pub opened_at: Option<u64>,
    pub closed_at: u64,
    /// Part of the position is still open, so this is its result so far.
    #[serde(default)]
    pub still_open: bool,
    /// The orders that opened the position or added to it. Empty when the exchange does not say.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entry_order_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeAccountSnapshot {
    pub connection_id: String,
    pub venue: ExchangeVenue,
    pub mode: ExchangeMode,
    pub label: String,
    pub wallet_balance_usd: f64,
    pub available_balance_usd: f64,
    pub unrealized_pnl_usd: f64,
    pub equity_usd: f64,
    pub positions: Vec<ExchangePosition>,
    pub open_orders: Vec<ExchangeOpenOrder>,
    /// Recent closed positions/fills discovered during Test & sync (for Trade Log auto-sync).
    #[serde(default)]
    pub recent_closed_fills: Vec<ExchangeClosedFill>,
    /// What a sync removed or could not settle, in the trader's words.
    #[serde(default)]
    pub notes: Vec<String>,
    pub fetched_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealOrderDraft {
    pub connection_id: String,
    pub symbol: String,
    pub side: RealOrderSide,
    pub order_type: RealOrderType,
    pub quantity: f64,
    pub price: Option<f64>,
    pub reference_price: Option<f64>,
    pub leverage: Option<u32>,
    pub stop_loss: Option<f64>,
    pub take_profit: Option<f64>,
    #[serde(default)]
    pub reduce_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealOrderPreview {
    pub confirmation_token: String,
    pub expires_at_ms: u64,
    pub connection_id: String,
    pub venue: ExchangeVenue,
    pub mode: ExchangeMode,
    pub label: String,
    pub symbol: String,
    pub side: RealOrderSide,
    pub order_type: RealOrderType,
    pub quantity: f64,
    pub price: Option<f64>,
    pub reference_price: f64,
    pub estimated_notional_usd: f64,
    pub leverage: u32,
    pub stop_loss: Option<f64>,
    pub take_profit: Option<f64>,
    pub reduce_only: bool,
}

/// What is known about the stop-loss after an entry was placed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StopLossStatus {
    /// Read back from the exchange as live.
    Confirmed,
    /// Accepted, but it could not be read back.
    Unconfirmed,
    /// The position has no stop.
    Missing,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealOrderReceipt {
    pub ok: bool,
    pub connection_id: String,
    pub venue: ExchangeVenue,
    pub mode: ExchangeMode,
    pub symbol: String,
    pub side: RealOrderSide,
    pub order_type: RealOrderType,
    pub order_id: String,
    pub status: String,
    pub quantity: f64,
    pub price: Option<f64>,
    /// Stop-loss verification state after placing an entry order across all venues.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_loss_status: Option<StopLossStatus>,
    pub warnings: Vec<String>,
    pub executed_at: u64,
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn vault_encrypts_masks_and_enforces_single_use_confirmation_tokens() {
        let dir = tempdir().unwrap();
        let vault = ExchangeVault::new_for_test(dir.path());
        let meta = vault
            .save_connection(SaveExchangeConnectionInput {
                id: None,
                venue: ExchangeVenue::Bitget,
                mode: ExchangeMode::Demo,
                label: Some("My Bitget Demo".into()),
                api_key: Some("bg_key_12345678".into()),
                api_secret: Some("bg_secret_super".into()),
                passphrase: Some("bg_pass".into()),
                enabled: Some(true),
                max_risk_pct: Some(1.0),
                max_leverage: Some(10),
                max_notional_usd: Some(1_000.0),
            })
            .unwrap();
        assert_eq!(meta.api_key_last4, "5678");
        assert!(meta.has_passphrase);
        // Raw JSON on disk must NEVER contain the plaintext secret or passphrase.
        let disk = std::fs::read_to_string(dir.path().join("exchange-vault.json")).unwrap();
        #[cfg(windows)]
        {
            assert!(!disk.contains("bg_secret_super"));
            assert!(!disk.contains("bg_pass"));
            assert!(disk.contains("enc:v1:"));
        }
        let creds = vault.load_credentials(&meta.id).unwrap();
        assert_eq!(creds.api_secret, "bg_secret_super");
        assert_eq!(creds.passphrase.as_deref(), Some("bg_pass"));

        // Risk caps refuse excess leverage, excess notional, and inverted SL.
        let now = 1_700_000_000_000;
        let bad_lev = vault.preview_order(
            RealOrderDraft {
                connection_id: meta.id.clone(),
                symbol: "BTCUSDT".into(),
                side: RealOrderSide::Buy,
                order_type: RealOrderType::Market,
                quantity: 0.01,
                price: None,
                reference_price: Some(50_000.0),
                leverage: Some(25),
                stop_loss: Some(49_000.0),
                take_profit: Some(52_000.0),
                reduce_only: false,
            },
            now,
        );
        assert!(bad_lev.is_err());

        let bad_sl = vault.preview_order(
            RealOrderDraft {
                connection_id: meta.id.clone(),
                symbol: "BTCUSDT".into(),
                side: RealOrderSide::Buy,
                order_type: RealOrderType::Market,
                quantity: 0.01,
                price: None,
                reference_price: Some(50_000.0),
                leverage: Some(5),
                stop_loss: Some(51_000.0),
                take_profit: Some(52_000.0),
                reduce_only: false,
            },
            now,
        );
        assert!(bad_sl.is_err());

        // Valid preview mints a single-use token; replay and expiry both fail.
        let preview = vault
            .preview_order(
                RealOrderDraft {
                    connection_id: meta.id.clone(),
                    symbol: "BTCUSDT".into(),
                    side: RealOrderSide::Buy,
                    order_type: RealOrderType::Market,
                    quantity: 0.01,
                    price: None,
                    reference_price: Some(50_000.0),
                    leverage: Some(5),
                    stop_loss: Some(49_000.0),
                    take_profit: Some(52_000.0),
                    reduce_only: false,
                },
                now,
            )
            .unwrap();
        assert_eq!(preview.estimated_notional_usd, 500.0);
        assert!(vault.consume_confirmation(&preview.confirmation_token, now + 1000).is_ok());
        assert!(vault.consume_confirmation(&preview.confirmation_token, now + 2000).is_err());

        let exp_preview = vault
            .preview_order(
                RealOrderDraft {
                    connection_id: meta.id.clone(),
                    symbol: "BTCUSDT".into(),
                    side: RealOrderSide::Buy,
                    order_type: RealOrderType::Market,
                    quantity: 0.01,
                    price: None,
                    reference_price: Some(50_000.0),
                    leverage: Some(5),
                    stop_loss: Some(49_000.0),
                    take_profit: Some(52_000.0),
                    reduce_only: false,
                },
                now,
            )
            .unwrap();
        assert!(vault.consume_confirmation(&exp_preview.confirmation_token, now + 61_000).is_err());

        // Debug formatting must never leak credentials.
        let dbg = format!("{creds:?}");
        assert!(!dbg.contains("bg_secret_super"));
        assert!(!dbg.contains("bg_key_12345678"));
        assert!(!dbg.contains("bg_pass"));

        // Reduce-only close bypasses max_leverage & max_notional_usd so trader is never trapped.
        let close_preview = vault.preview_order(
            RealOrderDraft {
                connection_id: meta.id.clone(),
                symbol: "BTCUSDT".into(),
                side: RealOrderSide::Sell,
                order_type: RealOrderType::Market,
                quantity: 1.0,
                price: None,
                reference_price: Some(50_000.0),
                leverage: Some(25),
                stop_loss: None,
                take_profit: None,
                reduce_only: true,
            },
            now,
        );
        assert!(close_preview.is_ok());

        // Editing a connection invalidates any previously armed confirmation token.
        let token_before_edit = close_preview.unwrap().confirmation_token;
        vault
            .save_connection(SaveExchangeConnectionInput {
                id: Some(meta.id.clone()),
                venue: ExchangeVenue::Bitget,
                mode: ExchangeMode::Live,
                label: None,
                api_key: None,
                api_secret: None,
                passphrase: None,
                enabled: Some(true),
                max_risk_pct: None,
                max_leverage: None,
                max_notional_usd: None,
            })
            .unwrap();
        assert!(vault.consume_confirmation(&token_before_edit, now + 1000).is_err());
    }

    #[test]
    fn every_venue_refuses_an_entry_without_a_stop_at_preview() {
        for venue in [ExchangeVenue::Binance, ExchangeVenue::Bitget, ExchangeVenue::Okx] {
            let dir = tempdir().unwrap();
            let vault = ExchangeVault::new_for_test(dir.path());
            let meta = vault
                .save_connection(SaveExchangeConnectionInput {
                    id: None,
                    venue,
                    mode: ExchangeMode::Demo,
                    label: None,
                    api_key: Some("ex_key_12345678".into()),
                    api_secret: Some("ex_secret".into()),
                    passphrase: if venue == ExchangeVenue::Binance { None } else { Some("pass".into()) },
                    enabled: Some(true),
                    max_risk_pct: Some(1.0),
                    max_leverage: Some(10),
                    max_notional_usd: Some(1_000.0),
                })
                .unwrap();
            let draft = |stop_loss, reduce_only| RealOrderDraft {
                connection_id: meta.id.clone(),
                symbol: "BTCUSDT".into(),
                side: RealOrderSide::Buy,
                order_type: RealOrderType::Limit,
                quantity: 0.01,
                price: Some(50_000.0),
                reference_price: None,
                leverage: Some(5),
                stop_loss,
                take_profit: None,
                reduce_only,
            };
            let err = vault.preview_order(draft(None, false), 1).unwrap_err();
            assert!(err.contains("needs a stop-loss"), "{venue:?}: {err}");
            assert!(vault.preview_order(draft(Some(49_000.0), false), 1).is_ok());
            assert!(vault.preview_order(draft(None, true), 1).is_ok());
        }
    }
}
