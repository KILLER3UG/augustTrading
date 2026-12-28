//! Pure calculations shared by the command line, the runtime and the desktop app. `policy` decides
//! how provider requests look and which addresses are allowed. `sse` reads every provider's stream.

mod excursion;

pub mod amt;
pub mod anthropic_messages;
pub mod csv_import;
pub mod indicators;
pub mod js;
pub mod market;
pub mod math;
pub mod policy;
pub mod replay;
pub mod signals;
pub mod smc;
pub mod sse;
