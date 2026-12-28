//! The log of repairs, for the diagnostics screen.

use std::sync::Mutex;

/// One recorded coercion event.
#[derive(Debug, Clone, PartialEq)]
pub struct CoercionAuditRecord {
    pub tool: String,
    pub coercions: Vec<String>,
    pub at: f64,
}

const MAX_AUDIT_RECORDS: usize = 100;
static AUDIT_LOG: Mutex<Vec<CoercionAuditRecord>> = Mutex::new(Vec::new());

fn audit_lock() -> std::sync::MutexGuard<'static, Vec<CoercionAuditRecord>> {
    AUDIT_LOG
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Log the repairs of one call. No repairs, no entry. Keeps the last 100.
pub fn record_coercion_audit(tool: &str, coercions: &[String], now_ms: f64) {
    if coercions.is_empty() {
        return;
    }
    let mut log = audit_lock();
    log.push(CoercionAuditRecord {
        tool: tool.to_string(),
        coercions: coercions.to_vec(),
        at: now_ms,
    });
    let excess = log.len().saturating_sub(MAX_AUDIT_RECORDS);
    if excess > 0 {
        log.drain(0..excess);
    }
}

/// A snapshot of the process-wide audit log.
pub fn coercion_audit_log() -> Vec<CoercionAuditRecord> {
    audit_lock().clone()
}

/// Clear the audit log (the TS `resetCoercionAuditForTests`).
pub fn reset_coercion_audit_for_tests() {
    audit_lock().clear();
}
