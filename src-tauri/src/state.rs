//! The one shared state every command handler borrows through `tauri::State`.

use std::sync::Arc;

use august_runtime::agent_bridge::{AgentBridge, ChannelHost};
use august_runtime::exchange::ExchangeVault;
use august_runtime::mcp::McpHost;
use august_runtime::provider::CancellationRegistry;
use august_runtime::store::Store;

/// The shell's shared services. One instance per app, managed in `run`.
pub struct AppState {
    /// Desktop store rooted in the app data directory (`<appData>/store`).
    pub store: Store,
    /// Cancellation tokens for provider chats and local-model pulls in flight.
    pub cancellations: CancellationRegistry,
    /// Outbound MCP servers (sockets and child processes).
    pub mcp: McpHost,
    /// Token-gated loopback endpoint for external agents.
    pub agent_bridge: Arc<AgentBridge>,
    /// The desk side of the bridge: requests are forwarded to the webview and
    /// answered through `agent_bridge_response`.
    pub channel_host: Arc<ChannelHost>,
    /// Encrypted exchange API key vault & single-use order confirmation store.
    pub exchange: ExchangeVault,
}
