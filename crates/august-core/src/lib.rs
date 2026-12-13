//! Pure, dependency-light cores shared by the runtime and the Tauri shell.
//!
//! `policy` is the one provider-request policy (URL normalisation, SSRF and
//! loopback classification, reasoning/thinking fields). `sse` is the one
//! server-sent-events parser for every provider wire format.

pub mod policy;
pub mod sse;
