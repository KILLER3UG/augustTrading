//! August's desk for agents, natively: the `august-cli` and `august-mcp`
//! binaries share this library.
//!
//! * [`discovery`] finds the live bridge (`agent-bridge.json`) and the store.
//! * [`rpc`] talks to the running desk over loopback HTTP (`POST /rpc`).
//! * [`offline`] runs the quant cores and read-only store reads with the app
//!   CLOSED, and refuses every key that could hold a credential.
//! * [`mcp`] is the MCP stdio server (JSON-RPC 2.0, newline-delimited).
//!
//! What an agent may do on the live desk is the trader's scope, enforced by
//! the bridge inside the app; nothing here widens it.

pub mod amt_snapshot;
pub mod csmf_gate;
pub mod discovery;
pub mod headless;
pub mod http;
pub mod mcp;
pub mod offline;
pub mod rpc;
pub mod workflows;

/// Desk calls one gather keeps open at once. The desk refuses past
/// `agent_bridge.rs` › `MAX_IN_FLIGHT`, a cap every connected agent shares.
pub const DESK_WORKERS: usize = 6;

/// Run `f` over `items` on up to `workers` threads, answers in item order.
/// `None` where `f` panicked.
pub fn par_map<T: Sync, R: Send + Sync>(items: &[T], workers: usize, f: impl Fn(&T) -> R + Sync) -> Vec<Option<R>> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let next = AtomicUsize::new(0);
    let done: Vec<std::sync::OnceLock<R>> = items.iter().map(|_| std::sync::OnceLock::new()).collect();
    std::thread::scope(|scope| {
        let pool: Vec<_> = (0..workers.min(items.len()))
            .map(|_| {
                scope.spawn(|| {
                    while let Some(i) = Some(next.fetch_add(1, Ordering::Relaxed)).filter(|i| *i < items.len()) {
                        let _ = done[i].set(f(&items[i]));
                    }
                })
            })
            .collect();
        // Joined here so that a panic stays in its own slot.
        pool.into_iter().for_each(|worker| drop(worker.join()));
    });
    done.into_iter().map(std::sync::OnceLock::into_inner).collect()
}
