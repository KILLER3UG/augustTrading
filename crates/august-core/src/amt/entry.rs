//! The two entry models of the backtest, and whether a trade's stop and target make sense.

use crate::market::Kline;

use super::value_area::ValueArea;

/// How far beyond the far edge of the value area, in ATR, a price is too late to follow. From there
/// on, the entry waits for a retest of the POC.
pub const POC_RETEST_ATR: f64 = 1.5;

/// Room between the sweep and the stop, in ATR.
pub const STOP_GUARD_ATR: f64 = 0.2;

/// The entry model in one direction (`1` long, `-1` short), as in `amt_full_2step_signals`, or
/// `None`.
///
/// Model 1 (sweep and reclaim) compares the anomaly bar with the value area it traded into
/// (`before`). Model 2 (POC retest) needs the anomaly bar more than 1.5 ATR beyond the far edge,
/// and the confirming bar to sweep the POC of the value area that includes the anomaly bar
/// (`after`).
pub(super) fn entry_model(
    anomaly: &Kline,
    confirm: Option<&Kline>,
    before: ValueArea,
    after: ValueArea,
    atr: f64,
    direction: i8,
) -> Option<&'static str> {
    let ValueArea { val, poc, vah } = after;
    let close = anomaly.close;
    if direction > 0 {
        if close < before.poc && anomaly.low < before.val && before.val < close {
            return Some("val_sweep_reclaimed");
        }
        let extended = close - val > POC_RETEST_ATR * atr && close >= before.poc;
        return confirm.filter(|c| extended && c.low <= poc && poc < c.close).map(|_| "poc_retest");
    }
    if close > before.poc && anomaly.high > before.vah && before.vah > close {
        return Some("vah_sweep_rejected");
    }
    let extended = vah - close > POC_RETEST_ATR * atr && close <= before.poc;
    confirm.filter(|c| extended && c.high >= poc && poc > c.close).map(|_| "poc_retest")
}

/// Whether the target (far edge of the value area) and the stop are on the right sides of the
/// entry.
pub(super) fn bracket_ok(anomaly: &Kline, confirm: &Kline, model: &str, after: ValueArea, atr: f64, direction: i8) -> bool {
    let ValueArea { val, poc, vah } = after;
    let guard = STOP_GUARD_ATR * atr;
    let retest = model == "poc_retest";
    if direction > 0 {
        let stop = if retest { poc.min(confirm.low) } else { val.min(anomaly.low) } - guard;
        vah > confirm.close && stop < confirm.close
    } else {
        let stop = if retest { poc.max(confirm.high) } else { vah.max(anomaly.high) } + guard;
        val < confirm.close && stop > confirm.close
    }
}
