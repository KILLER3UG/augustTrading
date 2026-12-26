//! Dedicated encrypted exchange credential vault & single-use order
//! confirmation token registry.
//!
//! SECURITY INVARIANTS:
//! - Credentials are stored in `<appData>/exchange-vault.json`, OUTSIDE the
//!   generic `Store` key-value map (`store_read` and backups can NEVER read it).
//! - Secrets and passphrases are encrypted via OS DPAPI (`crate::secrets`).
//!   If OS encryption fails on Windows, saving is REFUSED (never downgraded to
//!   plaintext on disk).
//! - Public listing (`list_connections`) returns ONLY masked metadata
//!   (`apiKeyLast4`) — secrets and passphrases never cross back into the UI.
//! - Every real order must first pass `preview_order` (which enforces risk caps
//!   and mints a single-use 60-second `confirmationToken`), and `consume_token`
//!   burns it atomically so replay or unpreviewed execution is impossible.

use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rand::RngCore;
use serde::{Deserialize, Serialize};

use crate::secrets::{decrypt_secret, encrypt_secret, is_encrypted};

use super::{
    ExchangeConnectionMeta, ExchangeMode, ExchangeVenue, RealOrderDraft, RealOrderPreview,
    SaveExchangeConnectionInput,
};

const VAULT_FILE: &str = "exchange-vault.json";
const TOKEN_TTL_MS: u64 = 60_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredConnection {
    id: String,
    venue: ExchangeVenue,
    mode: ExchangeMode,
    label: String,
    api_key_enc: String,
    api_key_last4: String,
    api_secret_enc: String,
    passphrase_enc: Option<String>,
    enabled: bool,
    max_risk_pct: f64,
    max_leverage: u32,
    max_notional_usd: f64,
    updated_at: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct VaultFile {
    version: u32,
    connections: Vec<StoredConnection>,
}

/// Decrypted credentials — lives ONLY in Rust memory during one signed request.
#[derive(Clone)]
pub struct DecryptedCredentials {
    pub id: String,
    pub venue: ExchangeVenue,
    pub mode: ExchangeMode,
    pub label: String,
    pub api_key: String,
    pub api_secret: String,
    pub passphrase: Option<String>,
    pub enabled: bool,
    pub max_risk_pct: f64,
    pub max_leverage: u32,
    pub max_notional_usd: f64,
}

impl fmt::Debug for DecryptedCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DecryptedCredentials")
            .field("id", &self.id)
            .field("venue", &self.venue)
            .field("mode", &self.mode)
            .field("label", &self.label)
            .field("api_key", &"[REDACTED]")
            .field("api_secret", &"[REDACTED]")
            .field("passphrase", &self.passphrase.as_ref().map(|_| "[REDACTED]"))
            .field("enabled", &self.enabled)
            .field("max_leverage", &self.max_leverage)
            .field("max_notional_usd", &self.max_notional_usd)
            .finish()
    }
}

#[derive(Debug, Clone)]
pub struct PendingOrderConfirmation {
    pub connection_id: String,
    pub venue: ExchangeVenue,
    pub mode: ExchangeMode,
    pub draft: RealOrderDraft,
    pub reference_price: f64,
    pub expires_at_ms: u64,
}

pub struct ExchangeVault {
    path: PathBuf,
    /// Only used in non-Windows unit tests where DPAPI is unavailable.
    allow_test_plaintext: bool,
    io_lock: Mutex<()>,
    pending: Mutex<HashMap<String, PendingOrderConfirmation>>,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn clamp_risk_pct(v: Option<f64>) -> f64 {
    match v {
        Some(n) if n.is_finite() => n.clamp(0.1, 10.0),
        _ => 1.0,
    }
}

fn clamp_leverage(v: Option<u32>) -> u32 {
    v.unwrap_or(5).clamp(1, 50)
}

fn clamp_notional(v: Option<f64>) -> f64 {
    match v {
        Some(n) if n.is_finite() => n.clamp(5.0, 250_000.0),
        _ => 1_000.0,
    }
}

fn last4(raw: &str) -> String {
    let trimmed = raw.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 4 {
        trimmed.to_owned()
    } else {
        chars[chars.len() - 4..].iter().collect()
    }
}

pub(super) fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

impl ExchangeVault {
    pub fn new(app_data_dir: &Path) -> Self {
        Self {
            path: app_data_dir.join(VAULT_FILE),
            allow_test_plaintext: false,
            io_lock: Mutex::new(()),
            pending: Mutex::new(HashMap::new()),
        }
    }

