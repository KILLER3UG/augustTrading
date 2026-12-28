//! Picks the memories to show before a turn.

use std::collections::HashSet;

use super::js_text::{
    collapse_js_whitespace, js_max, js_min, js_trim, js_trim_end, to_slice_index, utf16_cmp,
    utf16_len, utf16_slice_lossy,
};
use super::matching::{
    contains_word_or_token, has_autopsy_cue, normalize_regime_tokens, normalize_session_tokens,
    normalize_symbol_tokens,
};
use super::memory_md::parse_memory_md_blocks;
use super::types::{
    MemoryRecallSource, PreTurnMemoryRecallInput, PreTurnMemoryRecallResult, RecalledMemoryItem,
};

/// One line of at most `max_len` UTF-16 units, with an ellipsis when it was cut.
pub(super) fn clip_snippet(text: &str, max_len: usize) -> String {
    let flat = js_trim(&collapse_js_whitespace(text)).to_string();
    let len = utf16_len(&flat);
    if len <= max_len {
        return flat;
    }
    let end = if max_len == 0 {
        len.saturating_sub(1)
    } else {
        max_len - 1
    };
    let cut = utf16_slice_lossy(&flat, end);
    format!("{}…", js_trim_end(&cut))
}

/// A scored candidate before ranking.
struct Candidate {
    id: String,
    source: MemoryRecallSource,
    search_text: String,
    display_text: String,
    updated_at: String,
}

/// Up to `maxItems` matches from MEMORY.md and the profile, by score, then newest `updatedAt`, then
/// id.
pub fn select_pre_turn_memories(input: &PreTurnMemoryRecallInput) -> PreTurnMemoryRecallResult {
    let max_items = js_max(0.0, js_min(8.0, input.max_items.unwrap_or(3.0)));
    if max_items == 0.0 {
        return PreTurnMemoryRecallResult::default();
    }

    let sym_tokens = normalize_symbol_tokens(input.symbol.as_deref());
    let ses_tokens = normalize_session_tokens(input.session.as_deref());
    let reg_tokens = normalize_regime_tokens(input.regime.as_deref());
    if sym_tokens.is_empty() && ses_tokens.is_empty() && reg_tokens.is_empty() {
        return PreTurnMemoryRecallResult::default();
    }

    let mut candidates: Vec<Candidate> = Vec::new();
    for block in parse_memory_md_blocks(input.memory_md.as_deref().unwrap_or("")) {
        let snippet = clip_snippet(&block.body, 220);
        candidates.push(Candidate {
            id: block.id,
            source: MemoryRecallSource::MemoryMd,
            search_text: block.body,
            display_text: if block.day.is_empty() {
                snippet
            } else {
                format!("[{}] {snippet}", block.day)
            },
            updated_at: block.day,
        });
    }

    for entry in input.profile_entries.as_deref().unwrap_or(&[]) {
        if entry.sensitive == Some(true) {
            continue;
        }
        // `entry.deletedAt` is a truthiness test: the empty string passes.
        if entry.deleted_at.as_deref().is_some_and(|s| !s.is_empty()) {
            continue;
        }
        if entry.invalidated_at.as_deref().is_some_and(|s| !s.is_empty()) {
            continue;
        }
        let body = entry.body.as_deref().unwrap_or("");
        let summary = match entry.description.as_deref().map(js_trim) {
            Some(description) if !description.is_empty() => description.to_string(),
            _ => clip_snippet(body, 220),
        };
        if summary.is_empty() {
            continue;
        }
        let mut search_parts: Vec<String> = vec![
            entry.slug.clone(),
            entry.title.clone().unwrap_or_default(),
            entry.description.clone().unwrap_or_default(),
            entry.body.clone().unwrap_or_default(),
        ];
        search_parts.extend(entry.aliases.as_deref().unwrap_or(&[]).iter().cloned());
        let body_suffix = if !body.is_empty() && body != summary {
            format!(" — {body}")
        } else {
            String::new()
        };
        candidates.push(Candidate {
            id: format!("profile:{}", entry.slug),
            source: MemoryRecallSource::Profile,
            search_text: search_parts.join(" "),
            display_text: format!(
                "{}: {}",
                entry.slug,
                clip_snippet(&format!("{summary}{body_suffix}"), 200)
            ),
            updated_at: entry.updated_at.clone().unwrap_or_default(),
        });
    }

    let mut scored: Vec<RecalledMemoryItem> = Vec::new();
    let mut seen_snippets: HashSet<String> = HashSet::new();
    for candidate in candidates {
        let lower = candidate.search_text.to_lowercase();
        let mut score: i64 = 0;
        let mut matched_terms: Vec<String> = Vec::new();
        if sym_tokens
            .iter()
            .any(|t| contains_word_or_token(&lower, t))
        {
            score += 3;
            matched_terms.push(format!("symbol:{}", sym_tokens[0].to_uppercase()));
        }
        if ses_tokens
            .iter()
            .any(|t| contains_word_or_token(&lower, t))
        {
            score += 2;
            matched_terms.push(format!("session:{}", ses_tokens[0]));
        }
        if reg_tokens
            .iter()
            .any(|t| contains_word_or_token(&lower, t))
        {
            score += 2;
            matched_terms.push(format!("regime:{}", reg_tokens[0]));
        }
        if score == 0 {
            continue;
        }
        if has_autopsy_cue(&lower) {
            score += 1;
        }
        let dedupe_key =
            js_trim(&collapse_js_whitespace(&candidate.display_text.to_lowercase())).to_string();
        if !seen_snippets.insert(dedupe_key) {
            continue;
        }
        scored.push(RecalledMemoryItem {
            id: candidate.id,
            source: candidate.source,
            score,
            matched_terms,
            text: candidate.display_text,
            updated_at: candidate.updated_at,
        });
    }

    // Stable sort: score desc, updatedAt desc (UTF-16 order), id asc.
    scored.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| utf16_cmp(&b.updated_at, &a.updated_at))
            .then_with(|| utf16_cmp(&a.id, &b.id))
    });

    let items: Vec<RecalledMemoryItem> = scored
        .into_iter()
        .take(to_slice_index(max_items))
        .collect();
    if items.is_empty() {
        return PreTurnMemoryRecallResult::default();
    }

    let mut lines: Vec<String> = vec![
        "<recalled_memory>".to_string(),
        "[RECALLED MEMORY — context-matched prior notes; hints only, live tape wins]".to_string(),
    ];
    lines.extend(items.iter().map(|item| format!("- {}", item.text)));
    lines.push("</recalled_memory>".to_string());

    PreTurnMemoryRecallResult {
        items,
        prompt_tail_block: lines.join("\n"),
    }
}
