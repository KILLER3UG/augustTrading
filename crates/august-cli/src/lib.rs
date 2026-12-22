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
pub mod http;
pub mod mcp;
pub mod offline;
pub mod rpc;
pub mod workflows;
