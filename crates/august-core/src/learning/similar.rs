//! Finds past cases like the one at hand, and how often that direction works at all.

use std::collections::BTreeMap;

use crate::math::js_round;

use super::{CaseKind, CaseQuery, Direction, TradeCase};
use super::regime::coin_of;

/// Points per matching field. The coin and the playbook count most. The direction must match, so it
/// has no points.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SimilarityWeights {
    pub coin: i32,
    pub playbook: i32,
    pub regime: i32,
    pub htf_aligned: i32,
    pub session: i32,
}

pub const SIMILARITY_WEIGHTS: SimilarityWeights = SimilarityWeights {
    coin: 3,
    playbook: 3,
    regime: 2,
    htf_aligned: 1,
    session: 1,
};

/// A case must agree on at least this much to count as "been here before".
pub const MIN_SIMILARITY: i32 = 3;

/// The default cap on matched cases.
pub const DEFAULT_RECALL_LIMIT: usize = 30;

/// Score one past case against the query. A different direction scores `-1`:
/// it is excluded, never merely penalised.
pub fn case_similarity(c: &TradeCase, q: &CaseQuery) -> i32 {
    if c.dir != q.dir {
        return -1;
    }
    let w = SIMILARITY_WEIGHTS;
    let mut s = 0;
    if let Some(coin) = q.coin.as_deref().filter(|coin| !coin.is_empty()) {
        if c.coin == coin_of(coin) {
            s += w.coin;
        }
    }
    let a = &c.situation;
    let b = &q.situation;
    if let (Some(ap), Some(bp)) = (
        a.playbook.as_deref().filter(|p| !p.is_empty()),
        b.playbook.as_deref().filter(|p| !p.is_empty()),
    ) {
        if ap == bp {
            s += w.playbook;
        }
    }
    if let (Some(ar), Some(br)) = (a.regime, b.regime) {
        if ar == br {
            s += w.regime;
        }
    }
    if let (Some(ah), Some(bh)) = (a.htf_aligned, b.htf_aligned) {
        if ah == bh {
            s += w.htf_aligned;
        }
    }
    if let (Some(as_), Some(bs)) = (a.session, b.session) {
        if as_ == bs {
            s += w.session;
        }
    }
    s
}

/// A hit count over a denominator.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BaseRate {
    pub worked: usize,
    pub n: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScoredCase {
    pub case: TradeCase,
    pub similarity: i32,
}

/// The recall summary the seat reads before it commits.
#[derive(Debug, Clone, PartialEq)]
pub struct RecallSummary {
    pub n: usize,
    /// How many of the matched cases went the called way.
    pub worked: usize,
    /// Mean R over the cases that carry one (signals, bracketed skips).
    pub avg_r: Option<f64>,
    /// Mean signed move % over the cases that carry one.
    pub avg_move_pct: Option<f64>,
    pub by_kind: BTreeMap<CaseKind, usize>,
    /// The most similar cases, best match first.
    pub top: Vec<ScoredCase>,
    /// Every graded case in this direction: the rate the record is judged
    /// against.
    pub base: BaseRate,
}

/// `Math.round(x * 100) / 100` from the TypeScript.
fn js_round2(x: f64) -> f64 {
    js_round(x * 100.0) / 100.0
}

pub(super) fn mean_of(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let sum: f64 = values.iter().copied().sum();
    Some(js_round2(sum / values.len() as f64))
}

/// Every graded case in this direction: the rate the seat would guess without
/// any similarity at all.
pub fn direction_base_rate(cases: &[TradeCase], dir: Direction) -> BaseRate {
    let same = cases
        .iter()
        .filter(|c| c.dir == dir && c.worked.is_some());
    let n = same.clone().count();
    let worked = same.filter(|c| c.worked == Some(true)).count();
    BaseRate { worked, n }
}

/// Past cases like the query, summed up. For a declined case, `worked` means the skipped trade
/// would have worked.
pub fn similar_cases(cases: &[TradeCase], q: &CaseQuery, limit: usize) -> RecallSummary {
    let mut matched: Vec<ScoredCase> = cases
        .iter()
        .map(|c| ScoredCase {
            similarity: case_similarity(c, q),
            case: c.clone(),
        })
        .filter(|c| c.similarity >= MIN_SIMILARITY)
        .collect();
    matched.sort_by(|a, b| {
        b.similarity
            .cmp(&a.similarity)
            .then_with(|| b.case.at.cmp(&a.case.at))
    });
    matched.truncate(limit);

    let mut by_kind: BTreeMap<CaseKind, usize> = BTreeMap::new();
    by_kind.insert(CaseKind::Signal, 0);
    by_kind.insert(CaseKind::Decline, 0);
    by_kind.insert(CaseKind::Candidate, 0);
    for c in &matched {
        *by_kind.entry(c.case.kind).or_insert(0) += 1;
    }

    let worked = matched
        .iter()
        .filter(|c| c.case.worked == Some(true))
        .count();
    let rs: Vec<f64> = matched.iter().filter_map(|c| c.case.r).collect();
    let moves: Vec<f64> = matched.iter().filter_map(|c| c.case.move_pct).collect();
    let top: Vec<ScoredCase> = matched.iter().take(3).cloned().collect();

    RecallSummary {
        n: matched.len(),
        worked,
        avg_r: mean_of(&rs),
        avg_move_pct: mean_of(&moves),
        by_kind,
        top,
        base: direction_base_rate(cases, q.dir),
    }
}
