//! Commands for the calculations in `august_runtime::quant_wire`, which the command line uses too.
//! Nothing is calculated here.

use serde_json::Value;

use august_runtime::quant_wire;

/// `runSetupReplay(candles, input)`: the historical setup micro-backtest.
#[tauri::command]
pub fn quant_setup_replay(candles: Value, input: Value) -> Result<Value, String> {
    quant_wire::quant_setup_replay(candles, input)
}

/// Read an exchange export without saving anything. The journal arrives as its ids.
#[tauri::command]
pub fn quant_csv_import(text: String, existing_ids: Option<Vec<String>>) -> Value {
    quant_wire::quant_csv_import(text, existing_ids)
}

/// `resolveSignal(signal, coarse, drill, now)`: a terminal draft, or null while
/// the signal is still open.
#[tauri::command]
pub fn quant_resolve_signal(
    signal: Value,
    coarse: Value,
    drill: Option<Value>,
    now: Option<i64>,
) -> Result<Value, String> {
    quant_wire::quant_resolve_signal(signal, coarse, drill, now)
}

/// What the same stop and target distances did from every bar, or `null` when the candles are not
/// enough.
#[tauri::command]
pub fn quant_base_rate(signal: Value, candles: Value) -> Result<Value, String> {
    quant_wire::quant_base_rate(signal, candles)
}

/// `buildVolumeProfile(candles, { bins })`: the tool-grade profile, or null.
#[tauri::command]
pub fn quant_volume_profile(candles: Value, bins: Option<usize>) -> Result<Value, String> {
    quant_wire::quant_volume_profile(candles, bins)
}

/// `runAmtSnapshot(input)`: the AMT auction snapshot over fetched candles.
#[tauri::command]
pub fn quant_amt_snapshot(input: Value) -> Result<Value, String> {
    quant_wire::quant_amt_snapshot(input)
}

/// One entry point for the chart indicator set.
#[tauri::command]
pub fn quant_indicators(kind: String, input: Value) -> Result<Value, String> {
    quant_wire::quant_indicators(kind, input)
}
