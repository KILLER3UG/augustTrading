//! Stores exchange keys encrypted, and gives out the tokens that confirm an order. The safety
//! rules:
//!
//! - The keys are in `<appData>/exchange-vault.json`, outside the `Store`, so `store_read` and
//!   backups never see them.
//! - Secrets are encrypted by Windows (`crate::secrets`). If that fails there, nothing is saved.
//! - `list_connections` shows only masked data (`apiKeyLast4`).
//! - An order needs a token from `preview_order`, which checks the risk limits. It lasts 60
//!   seconds, and `consume_token` uses it up.

use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rand::RngCore;
use serde::{Deserialize, Serialize};

use crate::secrets::{decrypt_secret, encrypt_secret, is_encrypted};

use super::{
    ExchangeConnectionMeta, ExchangeMode, ExchangeVenue, RealOrderDraft, RealOrderPreview,
    RealOrderSide, RealOrderType, SaveExchangeConnectionInput,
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

/// The keys, decrypted. Kept only while one request is signed, and never sent to the screen.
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
    /// For tests outside Windows, where the encryption is missing.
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
        // On Windows an antivirus or indexer can hold the file for a moment, so try the rename a
        // few times.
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

    fn lock_file(&self) -> Result<MutexGuard<'_, ()>, String> {
        self.io_lock.lock().map_err(|_| "exchange vault lock poisoned".to_owned())
    }

    pub fn list_connections(&self) -> Result<Vec<ExchangeConnectionMeta>, String> {
        let _io = self.lock_file()?;
        let vault = self.read_file()?;
        Ok(vault.connections.iter().map(Self::to_meta).collect())
    }

    /// Adds a connection, or changes the one with `input.id`. A key left empty keeps the saved one.
    pub fn save_connection(
        &self,
        input: SaveExchangeConnectionInput,
    ) -> Result<ExchangeConnectionMeta, String> {
        let _io = self.lock_file()?;
        let mut vault = self.read_file()?;
        let index = input
            .id
            .as_deref()
            .and_then(|id| vault.connections.iter().position(|c| c.id == id));
        let saved = self.connection_from(&input, index.map(|i| &vault.connections[i]))?;
        let meta = Self::to_meta(&saved);
        match index {
            Some(i) => vault.connections[i] = saved,
            None => vault.connections.push(saved),
        }
        vault.version = 1;
        self.write_file(&vault)?;
        // An order previewed before the change was checked against the old limits.
        self.drop_confirmations(&meta.id);
        Ok(meta)
    }

    fn connection_from(
        &self,
        input: &SaveExchangeConnectionInput,
        previous: Option<&StoredConnection>,
    ) -> Result<StoredConnection, String> {
        let typed = |field: &Option<String>| {
            field.as_deref().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned)
        };
        let api_key = typed(&input.api_key);
        let api_secret = typed(&input.api_secret);
        let needs_passphrase = matches!(input.venue, ExchangeVenue::Bitget | ExchangeVenue::Okx);
        let passphrase =
            typed(&input.passphrase).filter(|_| needs_passphrase || previous.is_some());
        let saved_passphrase = previous.and_then(|p| p.passphrase_enc.clone()).filter(|_| needs_passphrase);

        if previous.is_none() && (api_key.is_none() || api_secret.is_none()) {
            return Err("API key and API secret are both required".into());
        }
        if needs_passphrase && passphrase.is_none() && saved_passphrase.is_none() {
            return Err(format!("{} requires an API passphrase", input.venue.label()));
        }
        let seal_or_keep = |typed: &Option<String>, saved: Option<&String>| match typed {
            Some(secret) => self.seal(secret),
            None => Ok(saved.cloned().unwrap_or_default()),
        };
        Ok(StoredConnection {
            id: previous.map_or_else(|| format!("exch-{}", random_hex(6)), |p| p.id.clone()),
            venue: input.venue,
            mode: input.mode,
            label: typed(&input.label)
                .or_else(|| previous.map(|p| p.label.clone()))
                .unwrap_or_else(|| format!("{} ({})", input.venue.label(), input.mode.label())),
            api_key_enc: seal_or_keep(&api_key, previous.map(|p| &p.api_key_enc))?,
            api_key_last4: api_key
                .as_deref()
                .map(last4)
                .or_else(|| previous.map(|p| p.api_key_last4.clone()))
                .unwrap_or_default(),
            api_secret_enc: seal_or_keep(&api_secret, previous.map(|p| &p.api_secret_enc))?,
            passphrase_enc: match passphrase {
                Some(passphrase) => Some(self.seal(&passphrase)?),
                None => saved_passphrase,
            },
            enabled: input.enabled.or(previous.map(|p| p.enabled)).unwrap_or(true),
            max_risk_pct: clamp_risk_pct(input.max_risk_pct.or(previous.map(|p| p.max_risk_pct))),
            max_leverage: clamp_leverage(input.max_leverage.or(previous.map(|p| p.max_leverage))),
            max_notional_usd: clamp_notional(
                input.max_notional_usd.or(previous.map(|p| p.max_notional_usd)),
            ),
            updated_at: now_ms(),
        })
    }

    fn drop_confirmations(&self, connection_id: &str) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.retain(|_, order| order.connection_id != connection_id);
        }
    }

    pub fn delete_connection(&self, connection_id: &str) -> Result<bool, String> {
        let _io = self.lock_file()?;
        let mut vault = self.read_file()?;
        let before = vault.connections.len();
        vault.connections.retain(|c| c.id != connection_id);
        let removed = vault.connections.len() < before;
        if removed {
            self.write_file(&vault)?;
            self.drop_confirmations(connection_id);
        }
        Ok(removed)
    }

    pub fn load_credentials(&self, connection_id: &str) -> Result<DecryptedCredentials, String> {
        let _io = self.lock_file()?;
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
            passphrase: conn.passphrase_enc.map(|sealed| self.unseal(&sealed)).transpose()?,
            enabled: conn.enabled,
            max_risk_pct: conn.max_risk_pct,
            max_leverage: conn.max_leverage,
            max_notional_usd: conn.max_notional_usd,
        })
    }

    /// Checks an order against the connection's risk limits and gives out a token that works once,
    /// for 60 seconds. No network.
    pub fn preview_order(
        &self,
        draft: RealOrderDraft,
        now: u64,
    ) -> Result<RealOrderPreview, String> {
        let creds = self.load_credentials(&draft.connection_id)?;
        let draft = RealOrderDraft {
            symbol: draft.symbol.trim().to_uppercase(),
            leverage: Some(draft.leverage.unwrap_or(1)),
            ..draft
        };
        let reference_price = check_order(&draft, &creds)?;
        let preview = RealOrderPreview {
            confirmation_token: format!("confirm-{}", random_hex(16)),
            expires_at_ms: now.saturating_add(TOKEN_TTL_MS),
            connection_id: creds.id.clone(),
            venue: creds.venue,
            mode: creds.mode,
            label: creds.label,
            symbol: draft.symbol.clone(),
            side: draft.side,
            order_type: draft.order_type,
            quantity: draft.quantity,
            price: draft.price,
            reference_price,
            estimated_notional_usd: (draft.quantity * reference_price * 100.0).round() / 100.0,
            leverage: draft.leverage.unwrap_or(1),
            stop_loss: draft.stop_loss,
            take_profit: draft.take_profit,
            reduce_only: draft.reduce_only,
        };

        let mut pending = self
            .pending
            .lock()
            .map_err(|_| "confirmation store lock poisoned".to_owned())?;
        pending.retain(|_, order| order.expires_at_ms > now);
        pending.insert(
            preview.confirmation_token.clone(),
            PendingOrderConfirmation {
                connection_id: creds.id,
                venue: creds.venue,
                mode: creds.mode,
                draft,
                reference_price,
                expires_at_ms: preview.expires_at_ms,
            },
        );
        Ok(preview)
    }

    /// The order behind a token. The token is used up, also when it has expired.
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