    #[cfg(test)]
    pub fn new_for_test(dir: &Path) -> Self {
        Self {
            path: dir.join(VAULT_FILE),
            allow_test_plaintext: cfg!(not(windows)),
            io_lock: Mutex::new(()),
            pending: Mutex::new(HashMap::new()),
        }
    }

    fn seal(&self, plaintext: &str) -> Result<String, String> {
        match encrypt_secret(plaintext) {
            Ok(env) => Ok(env),
            Err(_) if self.allow_test_plaintext => Ok(format!("test-plain:{plaintext}")),
            Err(err) => Err(format!(
                "refusing to store exchange credential without OS encryption: {err}"
            )),
        }
    }

    fn unseal(&self, stored: &str) -> Result<String, String> {
        if let Some(plain) = stored.strip_prefix("test-plain:") {
            if self.allow_test_plaintext {
                return Ok(plain.to_owned());
            }
            return Err("refusing plaintext vault entry outside tests".into());
        }
        if !is_encrypted(stored) {
            return Err("exchange credential is not encrypted with enc:v1 envelope".into());
        }
        decrypt_secret(stored).map_err(|err| format!("could not decrypt exchange credential: {err}"))
    }

    fn read_file(&self) -> Result<VaultFile, String> {
        if !self.path.exists() {
            return Ok(VaultFile {
                version: 1,
                connections: Vec::new(),
            });
        }
        let raw = fs::read_to_string(&self.path)
            .map_err(|e| format!("failed reading exchange vault: {e}"))?;
        serde_json::from_str(&raw).map_err(|e| format!("exchange vault is corrupted: {e}"))
    }

    fn write_file(&self, file: &VaultFile) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed creating exchange vault directory: {e}"))?;
        }
        let json = serde_json::to_string_pretty(file)
            .map_err(|e| format!("failed serializing exchange vault: {e}"))?;
        let tmp = self
            .path
            .with_extension(format!("json.{}.tmp", random_hex(4)));
        let write_res = (|| -> Result<(), String> {
            let mut f = fs::File::create(&tmp)
                .map_err(|e| format!("failed creating temp vault: {e}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = f.set_permissions(fs::Permissions::from_mode(0o600));
            }
            f.write_all(json.as_bytes())
                .map_err(|e| format!("failed writing temp vault: {e}"))?;
            f.sync_all()
                .map_err(|e| format!("failed syncing temp vault: {e}"))?;
            Ok(())
        })();
        if let Err(err) = write_res {
            let _ = fs::remove_file(&tmp);
            return Err(err);
        }
        // Windows rename can fail with PermissionDenied while AV/indexer holds
        // the target briefly; retry a few short ticks before giving up.
        let mut last_err = None;
        for attempt in 0..5 {
            match fs::rename(&tmp, &self.path) {
                Ok(()) => return Ok(()),
                Err(err) => {
                    last_err = Some(err);
                    if attempt < 4 {
                        std::thread::sleep(std::time::Duration::from_millis(20 * (attempt + 1)));
                    }
                }
            }
        }
        let _ = fs::remove_file(&tmp);
        Err(format!(
            "failed committing exchange vault: {}",
            last_err.map(|e| e.to_string()).unwrap_or_default()
        ))
    }

