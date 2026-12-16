//! Port of `src/services/learning/memoryRecallCore.ts` — pure deterministic
//! pre-turn memory recall (zero LLM calls, zero network, zero DOM/storage).
//!
//! Two exported selectors:
//!  - `select_pre_turn_memories`: score MEMORY.md bullets and profile-memory
//!    entries against the active symbol, UTC session and market regime, keep the
//!    top `maxItems` (default 3, capped at 8) and wrap them in
//!    `<recalled_memory>`;
//!  - `select_failure_episodes`: score explicit decline reasons and immediate
//!    stop-outs (`mfeR < 0.3` and `outcomeR < 0`) against the same context,
//!    keep the top `maxItems` (default 2, capped at 4) and wrap them in
//!    `<failure_warnings>`.
//!
//! The TypeScript module stays authoritative until parity is proven:
//! `crates/august-core/tests/fixtures/memory_recall.json` is generated FROM it
//! by `scripts/export-rust-parity-fixtures.ts`, and the tests below replay
//! every case.
//!
//! JavaScript semantics handled explicitly:
//!  - string `.length`, `.slice` and truncation budgets are UTF-16 code
//!    units (`utf16_len`, `utf16_slice_lossy`), so an emoji counts 2 and a
//!    cut can land inside a surrogate pair. A JS string can hold the orphan
//!    half; a Rust `String` cannot, so an orphan surrogate becomes U+FFFD
//!    (the fixtures pin cuts that land on a boundary, plus the helper tests);
//!  - `\s`, `trim` and `trimEnd` use the ECMAScript WhiteSpace +
//!    LineTerminator set (`is_js_whitespace`), not Rust's
//!    `char::is_whitespace` (which includes U+0085 NEL and excludes U+FEFF);
//!  - `\b` is the ASCII word boundary over `[A-Za-z0-9_]` and the
//!    `(^|[^a-z0-9])…([^a-z0-9]|$)` guards are ASCII alphanumeric, so both are
//!    literal scans with explicit boundaries instead of Unicode-aware regex;
//!  - `Array.prototype.sort` is stable (ES2019); Rust's `sort_by` is stable
//!    too, and a fixture pins a comparator-0 tie;
//!  - `String.prototype.localeCompare` is ICU collation and depends on the
//!    runtime locale. The port compares UTF-16 code units (`utf16_cmp`) so
//!    it is deterministic; the fixtures only pin pairs where collation and
//!    code-unit order agree (ASCII dates, ids and digits);
//!  - `Number.prototype.toFixed` is `js_to_fixed`: V8 rounds the exact
//!    binary value and sends exact ties away from zero (the spec text says
//!    "larger n", but the Node/V8 run that recorded the fixtures prints
//!    `(-1.125).toFixed(2) === "-1.13"`); `Math.round`'s helper differs and is
//!    not reused here;
//!  - `new Date(ms).toISOString()` is `iso_from_epoch_ms`: TimeClip
//!    truncates toward zero and rejects `|ms| > 8.64e15`; the TS call throws
//!    RangeError there, the port returns an empty string;
//!  - `JSON.stringify` key order is irrelevant here: serde reads and writes
//!    objects by field name, and the fixture compares typed values.
//!
//! `toLowerCase`/`toUpperCase` use Rust's Unicode case mapping, the same
//! default (locale-independent) mapping JavaScript applies.

use std::cmp::Ordering;
use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::math::js_number_to_string;

// ── input / output shapes ──────────────────────────────────────────────────

/// One profile-memory row. The TS interface types most fields as required
/// strings, but the selector reads them through `?? ''` / `?.`, so absent or
/// null reads as empty here too.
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

// ── JavaScript string primitives ──────────────────────────────────────────

/// ECMAScript `WhiteSpace` + `LineTerminator`: what `\s`, `trim` and
/// `trimEnd` match. Deliberately not `char::is_whitespace`: JS does not
/// treat U+0085 NEL as whitespace, and it does treat U+FEFF as one.
fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

fn js_trim_end(s: &str) -> &str {
    s.trim_end_matches(is_js_whitespace)
}

