//! `exchange:*` → `exchange_*` Tauri IPC handlers.
//!
//! Every real-order execution passes through a two-phase approval flow:
//! 1. `exchange_preview_order` checks risk caps and mints a single-use 60s token.
//! 2. `exchange_execute_order` consumes that token after the trader's explicit
//!    in-app click and signs/sends the HTTPS request inside Rust.
//! No AI desk tool or MCP client has access to these commands.

use august_runtime::exchange::{
    clients, now_ms, ExchangeAccountSnapshot, ExchangeConnectionMeta, RealOrderDraft,
    RealOrderPreview, RealOrderReceipt, SaveExchangeConnectionInput,
};
use serde_json::{json, Value};

use crate::state::AppState;

#[tauri::command]
pub fn exchange_list_connections(state: tauri::State<'_, AppState>) -> Value {
    match state.exchange.list_connections() {
        Ok(connections) => json!({ "ok": true, "connections": connections }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

#[tauri::command]
pub fn exchange_save_connection(
    state: tauri::State<'_, AppState>,
    input: SaveExchangeConnectionInput,
) -> Value {
    match state.exchange.save_connection(input) {
        Ok(connection) => json!({ "ok": true, "connection": connection }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

#[tauri::command]
pub fn exchange_delete_connection(
    state: tauri::State<'_, AppState>,
    connection_id: String,
) -> Value {
    match state.exchange.delete_connection(&connection_id) {
        Ok(removed) => json!({ "ok": true, "removed": removed }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

#[tauri::command]
pub async fn exchange_test_connection(
    state: tauri::State<'_, AppState>,
    connection_id: String,
) -> Result<Value, String> {
    let creds = match state.exchange.load_credentials(&connection_id) {
        Ok(c) => c,
        Err(error) => return Ok(json!({ "ok": false, "error": error })),
    };
    Ok(match clients::fetch_account_snapshot(&creds).await {
        Ok(snapshot) => json!({ "ok": true, "snapshot": snapshot }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

#[tauri::command]
pub async fn exchange_account_snapshot(
    state: tauri::State<'_, AppState>,
    connection_id: String,
) -> Result<Value, String> {
    let creds = match state.exchange.load_credentials(&connection_id) {
        Ok(c) => c,
        Err(error) => return Ok(json!({ "ok": false, "error": error })),
    };
    Ok(match clients::fetch_account_snapshot(&creds).await {
        Ok(snapshot) => json!({ "ok": true, "snapshot": snapshot }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

#[tauri::command]
pub fn exchange_preview_order(
    state: tauri::State<'_, AppState>,
    draft: RealOrderDraft,
) -> Value {
    match state.exchange.preview_order(draft, now_ms()) {
        Ok(preview) => json!({ "ok": true, "preview": preview }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

#[tauri::command]
pub async fn exchange_execute_order(
    state: tauri::State<'_, AppState>,
    confirmation_token: String,
) -> Result<Value, String> {
    let pending = match state
        .exchange
        .consume_confirmation(&confirmation_token, now_ms())
    {
        Ok(p) => p,
        Err(error) => return Ok(json!({ "ok": false, "error": error })),
    };
    let creds = match state.exchange.load_credentials(&pending.connection_id) {
        Ok(c) => c,
        Err(error) => return Ok(json!({ "ok": false, "error": error })),
    };
    if !creds.enabled {
        return Ok(json!({ "ok": false, "error": "exchange connection was disabled before execution" }));
    }
    if creds.venue != pending.venue || creds.mode != pending.mode {
        return Ok(json!({ "ok": false, "error": "exchange connection venue or mode changed since preview — preview again" }));
    }
    if !pending.draft.reduce_only {
        let lev = pending.draft.leverage.unwrap_or(1);
        let est_notional = pending.draft.quantity * pending.reference_price;
        if lev > creds.max_leverage || !est_notional.is_finite() || est_notional > creds.max_notional_usd {
            return Ok(json!({ "ok": false, "error": "connection risk caps were lowered since preview — preview again" }));
        }
    }
    Ok(match clients::send_order(&creds, &pending.draft).await {
        Ok(receipt) => json!({ "ok": true, "receipt": receipt }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

#[tauri::command]
pub async fn exchange_cancel_order(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    symbol: String,
    order_id: String,
) -> Result<Value, String> {
    let creds = match state.exchange.load_credentials(&connection_id) {
        Ok(c) => c,
        Err(error) => return Ok(json!({ "ok": false, "error": error })),
    };
    if !creds.enabled {
        return Ok(json!({ "ok": false, "error": "exchange connection is disabled" }));
    }
    Ok(match clients::cancel_open_order(&creds, &symbol, &order_id).await {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

// Keep unused imports referenced so type signatures stay aligned with august-runtime.
#[allow(dead_code)]
type _Shapes = (
    ExchangeConnectionMeta,
    ExchangeAccountSnapshot,
    RealOrderPreview,
    RealOrderReceipt,
);
