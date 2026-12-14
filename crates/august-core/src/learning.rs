//! Port of the pure learning core: `src/services/learning/caseBook.ts` and
//! `src/services/learning/deskRules.ts`.
//!
//! `caseBook` folds every graded call (signal, decline, scanner pick) into one
//! `TradeCase` record and reads it back for recall and review. `deskRules`
//! stages situation rules as shadows and lets the forward evidence adopt or
//! retire them. Everything here is pure: the stores that own the rows stay in
//! the TypeScript layer, and the clock and generated ids are parameters so the
//! caller decides them.
//!
//! The one thing this module never does is grade a case from a model's word:
//! every `worked`/`r` value arrives already resolved over candles.

use std::collections::{BTreeMap, HashMap};

use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};

// ── vocabulary ───────────────────────────────────────────────────────────────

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

// ── folding helpers ──────────────────────────────────────────────────────────

static UP_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\b(bull|up|uptrend|trending[-_ ]?up|markup)\b").expect("up regime regex")
});
static DOWN_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\b(bear|down|downtrend|trending[-_ ]?down|markdown)\b").expect("down regime regex")
});
static RANGE_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\b(neutral|range|ranging|chop|choppy|sideways|balance)\b").expect("range regime regex")
});

/// Fold every regime vocabulary in the app onto three words: trendBias
/// (bull/bear/neutral), the screener (up/down/range) and free-text regimes.
/// A non-string or blank input has no regime.
pub fn normalise_regime(raw: &str) -> Option<CaseRegime> {
    if raw.trim().is_empty() {
        return None;
    }
    let s = raw.to_lowercase();
    if UP_RE.is_match(&s) {
        return Some(CaseRegime::Up);
    }
    if DOWN_RE.is_match(&s) {
        return Some(CaseRegime::Down);
    }
    if RANGE_RE.is_match(&s) {
        return Some(CaseRegime::Range);
    }
    None
}

fn strip_contract_suffix(s: &str) -> String {
    for suffix in ["USDT", "USDC", "USD", "PERP", "SWAP"] {
        if let Some(head) = s.strip_suffix(suffix) {
            let head = head.strip_suffix(&['-', '_', '/'][..]).unwrap_or(head);
            return head.to_string();
        }
    }
    s.to_string()
}

/// Base asset from any symbol shape: `ETH-USDT-SWAP` → `ETH`. An input that
/// folds to nothing keeps its upper-cased form.
pub fn coin_of(symbol: &str) -> String {
    let mut s = symbol.to_uppercase();
    s = s.trim().to_string();
    loop {
        let prev = s.clone();
        s = strip_contract_suffix(&s);
        if s == prev {
            break;
        }
    }
    let cleaned: String = s
        .chars()
        .filter(|c| !matches!(c, '-' | '_' | '/'))
        .collect();
    if cleaned.is_empty() {
        symbol.to_uppercase()
    } else {
        cleaned
    }
}

// ── similarity and recall ───────────────────────────────────────────────────

/// Points per agreeing field. Direction is a hard filter, not a point. The
/// coin and the playbook weigh most: "this coin" and "this setup" are the two
/// things a trader actually remembers.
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

/// `Math.round(x * 100) / 100` from the TypeScript: `Math.round` is
/// `floor(x + 0.5)`, which differs from Rust's `round` on negative halves.
fn js_round(x: f64) -> f64 {
    if x.is_finite() {
        (x + 0.5).floor()
    } else {
        x
    }
}

fn js_round2(x: f64) -> f64 {
    js_round(x * 100.0) / 100.0
}

fn mean_of(values: &[f64]) -> Option<f64> {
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

/// Past cases similar to the query, summarised. A declined case's `worked`
/// means the SKIPPED trade would have worked, which is the right sign for
/// recall about taking this trade.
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

// ── confidence intervals ────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Interval {
    pub lower: f64,
    pub upper: f64,
}

/// Wilson score interval (95%) for `k` successes in `n` trials, `z = 1.96`.
pub fn wilson(k: usize, n: usize) -> Interval {
    wilson_with_z(k, n, 1.96)
}

/// Wilson score interval with an explicit z.
pub fn wilson_with_z(k: usize, n: usize, z: f64) -> Interval {
    if n == 0 {
        return Interval {
            lower: 0.0,
            upper: 1.0,
        };
    }
    let p = k as f64 / n as f64;
    let z2 = z * z;
    let denom = 1.0 + z2 / n as f64;
    let centre = (p + z2 / (2.0 * n as f64)) / denom;
    let half = (z * (p * (1.0 - p) / n as f64 + z2 / (4.0 * n as f64 * n as f64)).sqrt()) / denom;
    Interval {
        lower: (centre - half).max(0.0),
        upper: (centre + half).min(1.0),
    }
}

/// `wilsonInterval95` from `signalAccuracy.ts`: the z it uses is the exact
/// normal quantile, and an impossible input returns `None` instead of a bar.
pub fn wilson_interval_95(wins: usize, n: usize) -> Option<Interval> {
    if n == 0 || wins > n {
        return None;
    }
    let z = 1.959_963_984_540_054_f64;
    let p = wins as f64 / n as f64;
    let denom = 1.0 + (z * z) / n as f64;
    let centre = (p + (z * z) / (2.0 * n as f64)) / denom;
    let half = (z * ((p * (1.0 - p)) / n as f64 + (z * z) / (4.0 * n as f64 * n as f64)).sqrt())
        / denom;
    Some(Interval {
        lower: (centre - half).max(0.0),
        upper: (centre + half).min(1.0),
    })
}

/// Two-sided 95% Student-t critical values, df 1..=30.
const T95: [f64; 30] = [
    12.71, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16,
    2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056,
    2.052, 2.048, 2.045, 2.042,
];

