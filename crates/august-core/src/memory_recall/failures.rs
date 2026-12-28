//! Picks the past mistakes to show before a turn.

use std::collections::HashSet;

use super::js_text::{
    iso_from_epoch_ms, js_max, js_min, js_to_fixed, js_trim, to_slice_index, utf16_cmp,
};
use super::matching::{
    contains_word_or_token, normalize_regime_tokens, normalize_session_tokens,
    normalize_symbol_tokens,
};
use super::memories::clip_snippet;
use super::types::{
    FailureEpisodeItem, FailureEpisodeKind, FailureEpisodeRecallInput, FailureEpisodeRecallResult,
};

/// `UNSTATED_DECLINE_RE = /without a stated reason\.?$/i`: a decline with no
/// real reason is noise, not a lesson.
fn is_unstated_decline(reason: &str) -> bool {
    let lower = reason.to_lowercase();
    lower.ends_with("without a stated reason.") || lower.ends_with("without a stated reason")
}

/// Up to `maxItems` declined trades and immediate stop-outs that match, by score, then newest `at`,
/// then id.
pub fn select_failure_episodes(input: &FailureEpisodeRecallInput) -> FailureEpisodeRecallResult {
    let max_items = js_max(0.0, js_min(4.0, input.max_items.unwrap_or(2.0)));
    if max_items == 0.0 {
        return FailureEpisodeRecallResult::default();
    }

    let sym_tokens = normalize_symbol_tokens(input.symbol.as_deref());
    let ses_tokens = normalize_session_tokens(input.session.as_deref());
    let reg_tokens = normalize_regime_tokens(input.regime.as_deref());
    if sym_tokens.is_empty() && ses_tokens.is_empty() && reg_tokens.is_empty() {
        return FailureEpisodeRecallResult::default();
    }

    let score_match = |sym_raw: Option<&str>,
                       ses_raw: Option<&str>,
                       reg_raw: Option<&str>,
                       text_raw: &str|
     -> (i64, Vec<String>) {
        let lower_sym = js_trim(sym_raw.unwrap_or("")).to_lowercase();
        let lower_ses = js_trim(ses_raw.unwrap_or("")).to_lowercase();
        let lower_reg = js_trim(reg_raw.unwrap_or("")).to_lowercase();
        let lower_text = text_raw.to_lowercase();
        let mut score = 0;
        let mut matched: Vec<String> = Vec::new();
        if sym_tokens.iter().any(|t| {
            (!lower_sym.is_empty() && contains_word_or_token(&lower_sym, t))
                || contains_word_or_token(&lower_text, t)
        }) {
            score += 3;
            matched.push(format!("symbol:{}", sym_tokens[0].to_uppercase()));
        }
        if ses_tokens.iter().any(|t| {
            (!lower_ses.is_empty() && contains_word_or_token(&lower_ses, t))
                || contains_word_or_token(&lower_text, t)
        }) {
            score += 2;
            matched.push(format!("session:{}", ses_tokens[0]));
        }
        if reg_tokens.iter().any(|t| {
            (!lower_reg.is_empty() && contains_word_or_token(&lower_reg, t))
                || contains_word_or_token(&lower_text, t)
        }) {
            score += 2;
            matched.push(format!("regime:{}", reg_tokens[0]));
        }
        (score, matched)
    };

    let mut scored: Vec<FailureEpisodeItem> = Vec::new();
    let mut seen_texts: HashSet<String> = HashSet::new();

    for (idx, decline) in input.declines.as_deref().unwrap_or(&[]).iter().enumerate() {
        let Some(decline) = decline else {
            continue;
        };
        let reason = js_trim(decline.reason.as_deref().unwrap_or(""));
        if reason.is_empty() || is_unstated_decline(reason) {
            continue;
        }
        let (score, matched) = score_match(
            decline.symbol.as_deref(),
            decline.session.as_deref(),
            decline.regime.as_deref(),
            reason,
        );
        if score == 0 {
            continue;
        }
        let mut meta: Vec<String> = Vec::new();
        if let Some(symbol) = decline.symbol.as_deref() {
            let upper = symbol.to_uppercase();
            if !upper.is_empty() {
                meta.push(upper);
            }
        }
        if let Some(direction) = decline.direction.as_deref() {
            if !direction.is_empty() && direction != "Neutral" {
                meta.push(direction.to_string());
            }
        }
        for part in [decline.regime.as_deref(), decline.session.as_deref()]
            .into_iter()
            .flatten()
        {
            if !part.is_empty() {
                meta.push(part.to_string());
            }
        }
        let meta = meta.join(" · ");
        let text = format!(
            "Prior decline ({}): {}",
            if meta.is_empty() { "desk" } else { &meta },
            clip_snippet(reason, 180)
        );
        let dedupe_key = text.to_lowercase();
        if !seen_texts.insert(dedupe_key) {
            continue;
        }
        scored.push(FailureEpisodeItem {
            id: decline
                .id
                .as_deref()
                .filter(|id| !id.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("decline:{idx}")),
            kind: FailureEpisodeKind::Decline,
            score,
            matched_terms: matched,
            text,
            at: decline.created_at.clone().unwrap_or_default(),
        });
    }

    for (idx, stop_out) in input
        .immediate_stop_outs
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .enumerate()
    {
        let Some(stop_out) = stop_out else {
            continue;
        };
        // !Number.isFinite(outcomeR) || outcomeR >= 0
        let Some(outcome) = stop_out.outcome_r.filter(|v| v.is_finite()) else {
            continue;
        };
        if outcome >= 0.0 {
            continue;
        }
        // typeof mfeR !== 'number' || !Number.isFinite(mfeR) || mfeR >= 0.3
        let Some(mfe) = stop_out.mfe_r.filter(|v| v.is_finite()) else {
            continue;
        };
        if mfe >= 0.3 {
            continue;
        }
        let summary = format!(
            "{} {} {} {} {}",
            stop_out.symbol,
            stop_out.direction.as_deref().unwrap_or(""),
            stop_out.playbook.as_deref().unwrap_or(""),
            stop_out.regime.as_deref().unwrap_or(""),
            stop_out.session.as_deref().unwrap_or("")
        );
        let (score, matched) = score_match(
            Some(&stop_out.symbol),
            stop_out.session.as_deref(),
            stop_out.regime.as_deref(),
            &summary,
        );
        if score == 0 {
            continue;
        }
        let mut meta: Vec<String> = Vec::new();
        let symbol = stop_out.symbol.to_uppercase();
        if !symbol.is_empty() {
            meta.push(symbol);
        }
        for part in [
            stop_out.direction.as_deref(),
            stop_out.regime.as_deref(),
            stop_out.session.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if !part.is_empty() {
                meta.push(part.to_string());
            }
        }
        let meta = meta.join(" · ");
        let playbook = stop_out
            .playbook
            .as_deref()
            .filter(|p| !p.is_empty())
            .map(|p| format!(" [{p}]"))
            .unwrap_or_default();
        let text = format!(
            "Immediate stop-out ({}): {}R with peak MFE {}R (<0.3R){} — verify location & invalidation before entering.",
            meta,
            js_to_fixed(outcome, 2),
            js_to_fixed(mfe, 2),
            playbook
        );
        let dedupe_key = text.to_lowercase();
        if !seen_texts.insert(dedupe_key) {
            continue;
        }
        let at = stop_out
            .closed_at_ms
            .filter(|v| v.is_finite())
            .map(iso_from_epoch_ms)
            .unwrap_or_default();
        scored.push(FailureEpisodeItem {
            id: stop_out
                .id
                .as_deref()
                .filter(|id| !id.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("stopout:{idx}")),
            kind: FailureEpisodeKind::ImmediateStopOut,
            score,
            matched_terms: matched,
            text,
            at,
        });
    }

    scored.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| utf16_cmp(&b.at, &a.at))
            .then_with(|| utf16_cmp(&a.id, &b.id))
    });

    let items: Vec<FailureEpisodeItem> = scored
        .into_iter()
        .take(to_slice_index(max_items))
        .collect();
    if items.is_empty() {
        return FailureEpisodeRecallResult::default();
    }

    let mut lines: Vec<String> = vec![
        "<failure_warnings>".to_string(),
        "[FAILURE EPISODES — recent rejections & immediate stop-outs matching this context; verify before repeating]".to_string(),
    ];
    lines.extend(items.iter().map(|item| format!("- {}", item.text)));
    lines.push("</failure_warnings>".to_string());

    FailureEpisodeRecallResult {
        items,
        prompt_tail_block: lines.join("\n"),
    }
}