fn is_js_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `s.replace(/\s+/g, ' ')`.
fn collapse_js_whitespace(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut pending_space = false;
    for c in s.chars() {
        if is_js_whitespace(c) {
            pending_space = true;
        } else {
            if pending_space {
                out.push(' ');
                pending_space = false;
            }
            out.push(c);
        }
    }
    if pending_space {
        out.push(' ');
    }
    out
}

/// `s.length`: UTF-16 code units, so a supplementary character counts 2.
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, end)` in UTF-16 code units. A cut inside a surrogate pair
/// yields U+FFFD where JS keeps the lone half (a Rust `String` is valid
/// UTF-8 and cannot hold one).
fn utf16_slice_lossy(s: &str, end: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(end).collect();
    String::from_utf16_lossy(&units)
}

/// JavaScript `<` on strings: lexicographic by UTF-16 code unit. (Rust's
/// `str` order is by UTF-8 bytes, which is code-point order and differs for
/// a supplementary character against a BMP one above U+E000.)
fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

// ── token matching ────────────────────────────────────────────────────────

fn is_ascii_alnum(c: char) -> bool {
    c.is_ascii_alphanumeric()
}

/// Does `needle` occur in `haystack` with both ends satisfying `is_word`?
/// A literal scan over every char boundary reproduces the regex engine's
/// overlapping search; the JS patterns are case-insensitive but both sides
/// are already lowercased.
fn contains_at_boundary(haystack: &str, needle: &str, is_word: fn(char) -> bool) -> bool {
    if needle.is_empty() {
        return false;
    }
    for (start, _) in haystack.char_indices() {
        if !haystack[start..].starts_with(needle) {
            continue;
        }
        let before_ok = haystack[..start]
            .chars()
            .next_back()
            .map_or(true, |c| !is_word(c));
        let after_ok = haystack[start + needle.len()..]
            .chars()
            .next()
            .map_or(true, |c| !is_word(c));
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

/// `(^|[^a-z0-9])needle([^a-z0-9]|$)` with the `i` flag: the guard class is
/// ASCII alphanumeric only (underscore is NOT a guard here).
fn contains_word_or_token(haystack_lower: &str, needle_lower: &str) -> bool {
    contains_at_boundary(haystack_lower, needle_lower, is_ascii_alnum)
}

/// The regex `\b` word set: ASCII alphanumeric plus underscore.
fn is_js_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// The failure-episode cues that add one point of urgency.
const AUTOPSY_CUES: [&str; 9] = [
    "autopsy",
    "leak",
    "cooldown",
    "giveback",
    "stop-out",
    "revenge",
    "rule",
    "avoid",
    "never",
];

/// `AUTOPSY_CUE_RE`: any cue as a whole word.
fn has_autopsy_cue(lower: &str) -> bool {
    AUTOPSY_CUES
        .iter()
        .any(|cue| contains_at_boundary(lower, cue, is_js_word_char))
}

// ── context normalisers ──────────────────────────────────────────────────

/// `normalizeSymbolTokens`: the compact uppercase symbol plus its base
/// asset when it ends in a known quote/contract suffix, lowercased, deduped,
/// and dropped below two characters.
fn normalize_symbol_tokens(raw: Option<&str>) -> Vec<String> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let upper: String = js_trim(raw)
        .to_uppercase()
        .chars()
        .filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        .collect();
    if upper.is_empty() {
        return Vec::new();
    }
    let mut tokens = vec![upper.to_lowercase()];
    for suffix in ["USDT", "USDC", "BUSD", "PERP"] {
        if upper.len() > suffix.len() && upper.ends_with(suffix) {
            tokens.push(upper[..upper.len() - suffix.len()].to_lowercase());
        }
    }
    let mut seen = HashSet::new();
    tokens
        .into_iter()
        .filter(|t| seen.insert(t.clone()))
        .filter(|t| t.chars().count() >= 2)
        .collect()
}

/// `normalizeSessionTokens`: fold case, whitespace, `_` and `-`, then map
/// the known UTC sessions to their spellings; anything else keeps its raw
/// trimmed lowercase form.
fn normalize_session_tokens(raw: Option<&str>) -> Vec<String> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let lowered = js_trim(raw).to_lowercase();
    let folded: String = lowered
        .chars()
        .filter(|c| !(*c == '_' || *c == '-' || is_js_whitespace(*c)))
        .collect();
    if folded.is_empty() {
        return Vec::new();
    }
    let tokens: &[&str] = match folded.as_str() {
        "newyork" | "ny" => &["newyork", "new york", "ny"],
        "london" => &["london"],
        "asia" => &["asia"],
        "late" => &["late"],
        _ => return vec![js_trim(raw).to_lowercase()],
    };
    tokens.iter().map(|t| t.to_string()).collect()
}

/// `normalizeRegimeTokens`: the head before `:`, lowercased, expanded to
/// its synonyms.
fn normalize_regime_tokens(raw: Option<&str>) -> Vec<String> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let lowered = js_trim(raw).to_lowercase();
    let head = js_trim(lowered.split(':').next().unwrap_or("")).to_string();
    if head.is_empty() {
        return Vec::new();
    }
    let tokens: &[&str] = match head.as_str() {
        "range" | "ranging" => &["range", "ranging", "chop"],
        "chop" | "choppy" => &["chop", "choppy", "range"],
        "trend" | "trending" => &["trend", "trending"],
        "bull" | "bullish" => &["bull", "bullish", "uptrend"],
        "bear" | "bearish" => &["bear", "bearish", "downtrend"],
        _ => return vec![head],
    };
    tokens.iter().map(|t| t.to_string()).collect()
}

// ── MEMORY.md parsing ────────────────────────────────────────────────────

/// One bullet/paragraph of MEMORY.md.
#[derive(Debug, Clone, PartialEq)]
struct MemoryBlockItem {
    id: String,
    day: String,
    body: String,
}

/// `ENTRY_HEAD_RE = /^##\s+\[(\d{4}-\d{2}-\d{2})\]\s*$/` applied to a trimmed
/// line. Hand-parsed because JS `\s` and `\d` are not Rust regex's.
fn parse_entry_head(line: &str) -> Option<String> {
    let trimmed = js_trim(line);
    let rest = trimmed.strip_prefix("##")?;
    let first = rest.chars().next()?;
    if !is_js_whitespace(first) {
        return None;
    }
    let rest = js_trim(rest).strip_prefix('[')?;
    let date = rest.get(0..10)?;
    let bytes = date.as_bytes();
    if !(bytes[0..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[7] == b'-'
        && bytes[8..10].iter().all(u8::is_ascii_digit))
    {
        return None;
    }
    let rest = rest.get(10..)?.strip_prefix(']')?;
    if !js_trim_end(rest).is_empty() {
        return None;
    }
    Some(date.to_string())
}

/// `BULLET_LINE_RE = /^\s*[-*]\s+(.+)$/`: leading JS whitespace, a marker,
/// at least one JS whitespace, then a non-empty tail with no line terminator
/// (the JS `.` excludes them and `$` is end-of-input). Returns the capture.
fn parse_bullet(line: &str) -> Option<&str> {
    let mut chars = line.char_indices().peekable();
    while chars.peek().is_some_and(|(_, c)| is_js_whitespace(*c)) {
        chars.next();
    }
    match chars.next() {
        Some((_, '-')) | Some((_, '*')) => {}
        _ => return None,
    }
    let mut saw_whitespace = false;
    while chars.peek().is_some_and(|(_, c)| is_js_whitespace(*c)) {
        saw_whitespace = true;
        chars.next();
    }
    if !saw_whitespace {
        return None;
    }
    let start = chars.peek().map_or(line.len(), |(i, _)| *i);
    let rest = &line[start..];
    if rest.is_empty() || rest.chars().any(is_js_line_terminator) {
        return None;
    }
    Some(rest)
}

/// `raw.split(/\r?\n/)`: split on LF and eat one CR before each LF.
fn split_js_lines(s: &str) -> Vec<String> {
    let parts: Vec<&str> = s.split('\n').collect();
    let last = parts.len().saturating_sub(1);
    parts
        .into_iter()
        .enumerate()
        .map(|(i, part)| {
            if i < last {
                part.strip_suffix('\r').unwrap_or(part).to_string()
            } else {
                part.to_string()
            }
        })
        .collect()
}

/// `parseMemoryMdBlocks`: split MEMORY.md into dated (or preamble) blocks,
/// then into bullet/paragraph chunks.
fn parse_memory_md_blocks(memory_md: &str) -> Vec<MemoryBlockItem> {
    let raw = js_trim(memory_md);
    if raw.is_empty() {
        return Vec::new();
    }
    let mut blocks: Vec<(String, Vec<String>)> = Vec::new();
    let mut current: Option<usize> = None;
    for line in split_js_lines(raw) {
        if let Some(day) = parse_entry_head(&line) {
            blocks.push((day, Vec::new()));
            current = Some(blocks.len() - 1);
            continue;
        }
        if current.is_none() {
            if js_trim(&line).is_empty() {
                continue;
            }
            blocks.push((String::new(), Vec::new()));
            current = Some(blocks.len() - 1);
        }
        blocks[current.expect("current block")].1.push(line);
    }

    let mut items = Vec::new();
    for (block_idx, (day, lines)) in blocks.iter().enumerate() {
        let mut chunks: Vec<String> = Vec::new();
        let mut active = String::new();
        let mut in_bullet = false;
        for line in lines {
            let trimmed = js_trim(line);
            if trimmed.is_empty() {
                if !js_trim(&active).is_empty() {
                    chunks.push(js_trim(&active).to_string());
                    active.clear();
                    in_bullet = false;
                }
                continue;
            }
            if let Some(captured) = parse_bullet(line) {
                if !js_trim(&active).is_empty() {
                    chunks.push(js_trim(&active).to_string());
                }
                active = js_trim(captured).to_string();
                in_bullet = true;
            } else if in_bullet && line.starts_with(is_js_whitespace) {
                active.push(' ');
                active.push_str(trimmed);
            } else if !in_bullet && !active.is_empty() {
                active.push(' ');
                active.push_str(trimmed);
            } else {
                if !js_trim(&active).is_empty() {
                    chunks.push(js_trim(&active).to_string());
                }
                active = trimmed.to_string();
                in_bullet = false;
            }
        }
        if !js_trim(&active).is_empty() {
            chunks.push(js_trim(&active).to_string());
        }
        for (item_idx, body) in chunks.into_iter().enumerate() {
            items.push(MemoryBlockItem {
                id: format!(
                    "memory:{}:{}:{}",
                    if day.is_empty() { "preamble" } else { day },
                    block_idx,
                    item_idx
                ),
                day: day.clone(),
                body,
            });
        }
    }
    items
}

// ── snippet clipping ─────────────────────────────────────────────────────

/// `clipSnippet`: flatten whitespace, keep `maxLen` UTF-16 units, otherwise
/// cut at `maxLen - 1`, trim the end and append an ellipsis.
fn clip_snippet(text: &str, max_len: usize) -> String {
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

// ── numbers and dates ────────────────────────────────────────────────────

/// `Number.prototype.toFixed` as V8 computes it: round the exact binary
/// value to `digits` decimals, exact ties away from zero. Rust's
/// `format!("{:.n}", x)` rounds ties to even, so the decision is made on the
/// exact 1100-digit expansion instead (a finite f64 never needs more than
/// 1074 fraction digits).
fn js_to_fixed(value: f64, digits: usize) -> String {
    if !value.is_finite() || value.abs() >= 1e21 {
        return js_number_to_string(value);
    }
    let negative = value < 0.0;
    let exact = format!("{:.*}", 1100, value.abs());
    let (int_part, frac_part) = exact.split_once('.').unwrap_or((exact.as_str(), ""));
    let mut kept: Vec<u8> = int_part
        .bytes()
        .chain(frac_part.bytes().take(digits))
        .collect();
    let mut tail = frac_part.bytes().skip(digits);
    let round_up = match tail.next() {
        Some(b'5') => true,
        Some(d) => d > b'5',
        None => false,
    };
    if round_up {
        let mut i = kept.len();
        loop {
            if i == 0 {
                kept.insert(0, b'1');
                break;
            }
            i -= 1;
            if kept[i] == b'9' {
                kept[i] = b'0';
            } else {
                kept[i] += 1;
                break;
            }
        }
    }
    let split = kept.len() - digits;
    let int_str = String::from_utf8(kept[..split].to_vec()).expect("ascii digits");
    let frac_str = String::from_utf8(kept[split..].to_vec()).expect("ascii digits");
    let sign = if negative { "-" } else { "" };
    if digits == 0 {
        format!("{sign}{int_str}")
    } else {
        format!("{sign}{int_str}.{frac_str}")
    }
}

/// Days since 1970-01-01 to a proleptic Gregorian date (Howard Hinnant's
/// `civil_from_days`), astronomical year numbering (year 0 exists).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m as u32, d as u32)
}

/// `new Date(ms).toISOString()`. TimeClip truncates toward zero and rejects
/// `|ms| > 8.64e15`; the TS call throws RangeError there, the port returns
/// `""` (an unrepresentable date is not a crash in a pure selector).
fn iso_from_epoch_ms(ms: f64) -> String {
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return String::new();
    }
    let ms = ms.trunc() as i64;
    let days = ms.div_euclid(86_400_000);
    let mut rest = ms.rem_euclid(86_400_000);
    let hour = rest / 3_600_000;
    rest %= 3_600_000;
    let minute = rest / 60_000;
    rest %= 60_000;
    let second = rest / 1_000;
    let milli = rest % 1_000;
    let (year, month, day) = civil_from_days(days);
    let year_text = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", -year)
    } else {
        format!("+{year:06}")
    };
    format!("{year_text}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{milli:03}Z")
}

