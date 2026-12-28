//! The case book and the desk rules. Twin of `src/services/learning/caseBook/` and
//! `src/services/learning/deskReview/`: change both.
//!
//! The case book turns every graded call (signal, decline, scanner pick) into one `TradeCase` and
//! finds similar ones. A desk rule starts as a shadow, and later results adopt or retire it. Every
//! result comes from candles, never from a model's word. The clock and new ids are inputs.

mod desk_rules;
mod intervals;
mod recall;
mod regime;
mod similar;
mod situations;
#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};

pub use self::desk_rules::{
    desk_rule_line, desk_rules_key, grade_desk_rule, propose_desk_rule, DeskRule, DeskRuleAction,
    DeskRuleStatus, RuleProposalInput, RuleTransition, RULE_INCONCLUSIVE_MS, RULE_MIN_N,
    RULE_UNTESTED_MS, SKIP_ADOPT_UPPER, TAKE_ADOPT_LOWER,
};
pub use self::intervals::{
    mean_r_bounds, t_crit95, wilson, wilson_interval_95, wilson_with_z, Interval, MeanRBounds,
};
pub use self::recall::{
    recall_block, recall_hold_head, recall_hold_passes, record_differs_from_base,
    shrunk_record_rate, shrunk_record_rate_with_prior, MIN_BASE_CASES, RECALL_HOLD_MIN_CASES,
    RECALL_SHRINK_PRIOR,
};
pub use self::regime::{coin_of, normalise_regime};
pub use self::similar::{
    case_similarity, direction_base_rate, similar_cases, BaseRate, RecallSummary, ScoredCase,
    SimilarityWeights, DEFAULT_RECALL_LIMIT, MIN_SIMILARITY, SIMILARITY_WEIGHTS,
};
pub use self::situations::{case_in_situation, case_situation_key, situation_table, SituationRow};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CaseKind {
    Signal,
    Decline,
    Candidate,
}

impl CaseKind {
    pub fn as_str(self) -> &'static str {
        match self {
            CaseKind::Signal => "signal",
            CaseKind::Decline => "decline",
            CaseKind::Candidate => "candidate",
        }
    }
}

impl std::fmt::Display for CaseKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CaseRegime {
    Up,
    Down,
    Range,
}

impl CaseRegime {
    pub fn as_str(self) -> &'static str {
        match self {
            CaseRegime::Up => "up",
            CaseRegime::Down => "down",
            CaseRegime::Range => "range",
        }
    }
}

impl std::fmt::Display for CaseRegime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Session {
    Asia,
    London,
    NewYork,
    Late,
}

impl Session {
    pub fn as_str(self) -> &'static str {
        match self {
            Session::Asia => "Asia",
            Session::London => "London",
            Session::NewYork => "NewYork",
            Session::Late => "Late",
        }
    }
}

impl std::fmt::Display for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Long,
    Short,
}

impl Direction {
    pub fn as_str(self) -> &'static str {
        match self {
            Direction::Long => "long",
            Direction::Short => "short",
        }
    }
}

impl std::fmt::Display for Direction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The situation a call was made in. Every field is optional: an old row that
/// never stamped one is matched on what it has.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CaseSituation {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub regime: Option<CaseRegime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<Session>,
    #[serde(rename = "htfAligned", skip_serializing_if = "Option::is_none")]
    pub htf_aligned: Option<bool>,
    /// The playbook or skill the call leaned on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playbook: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conviction: Option<f64>,
}

/// One graded call, folded from any of the three stores.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TradeCase {
    pub id: String,
    pub kind: CaseKind,
    /// Base asset, upper case (BTC, not BTCUSDT) — coins compare across stores.
    pub coin: String,
    pub dir: Direction,
    /// Epoch milliseconds.
    pub at: i64,
    #[serde(default)]
    pub situation: CaseSituation,
    /// Result in R after costs, when the call had a stop and a target.
    pub r: Option<f64>,
    /// Signed % move in the called direction at the grading horizon.
    #[serde(rename = "movePct")]
    pub move_pct: Option<f64>,
    /// Did price go the called way? `None` when ungraded.
    pub worked: Option<bool>,
    /// A short human line: the thesis, the skip reason, the scanner's reason.
    pub note: String,
}

/// What the seat is about to do, matched against the past.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CaseQuery {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coin: Option<String>,
    pub dir: Direction,
    pub situation: CaseSituation,
}
