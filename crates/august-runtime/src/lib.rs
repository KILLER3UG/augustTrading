//! The in-process Rust backend: the desktop shell's responsibilities as
//! ordinary library modules, so the Tauri app can embed them and tests can
//! drive them without a window.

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