// ── JS Math on the budget ────────────────────────────────────────────────

/// `Math.min` / `Math.max` PROPAGATE NaN; Rust's `f64::min`/`max` return the
/// other operand instead.
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

/// `Array.prototype.slice`'s ToIntegerOrInfinity on the already-clamped
/// budget: NaN is 0, fractions truncate, negatives are 0.
fn to_slice_index(value: f64) -> usize {
    if value.is_nan() {
        return 0;
    }
    let v = value.trunc();
    if v <= 0.0 {
        0
    } else if v >= usize::MAX as f64 {
        usize::MAX
    } else {
        v as usize
    }
}

// ── selector: pre-turn memories ─────────────────────────────────────────

/// A scored candidate before ranking.
struct Candidate {
    id: String,
    source: MemoryRecallSource,
    search_text: String,
    display_text: String,
    updated_at: String,
}

/// `selectPreTurnMemories`: up to `maxItems` (default 3, cap 8) context
/// matches from MEMORY.md and profile entries, ranked by score, then newer
/// `updatedAt`, then id.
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

// ── selector: failure episodes ──────────────────────────────────────────

/// `UNSTATED_DECLINE_RE = /without a stated reason\.?$/i`: a decline with no
/// real reason is noise, not a lesson.
fn is_unstated_decline(reason: &str) -> bool {
    let lower = reason.to_lowercase();
    lower.ends_with("without a stated reason.") || lower.ends_with("without a stated reason")
}

