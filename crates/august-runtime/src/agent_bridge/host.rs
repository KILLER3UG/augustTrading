//! How a request reaches the app window, which runs the tools.

use std::collections::HashMap;
use std::sync::Mutex as StdMutex;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

use super::config::AgentScope;

/// One request as the app window gets it. The scope comes from the config file, so an agent cannot
/// ask for more.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgeRequest {
    pub id: String,
    pub method: String,
    pub params: Value,
    pub agent: String,
    pub scope: AgentScope,
}

/// The app window's side. `send_request` hands over a request, and the window answers through
/// [`AgentBridge::respond`].
pub trait BridgeHost: Send + Sync {
    fn is_ready(&self) -> bool;
    fn send_request(&self, request: BridgeRequest);
}

/// A host backed by an unbounded channel, for a shell that pumps requests to
/// the frontend on its own task.
pub struct ChannelHost {
    tx: mpsc::UnboundedSender<BridgeRequest>,
    ready: AtomicBool,
}

impl ChannelHost {
    /// The receiver yields every forwarded request; answer each one with
    /// [`AgentBridge::respond`] using the request id.
    pub fn new() -> (Self, mpsc::UnboundedReceiver<BridgeRequest>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (
            Self {
                tx,
                ready: AtomicBool::new(false),
            },
            rx,
        )
    }

    pub fn set_ready(&self, ready: bool) {
        self.ready.store(ready, Ordering::SeqCst);
    }
}

impl BridgeHost for ChannelHost {
    fn is_ready(&self) -> bool {
        self.ready.load(Ordering::SeqCst)
    }

    fn send_request(&self, request: BridgeRequest) {
        let _ = self.tx.send(request);
    }
}

pub(super) type Pending = StdMutex<HashMap<String, oneshot::Sender<Value>>>;

pub(super) fn lock_pending(pending: &Pending) -> std::sync::MutexGuard<'_, HashMap<String, oneshot::Sender<Value>>> {
    pending.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}
