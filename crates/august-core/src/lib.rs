//! Pure calculations shared by the command line, the runtime and the desktop app. `policy` decides
//! how provider requests look and which addresses are allowed. `sse` reads every provider's stream.

mod excursion;

pub mod amt;
pub mod anthropic_messages;
pub mod context_window;
pub mod csv_import;
pub mod indicators;
pub mod js;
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
