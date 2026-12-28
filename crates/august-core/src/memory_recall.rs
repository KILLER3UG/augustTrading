//! Picks the memories and past failures that go into a prompt. Twin of
//! `src/services/learning/turnRecall/`: change both. The tests replay
//! `tests/fixtures/memory_recall.json`, which `scripts/export-rust-parity-fixtures.ts` writes from
//! the TypeScript.
//!
//! - `select_pre_turn_memories` scores MEMORY.md bullets and profile memories against the coin,
//!   session and regime (default 3, at most 8), inside `<recalled_memory>`.
//! - `select_failure_episodes` does the same for declined trades and immediate stop-outs, `mfeR <
//!   0.3` and `outcomeR < 0` (default 2, at most 4), inside `<failure_warnings>`.
//!
//! Where JavaScript behaves differently:
//!
//! - Lengths and cuts count UTF-16 units. A cut inside a character gives U+FFFD here.
//! - Whitespace is JavaScript's set (`is_js_whitespace`), and word boundaries are ASCII.
//! - `localeCompare` depends on the computer's language. Here, text sorts by UTF-16 unit.
//! - `toFixed` rounds the exact binary value, halves away from zero (`js_to_fixed`).
//! - A date that JavaScript refuses becomes an empty text.

mod failures;
mod js_text;
mod matching;
mod memories;
mod memory_md;
#[cfg(test)]
mod tests;
mod types;

pub use self::failures::select_failure_episodes;
pub use self::memories::select_pre_turn_memories;
pub use self::types::{
    FailureDeclineInput, FailureEpisodeItem, FailureEpisodeKind, FailureEpisodeRecallInput,
    FailureEpisodeRecallResult, FailureStopOutInput, MemoryRecallProfileEntry, MemoryRecallSource,
    PreTurnMemoryRecallInput, PreTurnMemoryRecallResult, RecalledMemoryItem,
};