/// Refuses an order that is incomplete or over the limits of its connection. Returns the price the
/// checks used. A reduce-only order can only make a position smaller, so it needs no stop and has no
/// caps.
fn check_order(draft: &RealOrderDraft, creds: &DecryptedCredentials) -> Result<f64, String> {
    let is_price = |price: f64| price.is_finite() && price > 0.0;
    if !creds.enabled {
        return Err(format!("exchange connection '{}' is disabled in Settings", creds.label));
    }
    if !(4..=24).contains(&draft.symbol.len())
        || !draft.symbol.chars().all(|c| c.is_ascii_alphanumeric())
    {
        return Err("symbol must be a 4-24 character alphanumeric futures pair like BTCUSDT".into());
    }
    if !is_price(draft.quantity) {
        return Err("order quantity must be a finite positive number".into());
    }
    let price = match draft.order_type {
        RealOrderType::Limit => draft.price,
        RealOrderType::Market => draft.reference_price.or(draft.price),
    };
    let price = price.filter(|price| is_price(*price)).ok_or(
        "limit price (or reference price for market orders) must be finite and positive",
    )?;
    let notional = draft.quantity * price;
    if draft.reduce_only {
        return if is_price(notional) { Ok(price) } else { Err(NO_NOTIONAL.into()) };
    }

    let leverage = draft.leverage.unwrap_or(1);
    if leverage < 1 || leverage > creds.max_leverage {
        return Err(format!(
            "leverage {leverage}x exceeds this connection's {}x cap",
            creds.max_leverage
        ));
    }
    if !is_price(notional) {
        return Err(NO_NOTIONAL.into());
    }
    if notional > creds.max_notional_usd {
        return Err(format!(
            "estimated notional ${notional:.2} exceeds this connection's ${:.2} cap",
            creds.max_notional_usd
        ));
    }
    let Some(stop) = draft.stop_loss else {
        return Err(format!("a {} entry needs a stop-loss", creds.venue.label()));
    };
    let is_buy = matches!(draft.side, RealOrderSide::Buy);
    check_exit("stop_loss", stop, if is_buy { stop < price } else { stop > price })?;
    if let Some(target) = draft.take_profit {
        check_exit("take_profit", target, if is_buy { target > price } else { target < price })?;
    }
    Ok(price)
}

const NO_NOTIONAL: &str = "estimated order notional is not finite";

fn check_exit(name: &str, price: f64, is_right_side: bool) -> Result<(), String> {
    if !price.is_finite() || price <= 0.0 {
        return Err(format!("{name} must be finite and positive"));
    }
    if !is_right_side {
        return Err(format!("{name} sits on the wrong side of the entry price"));
    }
    Ok(())
}