/// Two-sided 95% Student-t critical value: small samples get wider bounds.
pub fn t_crit95(df: usize) -> f64 {
    if (1..=30).contains(&df) {
        T95[df - 1]
    } else {
        1.96
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MeanRBounds {
    pub mean: f64,
    pub lower: f64,
    pub upper: f64,
}

/// 95% interval of a mean R. Fewer than two cases have no spread to measure,
/// so the bounds are infinite.
pub fn mean_r_bounds(rs: &[f64]) -> MeanRBounds {
    let k = rs.len();
    let mean = if k > 0 {
        rs.iter().copied().sum::<f64>() / k as f64
    } else {
        0.0
    };
    if k < 2 {
        return MeanRBounds {
            mean,
            lower: f64::NEG_INFINITY,
            upper: f64::INFINITY,
        };
    }
    let sd = (rs
        .iter()
        .map(|x| (x - mean) * (x - mean))
        .sum::<f64>()
        / (k - 1) as f64)
        .sqrt();
    let half = t_crit95(k - 1) * sd / (k as f64).sqrt();
    MeanRBounds {
        mean,
        lower: mean - half,
        upper: mean + half,
    }
}

// ── recall judgement ────────────────────────────────────────────────────────

/// Fewer graded calls than this in a direction and there is no base rate worth
/// quoting.
pub const MIN_BASE_CASES: usize = 5;

/// Past similar calls needed before a commit is held for recall.
pub const RECALL_HOLD_MIN_CASES: usize = 6;

/// The prior weight that pulls a small bucket toward the base rate.
pub const RECALL_SHRINK_PRIOR: f64 = 10.0;

/// Does the similar-case record say something the base rate does not? True
/// when the 95% Wilson interval of the record's hit rate excludes the
/// direction's base rate.
pub fn record_differs_from_base(s: BaseRate, base: BaseRate) -> bool {
    if s.n == 0 || base.n == 0 {
        return false;
    }
    let Some(ci) = wilson_interval_95(s.worked, s.n) else {
        return false;
    };
    let p = base.worked as f64 / base.n as f64;
    p < ci.lower || p > ci.upper
}

/// The similar cases' hit rate shrunk toward the direction's base rate:
/// `(k + m·base) / (n + m)`. Three cases cannot move it far; thirty can.
/// Laplace-smoothed base, so an empty book reads 0.5.
pub fn shrunk_record_rate(s: BaseRate, base: BaseRate) -> f64 {
    shrunk_record_rate_with_prior(s, base, RECALL_SHRINK_PRIOR)
}

/// `shrunk_record_rate` with an explicit prior weight.
pub fn shrunk_record_rate_with_prior(s: BaseRate, base: BaseRate, prior: f64) -> f64 {
    let p = (base.worked as f64 + 1.0) / (base.n as f64 + 2.0);
    (s.worked as f64 + prior * p) / (s.n as f64 + prior)
}

/// Does this record earn a hold round? Only when the bucket clears the floor
/// AND its interval actually excludes the base rate.
pub fn recall_hold_passes(s: &RecallSummary) -> bool {
    if s.n < RECALL_HOLD_MIN_CASES {
        return false;
    }
    if s.base.n < MIN_BASE_CASES {
        return false;
    }
    record_differs_from_base(
        BaseRate {
            worked: s.worked,
            n: s.n,
        },
        s.base,
    )
}

/// The first line of a recall hold, shared by the desk and the benchmark.
pub fn recall_hold_head(action: &str) -> String {
    format!(
        "HELD — {action} was NOT executed yet. Read your graded record for this situation first:"
    )
}

fn describe_situation(q: &CaseQuery) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(coin) = q.coin.as_deref().filter(|coin| !coin.is_empty()) {
        parts.push(coin_of(coin));
    }
    parts.push(q.dir.to_string());
    if let Some(regime) = q.situation.regime {
        parts.push(format!("{regime} regime"));
    }
    if let Some(session) = q.situation.session {
        parts.push(format!("{session} session"));
    }
    if let Some(playbook) = q.situation.playbook.as_deref().filter(|p| !p.is_empty()) {
        parts.push(format!("playbook {playbook}"));
    }
    parts.join(", ")
}

/// `Number.prototype.toString` for the values this module prints: negative
/// zero reads as `0`.
fn js_num(x: f64) -> String {
    if x == 0.0 {
        "0".to_string()
    } else {
        format!("{x}")
    }
}

fn signed(x: f64) -> String {
    format!("{}{}", if x >= 0.0 { "+" } else { "" }, js_num(x))
}

/// Epoch milliseconds → the `YYYY-MM-DD` slice of `toISOString()`.
fn iso_date(epoch_ms: i64) -> String {
    let days = epoch_ms.div_euclid(86_400_000);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year > 9999 {
        format!("+{year:06}")
    } else {
        format!("-{:06}", -year)
    };
    format!("{year}-{m:02}-{d:02}")
}

fn base_line(q: &CaseQuery, s: &RecallSummary) -> String {
    let base = s.base;
    if base.n < MIN_BASE_CASES {
        return String::new();
    }
    let pct = js_round((base.worked as f64 / base.n as f64) * 100.0);
    let head = format!(
        " Base rate: {}/{} ({}%) of all your graded {} calls went the called way.",
        base.worked,
        base.n,
        js_num(pct),
        q.dir
    );
    if record_differs_from_base(
        BaseRate {
            worked: s.worked,
            n: s.n,
        },
        base,
    ) {
        head
    } else {
        format!("{head} This record is within noise of that, so it is not evidence either way.")
    }
}

/// The block the seat reads before it commits: plain numbers, the closest
/// three cases by name, and no instruction beyond "weigh this".
pub fn recall_block(q: &CaseQuery, s: &RecallSummary) -> String {
    let situation = describe_situation(q);
    if s.n == 0 {
        return format!(
            "No graded past calls match {situation} yet — this one starts the record."
        );
    }
    let mut parts: Vec<String> = vec![format!(
        "Your graded record for calls like this ({situation}): {} similar case(s), {} went the called way",
        s.n, s.worked
    )];
    if let Some(avg_r) = s.avg_r {
        parts.push(format!("average {}R where a bracket existed", signed(avg_r)));
    }
    if let Some(avg_move) = s.avg_move_pct {
        parts.push(format!("average {}% move where none did", signed(avg_move)));
    }
    let kinds = [CaseKind::Signal, CaseKind::Decline, CaseKind::Candidate]
        .iter()
        .filter_map(|kind| {
            let n = *s.by_kind.get(kind).unwrap_or(&0);
            (n > 0).then(|| format!("{n} {kind}{}", if n == 1 { "" } else { "s" }))
        })
        .collect::<Vec<_>>()
        .join(", ");
    let closest = s
        .top
        .iter()
        .map(|c| {
            let c = &c.case;
            let res = match (c.r, c.move_pct) {
                (Some(r), _) => format!("{}R", fixed2(r)),
                (None, Some(move_pct)) => format!("{}%", signed(move_pct)),
                _ => "ungraded".to_string(),
            };
            format!(
                "- {} {} {} {}: {} — {}",
                iso_date(c.at),
                c.kind,
                c.coin,
                c.dir,
                res,
                c.note
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "{} ({kinds}).{}\nClosest:\n{closest}",
        parts.join("; "),
        base_line(q, s)
    )
}

/// `toFixed(2)` with the sign the TypeScript prints.
fn fixed2(x: f64) -> String {
    let x = if x == 0.0 { 0.0 } else { x };
    format!("{}{:.2}", if x >= 0.0 { "+" } else { "" }, x)
}

// ── review tables ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SituationRow {
    pub key: String,
    pub n: usize,
    pub worked: usize,
    pub avg_r: Option<f64>,
    pub avg_move_pct: Option<f64>,
}

/// The ONE situation key: `dir · regime · session[ · playbook]`.
pub fn case_situation_key(c: &TradeCase) -> String {
    let mut parts = vec![
        c.dir.to_string(),
        c.situation
            .regime
            .map(|r| r.to_string())
            .unwrap_or_else(|| "regime?".to_string()),
        c.situation
            .session
            .map(|s| s.to_string())
            .unwrap_or_else(|| "session?".to_string()),
    ];
    if let Some(playbook) = c.situation.playbook.as_deref().filter(|p| !p.is_empty()) {
        parts.push(playbook.to_string());
    }
    parts.join(" · ")
}

/// A case falls under a situation key when the key is its own, or the key is
/// its own minus the playbook.
pub fn case_in_situation(c: &TradeCase, key: &str) -> bool {
    let own = case_situation_key(c);
    own == key || own.starts_with(&format!("{key} · "))
}

/// Graded cases grouped by direction × regime × session (and playbook when
/// set). Rows under `min_n` are dropped: two cases are an anecdote.
pub fn situation_table(cases: &[TradeCase], min_n: usize) -> Vec<SituationRow> {
    let mut order: Vec<String> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut groups: Vec<Vec<&TradeCase>> = Vec::new();
    for c in cases {
        let key = case_situation_key(c);
        let slot = *index.entry(key.clone()).or_insert_with(|| {
            order.push(key);
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[slot].push(c);
    }
    let mut rows: Vec<SituationRow> = order
        .into_iter()
        .zip(groups)
        .map(|(key, list)| {
            let rs: Vec<f64> = list.iter().filter_map(|c| c.r).collect();
            let moves: Vec<f64> = list.iter().filter_map(|c| c.move_pct).collect();
            SituationRow {
                key,
                n: list.len(),
                worked: list.iter().filter(|c| c.worked == Some(true)).count(),
                avg_r: mean_of(&rs),
                avg_move_pct: mean_of(&moves),
            }
        })
        .filter(|row| row.n >= min_n)
        .collect();
    rows.sort_by_key(|row| std::cmp::Reverse(row.n));
    rows
}

// ── desk rules ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeskRuleAction {
    Skip,
    Take,
}

impl DeskRuleAction {
    pub fn as_str(self) -> &'static str {
        match self {
            DeskRuleAction::Skip => "skip",
            DeskRuleAction::Take => "take",
        }
    }
}

impl std::fmt::Display for DeskRuleAction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeskRuleStatus {
    Shadow,
    Adopted,
    Retired,
}

impl DeskRuleStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            DeskRuleStatus::Shadow => "shadow",
            DeskRuleStatus::Adopted => "adopted",
            DeskRuleStatus::Retired => "retired",
        }
    }
}

