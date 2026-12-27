//! The app's backend as plain modules: the Tauri app embeds them, and tests run them without a
//! window.

pub mod agent_bridge;
pub mod cli_provider;
mod client_files;
pub mod exchange;
pub mod market_fetch;
pub mod mcp;
pub mod migration;
pub mod net;
pub mod provider;
pub mod quant_wire;
pub mod secrets;
pub mod store;
