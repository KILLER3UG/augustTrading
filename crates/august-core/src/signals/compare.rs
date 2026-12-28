//! Signals against the simple rule: which of the two did better, and how sure that is.

use super::MIN_RULE_PAIRS;
use super::types::{ConfidenceInterval, RuleVerdict, SignalRow, SignalStatus, VsRuleVerdict};

/// The 95% Wilson score interval on a binomial proportion.
pub fn wilson_interval_95(wins: usize, n: usize) -> Option<ConfidenceInterval> {
    if n == 0 || wins > n {
        return None;
    }
    let z = 1.959_963_984_540_054_f64;
    let n = n as f64;
    let p = wins as f64 / n;
    let denom = 1.0 + (z * z) / n;
    let center = (p + (z * z) / (2.0 * n)) / denom;
    let half = (z * ((p * (1.0 - p)) / n + (z * z) / (4.0 * n * n)).sqrt()) / denom;
    Some(ConfidenceInterval { low: (center - half).max(0.0), high: (center + half).min(1.0) })
}

/// Two-sided 95% t critical value; exact for the small df a ledger lives at,
/// 1.96 from df 120.
pub(super) fn t_crit_95(df: usize) -> f64 {
    const TABLE: [(usize, f64); 6] =
        [(19, 2.093), (24, 2.064), (29, 2.045), (39, 2.023), (59, 2.001), (119, 1.98)];
    for (k, v) in TABLE {
        if df <= k {
            return v;
        }
    }
    1.96
}

/// The paired comparison against the fixed rule, on the same tape.
pub fn compare_to_rule(rows: &[SignalRow]) -> VsRuleVerdict {
    let pairs: Vec<(f64, f64)> = rows
        .iter()
        .filter(|r| {
            matches!(
                r.status,
                Some(SignalStatus::Won | SignalStatus::Lost | SignalStatus::Expired)
            )
        })
        .filter_map(|r| {
            let resolution = r.resolution.as_ref()?;
            let model = resolution.outcome_r?;
            let rule = resolution.base.as_ref()?.rule_expectancy_r?;
            if model.is_finite() && rule.is_finite() {
                Some((model, rule))
            } else {
                None
            }
        })
        .collect();
    let n = pairs.len();
    if n == 0 {
        return VsRuleVerdict {
            n,
            model_r: None,
            rule_r: None,
            diff_r: None,
            ci: None,
            verdict: RuleVerdict::Thin,
        };
    }
    let model_r = pairs.iter().map(|p| p.0).sum::<f64>() / n as f64;
    let rule_r = pairs.iter().map(|p| p.1).sum::<f64>() / n as f64;
    let diffs: Vec<f64> = pairs.iter().map(|(m, r)| m - r).collect();
    let diff_r = diffs.iter().sum::<f64>() / n as f64;
    if n < MIN_RULE_PAIRS {
        return VsRuleVerdict {
            n,
            model_r: Some(model_r),
            rule_r: Some(rule_r),
            diff_r: Some(diff_r),
            ci: None,
            verdict: RuleVerdict::Thin,
        };
    }
    let sd = (diffs.iter().map(|d| (d - diff_r).powi(2)).sum::<f64>() / (n - 1) as f64).sqrt();
    let half = t_crit_95(n - 1) * (sd / (n as f64).sqrt());
    let ci = ConfidenceInterval { low: diff_r - half, high: diff_r + half };
    let verdict = if ci.low > 0.0 {
        RuleVerdict::BeatsRule
    } else if ci.high < 0.0 {
        RuleVerdict::LosesToRule
    } else {
        RuleVerdict::CannotTell
    };
    VsRuleVerdict {
        n,
        model_r: Some(model_r),
        rule_r: Some(rule_r),
        diff_r: Some(diff_r),
        ci: Some(ci),
        verdict,
    }
}