impl std::fmt::Display for DeskRuleStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A rule the desk wrote for itself, shadow-tested on the tape.
#[derive(Debug, Clone, PartialEq)]
pub struct DeskRule {
    pub id: String,
    /// A caseBook situation key.
    pub situation: String,
    pub action: DeskRuleAction,
    pub why: String,
    pub created_at: i64,
    pub status: DeskRuleStatus,
    pub adopted_at: Option<i64>,
    pub retired_at: Option<i64>,
    pub retired_reason: Option<String>,
    /// Forward evidence at the last grading: cases after `created_at`.
    pub n: usize,
    pub worked: usize,
    /// Post-adoption evidence: cases after `adopted_at`.
    pub post_n: Option<usize>,
    pub post_worked: Option<usize>,
    /// Mean R of the forward cases that carry one, when any do.
    pub avg_r: Option<f64>,
}

pub const RULE_MIN_N: usize = 8;
pub const SKIP_ADOPT_UPPER: f64 = 0.45;
pub const TAKE_ADOPT_LOWER: f64 = 0.55;
pub const RULE_UNTESTED_MS: i64 = 30 * 86_400_000;
pub const RULE_INCONCLUSIVE_MS: i64 = 60 * 86_400_000;
const LIVE_CAP: usize = 12;