    fn to_meta(c: &StoredConnection) -> ExchangeConnectionMeta {
        ExchangeConnectionMeta {
            id: c.id.clone(),
            venue: c.venue,
            mode: c.mode,
            label: c.label.clone(),
            api_key_last4: c.api_key_last4.clone(),
            has_passphrase: c.passphrase_enc.is_some(),
            enabled: c.enabled,
            max_risk_pct: c.max_risk_pct,
            max_leverage: c.max_leverage,
            max_notional_usd: c.max_notional_usd,
            updated_at: c.updated_at,
        }
    }

    pub fn list_connections(&self) -> Result<Vec<ExchangeConnectionMeta>, String> {
        let _io = self
            .io_lock
            .lock()
            .map_err(|_| "exchange vault lock poisoned".to_owned())?;
        let vault = self.read_file()?;
        Ok(vault.connections.iter().map(Self::to_meta).collect())
    }

    pub fn save_connection(
        &self,
        input: SaveExchangeConnectionInput,
    ) -> Result<ExchangeConnectionMeta, String> {
        let _io = self
            .io_lock
            .lock()
            .map_err(|_| "exchange vault lock poisoned".to_owned())?;
        let mut vault = self.read_file()?;
        let existing_idx = input
            .id
            .as_deref()
            .and_then(|id| vault.connections.iter().position(|c| c.id == id));

        let ts = now_ms();
        let needs_passphrase = matches!(input.venue, ExchangeVenue::Bitget | ExchangeVenue::Okx);

        let updated = if let Some(idx) = existing_idx {
            let prev = &vault.connections[idx];
            let api_key_raw = input.api_key.as_deref().map(str::trim).unwrap_or("");
            let api_secret_raw = input.api_secret.as_deref().map(str::trim).unwrap_or("");
            let passphrase_raw = input.passphrase.as_deref().map(str::trim).unwrap_or("");

            let (api_key_enc, api_key_last4) = if !api_key_raw.is_empty() {
                (self.seal(api_key_raw)?, last4(api_key_raw))
            } else {
                (prev.api_key_enc.clone(), prev.api_key_last4.clone())
            };
            let api_secret_enc = if !api_secret_raw.is_empty() {
                self.seal(api_secret_raw)?
            } else {
                prev.api_secret_enc.clone()
            };
            let passphrase_enc = if !passphrase_raw.is_empty() {
                Some(self.seal(passphrase_raw)?)
            } else if needs_passphrase {
                prev.passphrase_enc.clone()
            } else {
                None
            };
            if needs_passphrase && passphrase_enc.is_none() {
                return Err(format!("{} requires an API passphrase", input.venue.label()));
            }
            let label = input
                .label
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| prev.label.clone());
            StoredConnection {
                id: prev.id.clone(),
                venue: input.venue,
                mode: input.mode,
                label,
                api_key_enc,
                api_key_last4,
                api_secret_enc,
                passphrase_enc,
                enabled: input.enabled.unwrap_or(prev.enabled),
                max_risk_pct: clamp_risk_pct(input.max_risk_pct.or(Some(prev.max_risk_pct))),
                max_leverage: clamp_leverage(input.max_leverage.or(Some(prev.max_leverage))),
                max_notional_usd: clamp_notional(
                    input.max_notional_usd.or(Some(prev.max_notional_usd)),
                ),
                updated_at: ts,
            }
        } else {
            let api_key_raw = input.api_key.as_deref().map(str::trim).unwrap_or("");
            let api_secret_raw = input.api_secret.as_deref().map(str::trim).unwrap_or("");
            let passphrase_raw = input.passphrase.as_deref().map(str::trim).unwrap_or("");
            if api_key_raw.is_empty() || api_secret_raw.is_empty() {
                return Err("API key and API secret are both required".into());
            }
            if needs_passphrase && passphrase_raw.is_empty() {
                return Err(format!("{} requires an API passphrase", input.venue.label()));
            }
            let label = input
                .label
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{} ({})", input.venue.label(), input.mode.label()));
            StoredConnection {
                id: format!("exch-{}", random_hex(6)),
                venue: input.venue,
                mode: input.mode,
                label,
                api_key_enc: self.seal(api_key_raw)?,
                api_key_last4: last4(api_key_raw),
                api_secret_enc: self.seal(api_secret_raw)?,
                passphrase_enc: if needs_passphrase {
                    Some(self.seal(passphrase_raw)?)
                } else {
                    None
                },
                enabled: input.enabled.unwrap_or(true),
                max_risk_pct: clamp_risk_pct(input.max_risk_pct),
                max_leverage: clamp_leverage(input.max_leverage),
                max_notional_usd: clamp_notional(input.max_notional_usd),
                updated_at: ts,
            }
        };

