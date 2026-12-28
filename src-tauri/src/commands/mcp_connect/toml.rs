//! Codex keeps its servers in a TOML file. It is changed line by line, because a TOML library would
//! rewrite the comments and the order.

use super::{mcp_command_entry, strip_utf8_bom};

/// What a character on a line is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Part {
    Plain,
    Quoted,
    /// A quote or a backslash, which is not part of the text.
    Mark,
}

fn parts_of(line: &str) -> impl Iterator<Item = (usize, char, Part)> + '_ {
    let mut quote: Option<char> = None;
    let mut is_escaped = false;
    line.char_indices().map(move |(at, ch)| {
        let part = match (quote, ch) {
            _ if is_escaped => {
                is_escaped = false;
                Part::Quoted
            }
            (Some('"'), '\\') => {
                is_escaped = true;
                Part::Mark
            }
            (Some(open), _) if ch == open => {
                quote = None;
                Part::Mark
            }
            (None, '"' | '\'') => {
                quote = Some(ch);
                Part::Mark
            }
            (Some(_), _) => Part::Quoted,
            (None, _) => Part::Plain,
        };
        (at, ch, part)
    })
}

fn strip_toml_comment(line: &str) -> &str {
    let comment = parts_of(line).find(|(_, ch, part)| *ch == '#' && *part == Part::Plain);
    comment.map_or(line, |(at, _, _)| &line[..at])
}

/// How many more `[` than `]` a line has. Comments must be removed already.
fn bracket_depth_delta(uncommented: &str) -> i32 {
    parts_of(uncommented)
        .map(|(_, ch, part)| match (part, ch) {
            (Part::Plain, '[') => 1,
            (Part::Plain, ']') => -1,
            _ => 0,
        })
        .sum()
}

/// Split a TOML key into its parts without quotes, as in `mcp_servers . "august" . command`.
fn parse_toml_key_parts(lhs: &str) -> Vec<String> {
    let mut parts = vec![String::new()];
    for (_, ch, part) in parts_of(lhs) {
        match part {
            Part::Plain if ch == '.' => parts.push(String::new()),
            Part::Mark => {}
            _ => parts.last_mut().expect("never empty").push(ch),
        }
    }
    if parts.last().is_some_and(|tail| tail.trim().is_empty()) {
        parts.pop();
    }
    parts.iter().map(|part| part.trim().to_owned()).collect()
}

#[derive(Debug, PartialEq, Eq)]
enum TomlSectionHeader {
    Table(Vec<String>),
    ArrayOfTables,
}

/// Read a TOML header, `[table]` or `[[array_of_tables]]`. Both must be known, or a merge would
/// delete the second kind.
fn parse_toml_section_header(line: &str) -> Option<TomlSectionHeader> {
    let clean = strip_toml_comment(line).trim();
    if clean.starts_with("[[") && clean.ends_with("]]") && clean.len() > 4 {
        return Some(TomlSectionHeader::ArrayOfTables);
    }
    if !clean.starts_with('[') || !clean.ends_with(']') || clean.starts_with("[[") {
        return None;
    }
    let inner = clean[1..clean.len() - 1].trim();
    if inner.is_empty() {
        return None;
    }
    let parts = inner
        .split('.')
        .map(|seg| {
            let t = seg.trim();
            t.strip_prefix('"')
                .and_then(|x| x.strip_suffix('"'))
                .or_else(|| t.strip_prefix('\'').and_then(|x| x.strip_suffix('\'')))
                .unwrap_or(t)
                .to_owned()
        })
        .collect::<Vec<_>>();
    Some(TomlSectionHeader::Table(parts))
}

/// The part of the file a line is in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Place {
    /// `[mcp_servers.august]`
    August,
    /// `[mcp_servers]`
    McpServers,
    Other,
}

impl Place {
    fn after(header: &TomlSectionHeader) -> Self {
        let TomlSectionHeader::Table(parts) = header else { return Place::Other };
        match parts.iter().map(String::as_str).collect::<Vec<_>>()[..] {
            ["mcp_servers", "august"] => Place::August,
            ["mcp_servers"] => Place::McpServers,
            _ => Place::Other,
        }
    }
}

fn toml_key_parts(line: &str) -> Option<(Vec<String>, &str)> {
    let clean = strip_toml_comment(line).trim();
    if clean.is_empty() || clean.starts_with('[') {
        return None;
    }
    let (lhs, rhs) = clean.split_once('=')?;
    let parts = parse_toml_key_parts(lhs);
    if parts.is_empty() {
        return None;
    }
    Some((parts, rhs.trim()))
}

/// Whether a key sets up August without a `[mcp_servers.august]` table.
fn is_august_inline_or_dotted_key(place: Place, parts: &[String]) -> bool {
    match parts {
        [first, ..] if place == Place::McpServers && first == "august" => true,
        [first, second, ..] => first == "mcp_servers" && second == "august",
        _ => false,
    }
}