pub fn desk_rules_key(user: &str) -> String {
    let user = user.trim();
    format!("desk_rules_v1:{}", if user.is_empty() { "default" } else { user })
}

#[derive(Debug, Clone, PartialEq)]
pub struct RuleTransition {
    pub rule: DeskRule,
    pub from: DeskRuleStatus,
    pub to: DeskRuleStatus,
    pub reason: String,
}

struct Tally {
    n: usize,
    worked: usize,
    rs: Vec<f64>,
}

fn tally(cases: &[TradeCase], situation: &str, after: i64) -> Tally {
    let mut n = 0;
    let mut worked = 0;
    let mut rs = Vec::new();
    for c in cases {
        if c.at <= after || c.worked.is_none() || !case_in_situation(c, situation) {
            continue;
        }
        n += 1;
        if c.worked == Some(true) {
            worked += 1;
        }
        if let Some(r) = c.r {
            if r.is_finite() {
                rs.push(r);
            }
        }
    }
    Tally { n, worked, rs }
}

struct Judgement {
    supports: bool,
    refutes: bool,
    ev: String,
}

/// What the evidence says about a skip or take rule: supports, refutes, or
/// neither. Expectancy when `RULE_MIN_N`+ cases carry an R; hit rate otherwise.
fn judge(t: &Tally, action: DeskRuleAction) -> Option<Judgement> {
    if t.rs.len() >= RULE_MIN_N {
        let b = mean_r_bounds(&t.rs);
        let ev = format!(
            "avg {}R over {} (95% {:.2} to {:.2})",
            fixed2(b.mean),
            t.rs.len(),
            b.lower,
            b.upper
        );
        let (supports, refutes) = match action {
            DeskRuleAction::Skip => (b.upper < 0.0, b.lower > 0.0),
            DeskRuleAction::Take => (b.lower > 0.0, b.upper < 0.0),
        };
        return Some(Judgement {
            supports,
            refutes,
            ev,
        });
    }
    if t.n >= RULE_MIN_N {
        let w = wilson(t.worked, t.n);
        let ev = format!("{}/{} worked", t.worked, t.n);
        let (supports, refutes) = match action {
            DeskRuleAction::Skip => (w.upper < SKIP_ADOPT_UPPER, w.lower > 0.5),
            DeskRuleAction::Take => (w.lower > TAKE_ADOPT_LOWER, w.upper < 0.5),
        };
        return Some(Judgement {
            supports,
            refutes,
            ev,
        });
    }
    None
}

fn retire(
    rule: &DeskRule,
    next: DeskRule,
    now: i64,
    reason: String,
) -> (DeskRule, Option<RuleTransition>) {
    let out = DeskRule {
        status: DeskRuleStatus::Retired,
        retired_at: Some(now),
        retired_reason: Some(reason.clone()),
        ..next
    };
    let transition = RuleTransition {
        rule: out.clone(),
        from: rule.status,
        to: DeskRuleStatus::Retired,
        reason,
    };
    (out, Some(transition))
}

/// Grade one rule against the case book. Pure: returns the updated rule and
/// the transition (if any) without writing. `now` is the injected clock.
pub fn grade_desk_rule(
    rule: &DeskRule,
    cases: &[TradeCase],
    now: i64,
) -> (DeskRule, Option<RuleTransition>) {
    if rule.status == DeskRuleStatus::Retired {
        return (rule.clone(), None);
    }
    let fwd = tally(cases, &rule.situation, rule.created_at);
    let avg_r = if fwd.rs.is_empty() {
        None
    } else {
        Some(fwd.rs.iter().copied().sum::<f64>() / fwd.rs.len() as f64)
    };
    let mut next = DeskRule {
        n: fwd.n,
        worked: fwd.worked,
        avg_r,
        ..rule.clone()
    };

    if rule.status == DeskRuleStatus::Shadow {
        let age = now - rule.created_at;
        let j = judge(&fwd, rule.action);
        if let Some(j) = &j {
            if j.supports {
                let reason = format!("shadow test passed: {} since it was written", j.ev);
                let adopted = DeskRule {
                    status: DeskRuleStatus::Adopted,
                    adopted_at: Some(now),
                    post_n: Some(0),
                    post_worked: Some(0),
                    ..next
                };
                let transition = RuleTransition {
                    rule: adopted.clone(),
                    from: DeskRuleStatus::Shadow,
                    to: DeskRuleStatus::Adopted,
                    reason,
                };
                return (adopted, Some(transition));
            }
            if j.refutes {
                return retire(rule, next, now, format!("refuted in shadow: {}", j.ev));
            }
        }
        if fwd.n < RULE_MIN_N && age >= RULE_UNTESTED_MS {
            return retire(
                rule,
                next,
                now,
                format!("untested: only {} case(s) in 30 days", fwd.n),
            );
        }
        if age >= RULE_INCONCLUSIVE_MS {
            return retire(
                rule,
                next,
                now,
                format!("inconclusive after 60 days: {}/{} worked", fwd.worked, fwd.n),
            );
        }
        return (next, None);
    }

    // adopted: watch for the edge going away.
    let post = tally(
        cases,
        &rule.situation,
        rule.adopted_at.unwrap_or(rule.created_at),
    );
    next.post_n = Some(post.n);
    next.post_worked = Some(post.worked);
    if let Some(pj) = judge(&post, rule.action) {
        if pj.refutes {
            return retire(
                rule,
                next,
                now,
                format!("evidence flipped after adoption: {}", pj.ev),
            );
        }
    }
    (next, None)
}

#[derive(Debug, Clone, PartialEq)]
pub struct RuleProposalInput {
    pub situation: String,
    pub action: DeskRuleAction,
    pub why: String,
}

/// `str.prototype.slice(0, n)` in UTF-16 code units, without splitting a
/// scalar value.
fn truncate_utf16(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (idx, ch) in s.char_indices() {
        let w = ch.len_utf16();
        if units + w > n {
            return &s[..idx];
        }
        units += w;
    }
    s
}

