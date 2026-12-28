//! What goes in and what comes out.

use serde::{Deserialize, Serialize};

/// One profile memory. A field that is absent or null reads as empty.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MemoryRecallProfileEntry {
    pub slug: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub body: Option<String>,
    pub updated_at: Option<String>,
    pub sensitive: Option<bool>,
    pub aliases: Option<Vec<String>>,
    pub deleted_at: Option<String>,
    pub invalidated_at: Option<String>,
}

/// `selectPreTurnMemories`'s input.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PreTurnMemoryRecallInput {
    pub symbol: Option<String>,
    pub session: Option<String>,
    pub regime: Option<String>,
    pub memory_md: Option<String>,
    pub profile_entries: Option<Vec<MemoryRecallProfileEntry>>,
    /// JS number: fractional and negative values are kept until the clamp,
    /// and `Array.slice` later truncates it.
    pub max_items: Option<f64>,
}

/// Where a recalled note came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryRecallSource {
    MemoryMd,
    Profile,
}

/// One recalled note.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecalledMemoryItem {
    pub id: String,
    pub source: MemoryRecallSource,
    pub score: i64,
    pub matched_terms: Vec<String>,
    pub text: String,
    pub updated_at: String,
}

/// `selectPreTurnMemories`'s result.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreTurnMemoryRecallResult {
    pub items: Vec<RecalledMemoryItem>,
    pub prompt_tail_block: String,
}

/// One rejected proposal.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FailureDeclineInput {
    pub id: Option<String>,
    pub symbol: Option<String>,
    pub direction: Option<String>,
    pub reason: Option<String>,
    pub regime: Option<String>,
    pub session: Option<String>,
    pub created_at: Option<String>,
}

/// One position stopped out almost immediately.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FailureStopOutInput {
    pub id: Option<String>,
    pub symbol: String,
    pub direction: Option<String>,
    pub outcome_r: Option<f64>,
    pub mfe_r: Option<f64>,
    pub regime: Option<String>,
    pub session: Option<String>,
    pub closed_at_ms: Option<f64>,
    pub playbook: Option<String>,
}

/// `selectFailureEpisodes`'s input. List elements may be null, which the TS
/// skips through `d?.reason` / `!s`.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FailureEpisodeRecallInput {
    pub symbol: Option<String>,
    pub session: Option<String>,
    pub regime: Option<String>,
    pub declines: Option<Vec<Option<FailureDeclineInput>>>,
    pub immediate_stop_outs: Option<Vec<Option<FailureStopOutInput>>>,
    pub max_items: Option<f64>,
}

/// What kind of failure an episode records.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureEpisodeKind {
    Decline,
    ImmediateStopOut,
}

/// One recalled failure warning.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailureEpisodeItem {
    pub id: String,
    pub kind: FailureEpisodeKind,
    pub score: i64,
    pub matched_terms: Vec<String>,
    pub text: String,
    pub at: String,
}

/// `selectFailureEpisodes`'s result.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailureEpisodeRecallResult {
    pub items: Vec<FailureEpisodeItem>,
    pub prompt_tail_block: String,
}