/// Follow whether a line opens or closes a multi-line string (`"""` or `'''`). Comments must be
/// removed already. `'"""'` opens nothing.
fn update_multiline_state(uncommented: &str, in_multiline: &mut Option<&'static str>) {
    let bytes = uncommented.as_bytes();
    let mut i = 0;
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;

    while i < bytes.len() {
        if let Some(delim) = *in_multiline {
            if uncommented[i..].starts_with(delim) {
                *in_multiline = None;
                i += 3;
                continue;
            }
            if delim == "\"\"\"" && bytes[i] == b'\\' {
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if escaped {
            escaped = false;
            i += 1;
            continue;
        }
        if in_double {
            if bytes[i] == b'\\' {
                escaped = true;
            } else if bytes[i] == b'"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        if in_single {
            if bytes[i] == b'\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }
        if uncommented[i..].starts_with("\"\"\"") {
            *in_multiline = Some("\"\"\"");
            i += 3;
            continue;
        }
        if uncommented[i..].starts_with("'''") {
            *in_multiline = Some("'''");
            i += 3;
            continue;
        }
        if bytes[i] == b'"' {
            in_double = true;
        } else if bytes[i] == b'\'' {
            in_single = true;
        }
        i += 1;
    }
}

pub(super) fn is_toml_connected_str(raw: &str) -> bool {
    let mut in_multiline: Option<&'static str> = None;
    let mut place = Place::Other;
    for line in strip_utf8_bom(raw).lines() {
        if let Some(delim) = in_multiline {
            if line.contains(delim) {
                in_multiline = None;
            }
            continue;
        }
        if let Some(header) = parse_toml_section_header(line) {
            place = Place::after(&header);
        } else if let Some((parts, _)) = toml_key_parts(line) {
            if is_august_inline_or_dotted_key(place, &parts) {
                return true;
            }
        }
        if place == Place::August {
            return true;
        }
        update_multiline_state(strip_toml_comment(line), &mut in_multiline);
    }
    false
}

fn toml_quote(s: &str) -> String {
    let escaped = s.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

/// The new file, built line by line.
struct CodexMerge {
    /// The table to write: its header, `command` and `args`.
    table: [String; 3],
    out: Vec<String>,
    /// The other lines of the old August table. They are written after the new `args`.
    extras: Vec<String>,
    place: Place,
    has_august: bool,
    /// Inside the old `command` or `args`, which is left out.
    in_old_value: bool,
    /// How many `[` of the old value are still open.
    old_value_depth: i32,
    in_multiline: Option<&'static str>,
}

impl CodexMerge {
    fn add(&mut self, line: &str) -> Result<(), String> {
        if let Some(delim) = self.in_multiline {
            self.keep(line);
            if line.contains(delim) {
                self.in_multiline = None;
                self.end_old_value_when_closed();
            }
            return Ok(());
        }

        let uncommented = strip_toml_comment(line);
        if self.old_value_depth > 0 {
            self.skip_old_value(uncommented);
            return Ok(());
        }
        if let Some(header) = parse_toml_section_header(line) {
            self.start_section(&header, line);
            return Ok(());
        }
        if let Some((parts, value)) = toml_key_parts(line) {
            if self.place == Place::August {
                if matches!(&parts[..], [key] if key == "command" || key == "args") {
                    self.in_old_value = true;
                    self.skip_old_value(value);
                    return Ok(());
                }
            } else if is_august_inline_or_dotted_key(self.place, &parts) {
                return Err(
                    "existing Codex config declares mcp_servers.august using inline/dotted syntax (refusing to duplicate key — edit config.toml directly)"
                        .to_owned(),
                );
            }
        }
        if self.place != Place::August || !line.trim().is_empty() {
            self.keep(line);
        }
        // Without its comment, so that a `"""` in one opens nothing.
        update_multiline_state(uncommented, &mut self.in_multiline);
        Ok(())
    }

    fn keep(&mut self, line: &str) {
        if self.place != Place::August {
            self.out.push(line.to_owned());
        } else if !self.in_old_value {
            self.extras.push(line.to_owned());
        }
    }

    fn skip_old_value(&mut self, uncommented: &str) {
        self.old_value_depth = (self.old_value_depth + bracket_depth_delta(uncommented)).max(0);
        update_multiline_state(uncommented, &mut self.in_multiline);
        self.end_old_value_when_closed();
    }

    fn end_old_value_when_closed(&mut self) {
        if self.old_value_depth == 0 && self.in_multiline.is_none() {
            self.in_old_value = false;
        }
    }

    fn start_section(&mut self, header: &TomlSectionHeader, line: &str) {
        self.in_old_value = false;
        let place = Place::after(header);
        if place == Place::August {
            self.has_august = true;
        } else {
            if self.place == Place::August {
                self.write_august();
                self.out.push(String::new());
            }
            self.out.push(line.to_owned());
        }
        self.place = place;
    }

    fn write_august(&mut self) {
        self.out.extend(self.table.iter().cloned());
        while self.extras.last().is_some_and(|line| line.trim().is_empty()) {
            self.extras.pop();
        }
        self.out.append(&mut self.extras);
    }

    fn finish(mut self) -> String {
        if !self.has_august && self.out.last().is_some_and(|line| !line.is_empty()) {
            self.out.push(String::new());
        }
        if !self.has_august || self.place == Place::August {
            self.write_august();
        }
        let mut text = self.out.join("\n");
        if !text.ends_with('\n') {
            text.push('\n');
        }
        text
    }
}

/// Add August to Codex's `config.toml` by replacing `command` and `args` in `[mcp_servers.august]`.
/// Everything else stays. Refuses when `august` is written as an inline table or dotted key,
/// because the result would have the key twice.
pub(super) fn merge_codex_toml_config(existing: Option<&str>, mcp_path: &str) -> Result<String, String> {
    let (command, args) = mcp_command_entry(mcp_path);
    let args: Vec<String> = args.iter().map(|arg| toml_quote(arg)).collect();
    let mut merge = CodexMerge {
        table: [
            "[mcp_servers.august]".to_owned(),
            format!("command = {}", toml_quote(&command)),
            format!("args = [{}]", args.join(", ")),
        ],
        out: Vec::new(),
        extras: Vec::new(),
        place: Place::Other,
        has_august: false,
        in_old_value: false,
        old_value_depth: 0,
        in_multiline: None,
    };
    let old = existing.map(strip_utf8_bom).filter(|text| !text.trim().is_empty());
    for line in old.unwrap_or_default().lines() {
        merge.add(line)?;
    }
    Ok(merge.finish())
}