/// Stage a shadow rule against the given live rules. The generated id and the
/// clock are injected (`Math.random`/`Date.now` in the TypeScript). Refused
/// when the same situation is already live or the live set is full.
pub fn propose_desk_rule(
    input: &RuleProposalInput,
    rules: &[DeskRule],
    id: &str,
    now: i64,
) -> Result<DeskRule, String> {
    let situation = input.situation.trim();
    if situation.is_empty() {
        return Err("no situation".to_string());
    }
    let live: Vec<&DeskRule> = rules
        .iter()
        .filter(|r| r.status != DeskRuleStatus::Retired)
        .collect();
    if let Some(clash) = live.iter().find(|r| r.situation == situation) {
        return Err(if clash.action == input.action {
            format!("already {}: {}", clash.status, clash.id)
        } else {
            format!(
                "conflicts with {} {} rule {}",
                clash.status, clash.action, clash.id
            )
        });
    }
    if live.len() >= LIVE_CAP {
        return Err(format!("{LIVE_CAP} rules already live — retire one first"));
    }
    Ok(DeskRule {
        id: id.to_string(),
        situation: situation.to_string(),
        action: input.action,
        why: truncate_utf16(input.why.trim(), 240).to_string(),
        created_at: now,
        status: DeskRuleStatus::Shadow,
        adopted_at: None,
        retired_at: None,
        retired_reason: None,
        n: 0,
        worked: 0,
        post_n: None,
        post_worked: None,
        avg_r: None,
    })
}

