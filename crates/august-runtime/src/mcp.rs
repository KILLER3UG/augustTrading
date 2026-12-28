//! The MCP client (JSON-RPC 2.0), over two transports:
//!
//! - stdio: starts the configured program without a shell, with a small environment plus the
//!   configured values. One JSON message per line. No console window on Windows.
//! - http: Streamable HTTP through [`GuardedClient`], with `Mcp-Session-Id`, a size limit and the
//!   same address rules as AI providers.
//!
//! Status rows never include headers or environment values.

mod host;
mod process;
mod server;
#[cfg(test)]
mod tests;
mod wire;

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub use self::host::McpHost;
pub use self::process::{command_is_safe, make_env, BASE_ENV_KEYS};

/// Default JSON-RPC request timeout, in milliseconds.
pub const DEFAULT_TIMEOUT_MS: u64 = 20_000;
/// Byte ceiling for one MCP response (stdio buffer or HTTP body).
pub const MAX_RESPONSE_BYTES: usize = 256 * 1024;
/// Maximum `tools/list` pages followed through `nextCursor`.
pub const MAX_TOOL_PAGES: usize = 10;
/// Protocol version offered first.
pub const PRIMARY_PROTOCOL: &str = "2025-03-26";
/// Protocol version offered when the primary one is refused.
pub const FALLBACK_PROTOCOL: &str = "2024-11-05";
/// The client name an MCP server sees during `initialize`.
pub const CLIENT_NAME: &str = "August Trading";

/// How to reach a server. Anything but `http` is stdio.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpTransport {
    /// A child process speaking JSON-RPC over stdin/stdout.
    #[default]
    Stdio,
    /// Streamable HTTP.
    Http,
}

impl McpTransport {
    /// Read the value of the config.
    pub fn from_wire(value: &str) -> Self {
        if value == "http" {
            Self::Http
        } else {
            Self::Stdio
        }
    }
}

/// The lifecycle state of one configured MCP server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum McpServerState {
    /// The transport is starting and `initialize` is in flight.
    Connecting,
    /// `initialize` and tool discovery succeeded.
    Connected,
    /// A connect attempt or the child failed.
    Error,
    /// Disconnected explicitly or because the child exited.
    Disconnected,
}

/// One MCP server configuration, the Rust counterpart of the loose JS object.
#[derive(Debug, Clone, Default)]
pub struct McpServerConfig {
    /// Stable identifier, trimmed on connect.
    pub id: String,
    /// Display name, trimmed on connect.
    pub name: String,
    /// Transport; `http` only when explicitly set.
    pub transport: McpTransport,
    /// Executable for the stdio transport.
    pub command: String,
    /// Arguments for the stdio transport.
    pub args: Vec<String>,
    /// Extra environment pairs for the stdio transport.
    pub env: BTreeMap<String, String>,
    /// Streamable HTTP endpoint.
    pub url: String,
    /// Extra request headers for the HTTP transport.
    pub headers: BTreeMap<String, String>,
}

/// The public status row for one server. It never carries a header or env value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    /// Server id.
    pub id: String,
    /// Server name.
    pub name: String,
    /// Transport.
    pub transport: McpTransport,
    /// Lifecycle state.
    pub status: McpServerState,
    /// Number of discovered tools.
    pub tool_count: usize,
    /// Negotiated protocol version, once `initialize` succeeded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<String>,
    /// Last error, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}
