//! Desk rules: proposed as a shadow, then adopted or retired by the results that follow.

use super::TradeCase;
use super::intervals::{mean_r_bounds, wilson};
use super::recall::fixed2;
use super::situations::case_in_situation;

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
pub(super) const LIVE_CAP: usize = 12;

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

/// Whether the results support or refute a rule. Uses average R from `RULE_MIN_N` cases with an R,
/// else the hit rate.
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

/// Grade one rule against the case book at time `now`. Returns the rule and its status change, if
/// any. Writes nothing.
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

/// Create a shadow rule. Refused when a live rule covers the same situation, or there are too many
/// live rules.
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
