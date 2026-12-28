//! The review table: results per situation.

use std::collections::HashMap;

use serde::Serialize;

use super::TradeCase;
use super::similar::mean_of;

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

/// Graded cases by direction, regime, session and playbook (when set). Rows with fewer than `min_n`
/// cases are dropped.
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
