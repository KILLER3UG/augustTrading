//! Pure, dependency-light cores shared by the runtime and the Tauri shell.
//!
//! `policy` is the one provider-request policy (URL normalisation, SSRF and
//! loopback classification, reasoning/thinking fields). `sse` is the one
//! server-sent-events parser for every provider wire format.

mod excursion;

pub mod amt;
pub mod anthropic_messages;
pub mod context_window;
pub mod csv_import;
pub mod indicators;
pub mod learning;
pub mod market;
pub mod math;
pub mod memory_recall;
pub mod outcome_engine;
pub mod paper;
pub mod paper_execution;
pub mod policy;
pub mod replay;
pub mod signals;
pub mod smc;
pub mod sse;
pub mod ta;
pub mod tool_arg_coercion;