/// One line describing a rule, for the desk turn and the activity feed.
pub fn desk_rule_line(r: &DeskRule) -> String {
    let avg = match r.avg_r {
        Some(avg) => format!(", avg {}R", fixed2(avg)),
        None => String::new(),
    };
    let ev = if r.status == DeskRuleStatus::Adopted {
        let post = match (r.post_n, r.post_worked) {
            (Some(post_n), Some(post_worked)) if post_n > 0 => {
                format!(", {post_worked}/{post_n} since adoption")
            }
            _ => String::new(),
        };
        format!("{}/{} worked in shadow{avg}{post}", r.worked, r.n)
    } else {
        format!("{}/{} worked so far{avg}", r.worked, r.n)
    };
    format!(
        "{} [{}] {} {} — {} ({})",
        r.id,
        r.status,
        r.action.as_str().to_uppercase(),
        r.situation,
        r.why,
        ev
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../tests/fixtures/learning.json"))
            .expect("learning.json parses")
    }

    fn query(v: &Value) -> CaseQuery {
        serde_json::from_value(v.clone()).expect("query")
    }

    fn case(v: &Value) -> TradeCase {
        serde_json::from_value(v.clone()).expect("case")
    }

    fn close(a: f64, b: f64) -> bool {
        a == b || (a - b).abs() <= 1e-12 * a.abs().max(b.abs()).max(1.0)
    }

    fn kind_of(name: &str) -> CaseKind {
        match name {
            "signal" => CaseKind::Signal,
            "decline" => CaseKind::Decline,
            "candidate" => CaseKind::Candidate,
            other => panic!("unknown kind {other}"),
        }
    }

    fn mk_case(
        id: &str,
        coin: &str,
        dir: Direction,
        situation: CaseSituation,
        r: Option<f64>,
        move_pct: Option<f64>,
        worked: Option<bool>,
    ) -> TradeCase {
        TradeCase {
            id: id.to_string(),
            kind: CaseKind::Signal,
            coin: coin.to_string(),
            dir,
            at: 1_700_000_000_000,
            situation,
            r,
            move_pct,
            worked,
            note: String::new(),
        }
    }

    #[test]
    fn learning_fixture_parity() {
        for c in fixture()["cases"].as_array().expect("cases") {
            let name = c["name"].as_str().expect("name");
            let input = &c["input"];
            let expected = &c["expected"];
            match name {
                "coin-fold" => {
                    for (raw, want) in input
                        .as_array()
                        .unwrap()
                        .iter()
                        .zip(expected.as_array().unwrap())
                    {
                        assert_eq!(
                            coin_of(raw.as_str().unwrap()),
                            want.as_str().unwrap(),
                            "{name}"
                        );
                    }
                }
                "regime-fold" => {
                    for (raw, want) in input
                        .as_array()
                        .unwrap()
                        .iter()
                        .zip(expected.as_array().unwrap())
                    {
                        let got = raw.as_str().and_then(normalise_regime);
                        match want {
                            Value::Null => assert_eq!(got, None, "{name}"),
                            v => assert_eq!(
                                got.map(|g| g.as_str()),
                                v.as_str(),
                                "{name} for {raw}"
                            ),
                        }
                    }
                }
                "similarity-direction-filter" | "similarity-weighted" => {
                    let q = query(&input["q"]);
                    let c = case(&input["c"]);
                    assert_eq!(
                        case_similarity(&c, &q),
                        expected.as_i64().unwrap() as i32,
                        "{name}"
                    );
                }
                "recall-summary" => {
                    let cases: Vec<TradeCase> =
                        serde_json::from_value(input["cases"].clone()).expect("cases");
                    let q = query(&input["q"]);
                    let s = similar_cases(&cases, &q, DEFAULT_RECALL_LIMIT);
                    assert_eq!(s.n, expected["n"].as_u64().unwrap() as usize, "{name}");
                    assert_eq!(
                        s.worked,
                        expected["worked"].as_u64().unwrap() as usize,
                        "{name}"
                    );
                    assert!(close(s.avg_r.unwrap(), expected["avgR"].as_f64().unwrap()));
                    assert!(close(
                        s.avg_move_pct.unwrap(),
                        expected["avgMovePct"].as_f64().unwrap()
                    ));
                    for (k, want) in expected["byKind"].as_object().unwrap() {
                        assert_eq!(
                            s.by_kind[&kind_of(k)],
                            want.as_u64().unwrap() as usize,
                            "{name} byKind {k}"
                        );
                    }
                    let want_top = expected["top"].as_array().unwrap();
                    assert_eq!(s.top.len(), want_top.len(), "{name} top length");
                    for (got, want) in s.top.iter().zip(want_top) {
                        assert_eq!(got.case.id, want["id"].as_str().unwrap());
                        assert_eq!(
                            got.similarity as i64,
                            want["similarity"].as_i64().unwrap()
                        );
                    }
                    assert_eq!(
                        s.base.worked,
                        expected["base"]["worked"].as_u64().unwrap() as usize
                    );
                    assert_eq!(s.base.n, expected["base"]["n"].as_u64().unwrap() as usize);
                }
                "wilson-bars" => {
                    for (pair, want) in input
                        .as_array()
                        .unwrap()
                        .iter()
                        .zip(expected.as_array().unwrap())
                    {
                        let k = pair[0].as_u64().unwrap() as usize;
                        let n = pair[1].as_u64().unwrap() as usize;
                        let got = wilson(k, n);
                        assert!(
                            close(got.lower, want["lower"].as_f64().unwrap()),
                            "{name} lower for {k}/{n}: {}",
                            got.lower
                        );
                        assert!(
                            close(got.upper, want["upper"].as_f64().unwrap()),
                            "{name} upper for {k}/{n}: {}",
                            got.upper
                        );
                    }
                }
                "t-crit" => {
                    for (df, want) in input
                        .as_array()
                        .unwrap()
                        .iter()
                        .zip(expected.as_array().unwrap())
                    {
                        assert!(close(
                            t_crit95(df.as_u64().unwrap() as usize),
                            want.as_f64().unwrap()
                        ));
                    }
                }
                "mean-r-bounds" => {
                    let rs: Vec<f64> = input
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| v.as_f64().unwrap())
                        .collect();
                    let got = mean_r_bounds(&rs);
                    assert!(close(got.mean, expected["mean"].as_f64().unwrap()));
                    assert!(close(got.lower, expected["lower"].as_f64().unwrap()));
                    assert!(close(got.upper, expected["upper"].as_f64().unwrap()));
                }
                "situation-table-drops-anecdotes" => {
                    let total = input["cases"].as_u64().unwrap() as usize;
                    let mut cases = Vec::new();
                    for i in 0..5.min(total) {
                        cases.push(mk_case(
                            &format!("in{i}"),
                            "SOL",
                            Direction::Long,
                            CaseSituation {
                                regime: Some(CaseRegime::Range),
                                session: Some(Session::Asia),
                                ..Default::default()
                            },
                            Some(1.0),
                            Some(2.0),
                            Some(true),
                        ));
                    }
                    for i in 0..total.saturating_sub(5) {
                        cases.push(mk_case(
                            &format!("out{i}"),
                            "BTC",
                            Direction::Short,
                            CaseSituation {
                                regime: Some(CaseRegime::Up),
                                session: Some(Session::London),
                                ..Default::default()
                            },
                            Some(-1.0),
                            Some(-1.0),
                            Some(false),
                        ));
                    }
                    let rows = situation_table(&cases, 4);
                    let want = expected.as_array().unwrap();
                    assert_eq!(rows.len(), want.len(), "{name}");
                    for (got, want) in rows.iter().zip(want) {
                        assert_eq!(got.key, want["key"].as_str().unwrap());
                        assert_eq!(got.n, want["n"].as_u64().unwrap() as usize);
                        assert_eq!(got.worked, want["worked"].as_u64().unwrap() as usize);
                        assert!(close(got.avg_r.unwrap(), want["avgR"].as_f64().unwrap()));
                        assert!(close(
                            got.avg_move_pct.unwrap(),
                            want["avgMovePct"].as_f64().unwrap()
                        ));
                    }
                }
                other => panic!("unhandled fixture case {other}"),
            }
        }
    }

    // ── unit tests ──────────────────────────────────────────────────────────

    fn q_long() -> CaseQuery {
        CaseQuery {
            coin: Some("SOLUSDT".to_string()),
            dir: Direction::Long,
            situation: CaseSituation {
                regime: Some(CaseRegime::Range),
                session: Some(Session::Asia),
                ..Default::default()
            },
        }
    }

    #[test]
    fn direction_is_a_hard_filter_not_a_score() {
        let q = q_long();
        let mut c = mk_case(
            "c",
            "SOL",
            Direction::Short,
            q.situation.clone(),
            Some(1.0),
            Some(2.0),
            Some(true),
        );
        assert_eq!(case_similarity(&c, &q), -1);
        c.dir = Direction::Long;
        assert_eq!(case_similarity(&c, &q), 6);
        // A playbook the query does not carry earns nothing.
        c.situation.playbook = Some("breakout".to_string());
        assert_eq!(case_similarity(&c, &q), 6);
        // …and it earns its weight once the query names it too.
        let mut q2 = q.clone();
        q2.situation.playbook = Some("breakout".to_string());
        assert_eq!(case_similarity(&c, &q2), 9);
    }

    #[test]
    fn t_critical_table_spans_one_to_thirty() {
        assert_eq!(t_crit95(0), 1.96);
        assert_eq!(t_crit95(1), 12.71);
        assert_eq!(t_crit95(7), 2.365);
        assert_eq!(t_crit95(30), 2.042);
        assert_eq!(t_crit95(31), 1.96);
        assert_eq!(t_crit95(100), 1.96);
    }

    #[test]
    fn mean_r_bounds_of_a_single_value_is_unbounded() {
        let b = mean_r_bounds(&[0.5]);
        assert_eq!(b.mean, 0.5);
        assert_eq!(b.lower, f64::NEG_INFINITY);
        assert_eq!(b.upper, f64::INFINITY);
    }

    fn rule(
        status: DeskRuleStatus,
        action: DeskRuleAction,
        created_at: i64,
        adopted_at: Option<i64>,
    ) -> DeskRule {
        DeskRule {
            id: "dr-test".to_string(),
            situation: "long · range · Asia".to_string(),
            action,
            why: "test".to_string(),
            created_at,
            status,
            adopted_at,
            retired_at: None,
            retired_reason: None,
            n: 0,
            worked: 0,
            post_n: None,
            post_worked: None,
            avg_r: None,
        }
    }

    fn graded(at: i64, r: Option<f64>, worked: Option<bool>) -> TradeCase {
        mk_case(
            &format!("g{at}"),
            "SOL",
            Direction::Long,
            CaseSituation {
                regime: Some(CaseRegime::Range),
                session: Some(Session::Asia),
                ..Default::default()
            },
            r,
            None,
            worked,
        )
        .with_at(at)
    }

    impl TradeCase {
        fn with_at(mut self, at: i64) -> TradeCase {
            self.at = at;
            self
        }
    }

    #[test]
    fn shadow_adopts_on_expectancy_when_the_upper_bound_is_below_zero() {
        let r = rule(DeskRuleStatus::Shadow, DeskRuleAction::Skip, 0, None);
        let cases: Vec<TradeCase> = (1..=8)
            .map(|i| graded(i, Some(-1.0), Some(false)))
            .collect();
        let (out, tr) = grade_desk_rule(&r, &cases, 1_000);
        assert_eq!(out.status, DeskRuleStatus::Adopted);
        assert_eq!(out.n, 8);
        assert_eq!(out.worked, 0);
        assert_eq!(out.avg_r, Some(-1.0));
        assert_eq!(out.adopted_at, Some(1_000));
        assert_eq!(out.post_n, Some(0));
        let tr = tr.unwrap();
        assert_eq!(tr.from, DeskRuleStatus::Shadow);
        assert_eq!(tr.to, DeskRuleStatus::Adopted);
        assert!(tr.reason.starts_with("shadow test passed:"));
    }

    #[test]
    fn shadow_refutes_on_the_opposite_bound() {
        let r = rule(DeskRuleStatus::Shadow, DeskRuleAction::Skip, 0, None);
        let cases: Vec<TradeCase> = (1..=8)
            .map(|i| graded(i, Some(1.0), Some(true)))
            .collect();
        let (out, tr) = grade_desk_rule(&r, &cases, 1_000);
        assert_eq!(out.status, DeskRuleStatus::Retired);
        let tr = tr.unwrap();
        assert_eq!(tr.to, DeskRuleStatus::Retired);
        assert!(tr.reason.starts_with("refuted in shadow:"));
    }

    #[test]
    fn shadow_falls_back_to_the_hit_rate_when_no_case_carries_an_r() {
        let r = rule(DeskRuleStatus::Shadow, DeskRuleAction::Skip, 0, None);
        let cases: Vec<TradeCase> = (1..=8).map(|i| graded(i, None, Some(false))).collect();
        let (out, _) = grade_desk_rule(&r, &cases, 1_000);
        assert_eq!(out.status, DeskRuleStatus::Adopted);
    }

    #[test]
    fn shadow_retires_untested_after_thirty_days_then_inconclusive_after_sixty() {
        let r = rule(DeskRuleStatus::Shadow, DeskRuleAction::Skip, 0, None);
        let (out, tr) = grade_desk_rule(&r, &[], RULE_UNTESTED_MS);
        assert_eq!(out.status, DeskRuleStatus::Retired);
        assert!(tr.unwrap().reason.starts_with("untested: only 0 case(s)"));

        // Eight mixed cases: the hit rate is inconclusive, so only the 60-day
        // clock can retire it.
        let cases: Vec<TradeCase> = (1..=8)
            .map(|i| graded(i, None, Some(i <= 4)))
            .collect();
        let (out, tr) = grade_desk_rule(&r, &cases, RULE_INCONCLUSIVE_MS);
        assert_eq!(out.status, DeskRuleStatus::Retired);
        assert!(tr.unwrap().reason.starts_with("inconclusive after 60 days"));
    }

    #[test]
    fn adopted_retires_when_the_post_adoption_evidence_flips() {
        let r = rule(DeskRuleStatus::Adopted, DeskRuleAction::Skip, 0, Some(0));
        let cases: Vec<TradeCase> = (1..=8)
            .map(|i| graded(i, Some(1.0), Some(true)))
            .collect();
        let (out, tr) = grade_desk_rule(&r, &cases, 1_000);
        assert_eq!(out.status, DeskRuleStatus::Retired);
        assert_eq!(out.post_n, Some(8));
        assert!(tr
            .unwrap()
            .reason
            .starts_with("evidence flipped after adoption:"));
    }

    #[test]
    fn a_retired_rule_is_never_regraded() {
        let mut r = rule(DeskRuleStatus::Retired, DeskRuleAction::Skip, 0, None);
        r.retired_at = Some(5);
        let cases: Vec<TradeCase> = (1..=8)
            .map(|i| graded(i, Some(-1.0), Some(false)))
            .collect();
        let (out, tr) = grade_desk_rule(&r, &cases, 1_000);
        assert_eq!(out, r);
        assert_eq!(tr, None);
    }

    #[test]
    fn propose_refuses_a_clash_and_caps_the_live_set() {
        let input = RuleProposalInput {
            situation: " long · range · Asia ".to_string(),
            action: DeskRuleAction::Skip,
            why: "the tape loses here".to_string(),
        };
        let live = rule(DeskRuleStatus::Adopted, DeskRuleAction::Skip, 0, Some(0));
        let err = propose_desk_rule(&input, std::slice::from_ref(&live), "dr-new", 10).unwrap_err();
        assert_eq!(err, "already adopted: dr-test");

        let opposite = rule(DeskRuleStatus::Shadow, DeskRuleAction::Take, 0, None);
        let err = propose_desk_rule(&input, &[opposite], "dr-new", 10).unwrap_err();
        assert_eq!(err, "conflicts with shadow take rule dr-test");

        let many: Vec<DeskRule> = (0..LIVE_CAP)
            .map(|i| DeskRule {
                id: format!("dr-{i}"),
                situation: format!("long · range · Asia · p{i}"),
                ..rule(DeskRuleStatus::Shadow, DeskRuleAction::Skip, 0, None)
            })
            .collect();
        let err = propose_desk_rule(&input, &many, "dr-new", 10).unwrap_err();
        assert_eq!(err, format!("{LIVE_CAP} rules already live — retire one first"));

        let ok = propose_desk_rule(&input, &[], "dr-new", 10).unwrap();
        assert_eq!(ok.id, "dr-new");
        assert_eq!(ok.situation, "long · range · Asia");
        assert_eq!(ok.created_at, 10);
        assert_eq!(ok.status, DeskRuleStatus::Shadow);
    }

    #[test]
    fn recall_block_says_when_the_record_is_within_noise_of_the_base_rate() {
        let q = q_long();
        let mut cases = Vec::new();
        // Six similar long/range/Asia cases, half of them winners.
        for i in 0..6 {
            cases.push(mk_case(
                &format!("s{i}"),
                "SOL",
                Direction::Long,
                q.situation.clone(),
                Some(if i < 3 { 1.0 } else { -1.0 }),
                None,
                Some(i < 3),
            ));
        }
        // Four other long cases so the direction base rate is 3/10.
        for i in 0..4 {
            cases.push(mk_case(
                &format!("o{i}"),
                "BTC",
                Direction::Long,
                CaseSituation {
                    regime: Some(CaseRegime::Up),
                    session: Some(Session::London),
                    ..Default::default()
                },
                None,
                None,
                Some(false),
            ));
        }
        let s = similar_cases(&cases, &q, DEFAULT_RECALL_LIMIT);
        let block = recall_block(&q, &s);
        assert!(block.contains("Base rate: 3/10 (30%)"), "{block}");
        assert!(block.contains("within noise"), "{block}");
    }

    #[test]
    fn shrink_prior_pulls_a_small_bucket_toward_the_base_rate() {
        let base = BaseRate { worked: 5, n: 10 };
        let small = BaseRate { worked: 2, n: 2 };
        let large = BaseRate { worked: 20, n: 20 };
        let p = 6.0 / 12.0;
        assert!(close(shrunk_record_rate(small, base), (2.0 + 10.0 * p) / 12.0));
        assert!(close(
            shrunk_record_rate(large, base),
            (20.0 + 10.0 * p) / 30.0
        ));
        assert!((shrunk_record_rate(small, base) - 0.5).abs()
            < (shrunk_record_rate(large, base) - 0.5).abs());
    }

    #[test]
    fn hold_requires_the_floor_and_a_record_outside_the_base_rate() {
        let base = BaseRate { worked: 5, n: 10 };
        let thin = RecallSummary {
            n: RECALL_HOLD_MIN_CASES - 1,
            worked: 5,
            avg_r: None,
            avg_move_pct: None,
            by_kind: BTreeMap::new(),
            top: Vec::new(),
            base,
        };
        assert!(!recall_hold_passes(&thin));
        let noisy = RecallSummary {
            n: 6,
            worked: 3,
            ..thin.clone()
        };
        assert!(!recall_hold_passes(&noisy));
        let clear = RecallSummary {
            n: 6,
            worked: 6,
            ..thin
        };
        assert!(recall_hold_passes(&clear));
        assert_eq!(
            recall_hold_head("BUY"),
            "HELD — BUY was NOT executed yet. Read your graded record for this situation first:"
        );
    }

    #[test]
    fn situation_keys_match_their_playbook_prefix() {
        let c = mk_case(
            "c",
            "SOL",
            Direction::Long,
            CaseSituation {
                regime: Some(CaseRegime::Range),
                session: Some(Session::Asia),
                playbook: Some("breakout".to_string()),
                ..Default::default()
            },
            None,
            None,
            None,
        );
        assert_eq!(case_situation_key(&c), "long · range · Asia · breakout");
        assert!(case_in_situation(&c, "long · range · Asia"));
        assert!(case_in_situation(&c, "long · range · Asia · breakout"));
        assert!(!case_in_situation(&c, "long · range · London"));
    }

    #[test]
    fn coin_fold_keeps_the_fallback_of_the_original_symbol() {
        assert_eq!(coin_of("btcusdt"), "BTC");
        assert_eq!(coin_of("ETH-USDT-SWAP"), "ETH");
        assert_eq!(coin_of("SOL/USDT"), "SOL");
        assert_eq!(coin_of(""), "");
        assert_eq!(coin_of("USDT"), "USDT");
    }

    #[test]
    fn desk_rules_key_defaults_blank_users() {
        assert_eq!(desk_rules_key(""), "desk_rules_v1:default");
        assert_eq!(desk_rules_key("  "), "desk_rules_v1:default");
        assert_eq!(desk_rules_key(" rober "), "desk_rules_v1:rober");
    }

    #[test]
    fn iso_date_matches_to_iso_string_for_a_known_epoch() {
        assert_eq!(iso_date(1_700_000_000_000), "2023-11-14");
        assert_eq!(iso_date(0), "1970-01-01");
    }

    #[test]
    fn desk_rule_line_names_status_action_and_evidence() {
        let mut r = rule(DeskRuleStatus::Adopted, DeskRuleAction::Take, 0, Some(0));
        r.n = 8;
        r.worked = 5;
        r.avg_r = Some(0.5);
        r.post_n = Some(2);
        r.post_worked = Some(1);
        assert_eq!(
            desk_rule_line(&r),
            "dr-test [adopted] TAKE long · range · Asia — test (5/8 worked in shadow, avg +0.50R, 1/2 since adoption)"
        );
    }
}