        let meta = Self::to_meta(&updated);
        let updated_id = updated.id.clone();
        if let Some(idx) = existing_idx {
            vault.connections[idx] = updated;
        } else {
            vault.connections.push(updated);
        }
        vault.version = 1;
        self.write_file(&vault)?;
        // Invalidate any armed confirmation tokens whenever a connection is
        // edited (e.g. Demo -> Live, caps lowered, disabled).
        if existing_idx.is_some() {
            if let Ok(mut pending) = self.pending.lock() {
                pending.retain(|_, p| p.connection_id != updated_id);
            }
        }
        Ok(meta)
    }

    pub fn delete_connection(&self, connection_id: &str) -> Result<bool, String> {
        let _io = self
            .io_lock
            .lock()
            .map_err(|_| "exchange vault lock poisoned".to_owned())?;
        let mut vault = self.read_file()?;
        let before = vault.connections.len();
        vault.connections.retain(|c| c.id != connection_id);
        let removed = vault.connections.len() < before;
        if removed {
            self.write_file(&vault)?;
            if let Ok(mut pending) = self.pending.lock() {
                pending.retain(|_, p| p.connection_id != connection_id);
            }
        }
        Ok(removed)
    }

    pub fn load_credentials(&self, connection_id: &str) -> Result<DecryptedCredentials, String> {
        let _io = self
            .io_lock
            .lock()
            .map_err(|_| "exchange vault lock poisoned".to_owned())?;
        let vault = self.read_file()?;
        let conn = vault
            .connections
            .into_iter()
            .find(|c| c.id == connection_id)
            .ok_or_else(|| format!("exchange connection '{connection_id}' not found"))?;
        Ok(DecryptedCredentials {
            id: conn.id,
            venue: conn.venue,
            mode: conn.mode,
            label: conn.label,
            api_key: self.unseal(&conn.api_key_enc)?,
            api_secret: self.unseal(&conn.api_secret_enc)?,
            passphrase: match conn.passphrase_enc {
                Some(enc) => Some(self.unseal(&enc)?),
                None => None,
            },
            enabled: conn.enabled,
            max_risk_pct: conn.max_risk_pct,
            max_leverage: conn.max_leverage,
            max_notional_usd: conn.max_notional_usd,
        })
    }

    /// Validate a real order against the connection's hard risk caps and mint a
    /// single-use 60-second confirmation token. Never hits the network.
    pub fn preview_order(
        &self,
        draft: RealOrderDraft,
        now: u64,
    ) -> Result<RealOrderPreview, String> {
        let creds = self.load_credentials(&draft.connection_id)?;
        if !creds.enabled {
            return Err(format!(
                "exchange connection '{}' is disabled in Settings",
                creds.label
            ));
        }
        let symbol = draft.symbol.trim().to_uppercase();
        if symbol.len() < 4 || symbol.len() > 24 || !symbol.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err("symbol must be a 4-24 character alphanumeric futures pair like BTCUSDT".into());
        }
        if !draft.quantity.is_finite() || draft.quantity <= 0.0 {
            return Err("order quantity must be a finite positive number".into());
        }
        let ref_price = match draft.order_type {
            super::RealOrderType::Limit => draft.price.unwrap_or(0.0),
            super::RealOrderType::Market => draft.reference_price.or(draft.price).unwrap_or(0.0),
        };
        if !ref_price.is_finite() || ref_price <= 0.0 {
            return Err(
                "limit price (or reference price for market orders) must be finite and positive"
                    .into(),
            );
        }
        if matches!(draft.order_type, super::RealOrderType::Limit)
            && !draft.price.is_some_and(|p| p.is_finite() && p > 0.0)
        {
            return Err("limit orders require an explicit positive price".into());
        }
        let leverage = draft.leverage.unwrap_or(1);
        if !draft.reduce_only && (leverage < 1 || leverage > creds.max_leverage) {
            return Err(format!(
                "leverage {leverage}x exceeds this connection's {}x cap",
                creds.max_leverage
            ));
        }
        let est_notional = draft.quantity * ref_price;
        if !est_notional.is_finite() || est_notional <= 0.0 {
            return Err("estimated order notional is not finite".into());
        }
        if !draft.reduce_only && est_notional > creds.max_notional_usd {
            return Err(format!(
                "estimated notional ${est_notional:.2} exceeds this connection's ${:.2} cap",
                creds.max_notional_usd
            ));
        }
        if !draft.reduce_only {
            // Binance takes the stop as its own order, so an entry without one is unprotected.
            if creds.venue == ExchangeVenue::Binance && draft.stop_loss.is_none() {
                return Err("a Binance entry needs a stop-loss".into());
            }
            if let Some(sl) = draft.stop_loss {
                if !sl.is_finite() || sl <= 0.0 {
                    return Err("stop_loss must be finite and positive".into());
                }
                let valid = match draft.side {
                    super::RealOrderSide::Buy => sl < ref_price,
                    super::RealOrderSide::Sell => sl > ref_price,
                };
                if !valid {
                    return Err("stop_loss sits on the wrong side of the entry price".into());
                }
            }
            if let Some(tp) = draft.take_profit {
                if !tp.is_finite() || tp <= 0.0 {
                    return Err("take_profit must be finite and positive".into());
                }
                let valid = match draft.side {
                    super::RealOrderSide::Buy => tp > ref_price,
                    super::RealOrderSide::Sell => tp < ref_price,
                };
                if !valid {
                    return Err("take_profit sits on the wrong side of the entry price".into());
                }
            }
        }

        let normalized = RealOrderDraft {
            symbol: symbol.clone(),
            leverage: Some(leverage),
            ..draft
        };
        let token = format!("confirm-{}", random_hex(16));
        let expires_at = now.saturating_add(TOKEN_TTL_MS);
        let mut guard = self
            .pending
            .lock()
            .map_err(|_| "confirmation store lock poisoned".to_owned())?;
        // Prune expired tokens on every preview.
        guard.retain(|_, v| v.expires_at_ms > now);
        guard.insert(
            token.clone(),
            PendingOrderConfirmation {
                connection_id: creds.id.clone(),
                venue: creds.venue,
                mode: creds.mode,
                draft: normalized.clone(),
                reference_price: ref_price,
                expires_at_ms: expires_at,
            },
        );
        Ok(RealOrderPreview {
            confirmation_token: token,
            expires_at_ms: expires_at,
            connection_id: creds.id,
            venue: creds.venue,
            mode: creds.mode,
            label: creds.label,
            symbol,
            side: normalized.side,
            order_type: normalized.order_type,
            quantity: normalized.quantity,
            price: normalized.price,
            reference_price: ref_price,
            estimated_notional_usd: (est_notional * 100.0).round() / 100.0,
            leverage,
            stop_loss: normalized.stop_loss,
            take_profit: normalized.take_profit,
            reduce_only: normalized.reduce_only,
        })
    }

    /// Consume a confirmation token ONCE. Replay or expired tokens are rejected.
    pub fn consume_confirmation(
        &self,
        token: &str,
        now: u64,
    ) -> Result<PendingOrderConfirmation, String> {
        let mut guard = self
            .pending
            .lock()
            .map_err(|_| "confirmation store lock poisoned".to_owned())?;
        let item = guard
            .remove(token)
            .ok_or_else(|| "confirmation token is invalid or already used".to_owned())?;
        if item.expires_at_ms <= now {
            return Err("confirmation token expired — preview the order again".into());
        }
        Ok(item)
    }
}
