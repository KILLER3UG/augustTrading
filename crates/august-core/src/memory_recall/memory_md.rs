//! Reads `MEMORY.md` into entries.

use super::js_text::{is_js_line_terminator, is_js_whitespace, js_trim, js_trim_end};

/// One bullet/paragraph of MEMORY.md.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct MemoryBlockItem {
    pub id: String,
    pub day: String,
    pub body: String,
}

/// `/^##\s+\[(\d{4}-\d{2}-\d{2})\]\s*$/` on a trimmed line, with JavaScript's `\s` and `\d`.
pub(super) fn parse_entry_head(line: &str) -> Option<String> {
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

/// `/^\s*[-*]\s+(.+)$/` with JavaScript's `\s`. Returns the text of the bullet.
pub(super) fn parse_bullet(line: &str) -> Option<&str> {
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
pub(super) fn parse_memory_md_blocks(memory_md: &str) -> Vec<MemoryBlockItem> {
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
