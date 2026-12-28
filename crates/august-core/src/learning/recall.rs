//! What the record of similar cases says to a model, and when it is bad enough to hold a call back.

use crate::math::js_round;

use super::{CaseKind, CaseQuery};
use super::intervals::wilson_interval_95;
use super::regime::coin_of;
use super::similar::{BaseRate, RecallSummary};

/// Fewer graded calls than this in a direction and there is no base rate worth
/// quoting.
pub const MIN_BASE_CASES: usize = 5;

/// Past similar calls needed before a commit is held for recall.
pub const RECALL_HOLD_MIN_CASES: usize = 6;

/// The prior weight that pulls a small bucket toward the base rate.
pub const RECALL_SHRINK_PRIOR: f64 = 10.0;

/// Whether the 95% interval of the similar cases' hit rate leaves out the direction's base rate.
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

/// The hit rate of the similar cases, pulled toward the base rate: `(k + m·base) / (n + m)`. Few
/// cases barely move it. An empty book gives 0.5.
pub fn shrunk_record_rate(s: BaseRate, base: BaseRate) -> f64 {
    shrunk_record_rate_with_prior(s, base, RECALL_SHRINK_PRIOR)
}

/// `shrunk_record_rate` with an explicit prior weight.
pub fn shrunk_record_rate_with_prior(s: BaseRate, base: BaseRate, prior: f64) -> f64 {
    let p = (base.worked as f64 + 1.0) / (base.n as f64 + 2.0);
    (s.worked as f64 + prior * p) / (s.n as f64 + prior)
}

/// Whether the record is worth a hold: enough cases, and an interval that leaves out the base rate.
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
pub(super) fn iso_date(epoch_ms: i64) -> String {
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

/// The text the model reads before it commits: the numbers and the three closest cases. It only
/// asks to weigh them.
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
pub(super) fn fixed2(x: f64) -> String {
    let x = if x == 0.0 { 0.0 } else { x };
    format!("{}{:.2}", if x >= 0.0 { "+" } else { "" }, x)
}