/// `selectFailureEpisodes`: up to `maxItems` (default 2, cap 4) explicit
/// declines and immediate stop-outs matching the context, ranked by score,
/// then newer `at`, then id.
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
// ── tests ─────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../tests/fixtures/memory_recall.json"))
            .expect("memory_recall.json parses")
    }

    fn cases<'a>(fx: &'a Value, prefix: &'a str) -> impl Iterator<Item = &'a Value> + 'a {
        fx["cases"]
            .as_array()
            .expect("cases array")
            .iter()
            .filter(move |c| {
                c["name"]
                    .as_str()
                    .is_some_and(|name| name.starts_with(prefix))
            })
    }

    #[test]
    fn pre_turn_memory_recall_matches_every_fixture_case() {
        let fx = fixture();
        let mut seen = 0;
        for c in cases(&fx, "preturn-") {
            seen += 1;
            let input: PreTurnMemoryRecallInput =
                serde_json::from_value(c["input"].clone()).expect("preturn input");
            let expected: PreTurnMemoryRecallResult =
                serde_json::from_value(c["expected"].clone()).expect("preturn expected");
            assert_eq!(select_pre_turn_memories(&input), expected, "{}", c["name"]);
        }
        assert_eq!(seen, 29, "every pre-turn fixture case ran");
    }

    #[test]
    fn failure_episode_recall_matches_every_fixture_case() {
        let fx = fixture();
        let mut seen = 0;
        for c in cases(&fx, "failure-") {
            seen += 1;
            let input: FailureEpisodeRecallInput =
                serde_json::from_value(c["input"].clone()).expect("failure input");
            let expected: FailureEpisodeRecallResult =
                serde_json::from_value(c["expected"].clone()).expect("failure expected");
            assert_eq!(select_failure_episodes(&input), expected, "{}", c["name"]);
        }
        assert_eq!(seen, 25, "every failure fixture case ran");
    }

    #[test]
    fn js_whitespace_is_the_ecmascript_set() {
        // U+0085 NEL is Rust whitespace but not JS whitespace.
        assert_eq!(js_trim("\u{0085}x\u{0085}"), "\u{0085}x\u{0085}");
        // U+FEFF is JS whitespace but not Rust whitespace.
        assert_eq!(js_trim("\u{FEFF}x\u{FEFF}"), "x");
        assert_eq!(collapse_js_whitespace("a \t\n b"), "a b");
        assert_eq!(collapse_js_whitespace("a  "), "a ");
    }

    #[test]
    fn utf16_helpers_match_javascript() {
        assert_eq!(utf16_len("abc"), 3);
        assert_eq!(utf16_len("😀"), 2);
        assert_eq!(utf16_slice_lossy("a😀b", 2), "a\u{FFFD}");
        assert_eq!(utf16_slice_lossy("a😀b", 3), "a😀");
        // JS code-unit order puts a surrogate pair before U+E000; Rust's
        // byte order (code points) puts it after.
        assert_eq!(utf16_cmp("\u{1F600}", "\u{E000}"), Ordering::Less);
        assert_eq!("\u{1F600}".cmp("\u{E000}"), Ordering::Greater);
    }

    #[test]
    fn to_fixed_matches_v8() {
        assert_eq!(js_to_fixed(1.125, 2), "1.13");
        assert_eq!(js_to_fixed(-1.125, 2), "-1.13");
        assert_eq!(js_to_fixed(0.125, 2), "0.13");
        assert_eq!(js_to_fixed(-0.125, 2), "-0.13");
        // Binary values just below the decimal tie round down.
        assert_eq!(js_to_fixed(2.675, 2), "2.67");
        assert_eq!(js_to_fixed(1.005, 2), "1.00");
        assert_eq!(js_to_fixed(-0.001, 2), "-0.00");
        assert_eq!(js_to_fixed(-0.0, 2), "0.00");
        assert_eq!(js_to_fixed(1e21, 2), "1e+21");
        assert_eq!(js_to_fixed(f64::NAN, 2), "NaN");
    }

    #[test]
    fn iso_dates_match_javascript() {
        assert_eq!(iso_from_epoch_ms(0.0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_epoch_ms(-1.0), "1969-12-31T23:59:59.999Z");
        assert_eq!(
            iso_from_epoch_ms(2_000_000_000_000.0),
            "2033-05-18T03:33:20.000Z"
        );
        // TimeClip truncates toward zero.
        assert_eq!(iso_from_epoch_ms(1.5), "1970-01-01T00:00:00.001Z");
        // Beyond TimeClip the TS throws; the port refuses quietly.
        assert_eq!(iso_from_epoch_ms(8.64e15 + 1.0), "");
    }

    #[test]
    fn token_and_cue_matching_uses_js_boundaries() {
        assert!(contains_word_or_token("btc-usdt", "btc"));
        assert!(!contains_word_or_token("btcxusdt", "btc"));
        assert!(!contains_word_or_token("xbtc", "btc"));
        assert!(!contains_word_or_token("anything", ""));
        assert!(has_autopsy_cue("never chase"));
        assert!(has_autopsy_cue("stop-out review"));
        assert!(!has_autopsy_cue("rules"));
    }

    #[test]
    fn entry_heads_and_bullets_follow_the_js_regexes() {
        assert_eq!(
            parse_entry_head("## [2026-10-01]"),
            Some("2026-10-01".to_string())
        );
        assert_eq!(
            parse_entry_head("  ##\t[2026-10-01]  "),
            Some("2026-10-01".to_string())
        );
        assert_eq!(parse_entry_head("##[2026-10-01]"), None);
        assert_eq!(parse_entry_head("## [2026-1-1]"), None);
        assert_eq!(parse_entry_head("### [2026-10-01]"), None);
        assert_eq!(parse_bullet("- hello"), Some("hello"));
        assert_eq!(parse_bullet("*  hello "), Some("hello "));
        assert_eq!(parse_bullet("-hello"), None);
        assert_eq!(parse_bullet("- "), None);
        assert_eq!(parse_bullet("- x\r"), None);
    }
}
