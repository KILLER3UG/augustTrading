//! Port of `src/services/analysis/toolArgCoercionCore.ts` — pure tolerant
//! JSON parsing, tool-argument coercion, canonical argument hashing, typed
//! repair rejection payloads and the in-process coercion audit log.
//!
//! The TypeScript module stays authoritative until parity is proven:
//! `crates/august-core/tests/fixtures/tool_arg_coercion.json` is generated
//! FROM it by `scripts/export-rust-parity-fixtures.ts`, and the tests below
//! replay every case.
//!
//! JavaScript semantics handled explicitly (JS → this port):
//!  - **JSON.parse/JSON.stringify are not serde_json.** The module has its own
//!    strict JSON parser and stringifier because serde_json would reject
//!    `1e400` (JS yields `Infinity`), cannot hold `NaN`/`Infinity`/`undefined`,
//!    and spells numbers with ryu (`1e20`) where JS prints the plain decimal
//!    (`100000000000000000000`). Finite numbers are spelled by
//!    `math::js_number_to_string`; non-finite numbers are `null` inside a
//!    stringified payload, exactly like `JSON.stringify`.
//!  - **Duplicate object keys**: the last value wins but the first position is
//!    kept (JS object assignment); the fixture pins `{"a":1,"b":2,"a":3}`.
//!  - **Object key order in JSON.stringify**: array-index keys (`"0"` ..
//!    `"4294967294"`) come first in ascending numeric order, then every other
//!    key in insertion order. This is why the canonical hash of `{10,2}` is
//!    `{"2":…,"10":…}` even though `localeCompare` sorted `"10"` first.
//!  - **`localeCompare` is ICU collation**, locale-dependent and unavailable
//!    here. The port sorts by UTF-16 code unit (`utf16_cmp`); the fixture only
//!    pins pairs where collation and code-unit order agree (ASCII lowercase,
//!    digits, `a/e/é/α/日`). Keys like `"B"` vs `"a"`, `"é"` vs `"z"` or an
//!    emoji can hash differently in the two implementations.
//!  - **Strings are UTF-16 in JS, UTF-8 here**: sorting compares UTF-16 code
//!    units (a supplementary character sorts before U+E000, unlike Rust's
//!    byte order); `\uXXXX` escapes that form a valid surrogate pair become one
//!    char, while a lone surrogate becomes U+FFFD because a Rust `String`
//!    cannot hold one (JS keeps the lone half).
//!  - **`Math.max` propagates NaN**, Rust's `f64::max` ignores it
//!    (`js_math_max`); `Math.floor` matches `f64::floor`. `Math.round` is not
//!    used by this module.
//!  - **`\s`, `trim`** use the ECMAScript WhiteSpace + LineTerminator set
//!    (`is_js_whitespace`): U+0085 is not whitespace and U+FEFF is. JSON.parse
//!    itself only skips space/tab/LF/CR; the tolerant wrapper trims the wider
//!    JS set first.
//!  - **`undefined`**: object values are dropped, array elements become
//!    `null`, and `canonicalizeArgsForHash` normalizes a top-level `undefined`
//!    to `null`.
//!  - **`-0`**: JSON.parse keeps it; the canonical stringifier prints `0`
//!    (JSON.stringify does too), but the coerced argument bag keeps `-0`
//!    (the fixture tags it `{ "$number": "-0" }`).
//!  - **`/i` on the fence-language tokens** is ported as ASCII
//!    case-insensitive; JS case folding of non-ASCII (e.g. `ſ` for `s`) is not
//!    reproduced. The alternation order is kept, so `` ```jsonc `` is read as
//!    language `json` followed by `c` (a quirk the fixture pins).
//!  - **Deep nesting** is recursive with a `MAX_JSON_DEPTH` guard; V8 throws a
//!    RangeError at its own stack limit, which `parseTolerantJsonObject`
//!    catches as `null`.
//!  - `toLowerCase` is the locale-independent Unicode default mapping, the
//!    same one Rust applies. The audit log is process-global in both; Rust
//!    guards it with a `Mutex` and takes `now_ms` explicitly (the TS default is
//!    `Date.now()`).

use std::cmp::Ordering;
use std::sync::Mutex;

use crate::math::js_number_to_string;

// ── JavaScript value ──────────────────────────────────────────────────────

/// A JavaScript value: JSON plus `undefined` and non-finite numbers, with
/// objects as insertion-ordered entries so `JSON.stringify` property order
/// can be reproduced. Objects come from JSON text or serde maps; duplicate
/// keys never survive into an instance.
#[derive(Debug, Clone, PartialEq)]
pub enum JsValue {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsValue>),
    Object(Vec<(String, JsValue)>),
}

impl JsValue {
    /// The value stored under `key` when this is an object.
    pub fn get(&self, key: &str) -> Option<&JsValue> {
        match self {
            JsValue::Object(entries) => entries
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, value)| value),
            _ => None,
        }
    }

    /// The text of a string value.
    pub fn as_str(&self) -> Option<&str> {
        match self {
            JsValue::String(text) => Some(text),
            _ => None,
        }
    }

    /// The numeric value of a number value.
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            JsValue::Number(number) => Some(*number),
            _ => None,
        }
    }
}

impl From<serde_json::Value> for JsValue {
    fn from(value: serde_json::Value) -> Self {
        match value {
            serde_json::Value::Null => JsValue::Null,
            serde_json::Value::Bool(flag) => JsValue::Bool(flag),
            serde_json::Value::Number(number) => {
                JsValue::Number(number.as_f64().unwrap_or(f64::NAN))
            }
            serde_json::Value::String(text) => JsValue::String(text),
            serde_json::Value::Array(items) => {
                JsValue::Array(items.into_iter().map(JsValue::from).collect())
            }
            serde_json::Value::Object(map) => JsValue::Object(
                map.into_iter()
                    .map(|(key, value)| (key, JsValue::from(value)))
                    .collect(),
            ),
        }
    }
}

// ── JavaScript string primitives ─────────────────────────────────────────

/// ECMAScript `WhiteSpace` + `LineTerminator`: what `\s`, `trim` and
/// `trimEnd` match. Deliberately not `char::is_whitespace`: JS does not treat
/// U+0085 NEL as whitespace, and it does treat U+FEFF as one.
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

fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

fn js_trim_end(text: &str) -> &str {
    text.trim_end_matches(is_js_whitespace)
}

/// JavaScript string ordering: lexicographic by UTF-16 code unit. (Rust's
/// `str` order is by UTF-8 bytes, which is code-point order and differs for a
/// supplementary character against a BMP one above U+E000.) This stands in
/// for `localeCompare`, which is ICU collation (see the module docs).
fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `Math.max(a, b)`: NaN wins over every other operand, unlike `f64::max`.
fn js_math_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a >= b {
        a
    } else {
        b
    }
}

// ── JSON.stringify ───────────────────────────────────────────────────────

/// `ToString(Number)` is `math::js_number_to_string`; a string is quoted with
/// the JSON escape set (control characters as `\u00XX`, everything else
/// literal). Lone surrogates are impossible in a Rust `String`; JS escapes
/// them as `\udXXX`.
fn write_json_string(text: &str, out: &mut String) {
    out.push('"');
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{9}' => out.push_str("\\t"),
            '\u{A}' => out.push_str("\\n"),
            '\u{C}' => out.push_str("\\f"),
            '\u{D}' => out.push_str("\\r"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// A canonical array index (`"0"` .. `"4294967294"`): the keys JS orders
/// first and numerically. `"4294967295"` (2^32 − 1) is NOT one.
fn array_index(key: &str) -> Option<u32> {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 10 {
        return None;
    }
    if bytes[0] == b'0' && bytes.len() > 1 {
        return None;
    }
    if !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let value: u64 = key.parse().ok()?;
    if value < u32::MAX as u64 {
        Some(value as u32)
    } else {
        None
    }
}

fn write_json(value: &JsValue, out: &mut String) -> Option<()> {
    match value {
        JsValue::Undefined => return None,
        JsValue::Null => out.push_str("null"),
        JsValue::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        JsValue::Number(number) => {
            if number.is_finite() {
                out.push_str(&js_number_to_string(*number));
            } else {
                out.push_str("null");
            }
        }
        JsValue::String(text) => write_json_string(text, out),
        JsValue::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                match item {
                    JsValue::Undefined => out.push_str("null"),
                    other => write_json(other, out)?,
                }
            }
            out.push(']');
        }
        JsValue::Object(entries) => {
            out.push('{');
            let mut first = true;
            for (key, item) in ordered_entries(entries) {
                if matches!(item, JsValue::Undefined) {
                    continue;
                }
                if !first {
                    out.push(',');
                }
                first = false;
                write_json_string(key, out);
                out.push(':');
                write_json(item, out)?;
            }
            out.push('}');
        }
    }
    Some(())
}

/// JS own-property order: array indices ascending, then the rest in
/// insertion order.
fn ordered_entries(entries: &[(String, JsValue)]) -> Vec<(&String, &JsValue)> {
    let mut indices: Vec<(u32, &String, &JsValue)> = entries
        .iter()
        .filter_map(|(key, value)| array_index(key).map(|index| (index, key, value)))
        .collect();
    indices.sort_by_key(|(index, _, _)| *index);
    let mut ordered: Vec<(&String, &JsValue)> = indices
        .into_iter()
        .map(|(_, key, value)| (key, value))
        .collect();
    ordered.extend(
        entries
            .iter()
            .filter(|(key, _)| array_index(key).is_none())
            .map(|(key, value)| (key, value)),
    );
    ordered
}

/// `JSON.stringify`: `None` is JS `undefined` (only for a top-level
/// `undefined`, or a function/symbol this value can never hold).
pub fn js_json_stringify(value: &JsValue) -> Option<String> {
    let mut out = String::new();
    write_json(value, &mut out)?;
    Some(out)
}

// ── JSON.parse ───────────────────────────────────────────────────────────

/// Guard against a stack overflow on hostile nesting. V8's own parser is
/// recursive too and throws RangeError at its stack limit.
const MAX_JSON_DEPTH: usize = 1024;

struct JsonParser<'a> {
    text: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text,
            bytes: text.as_bytes(),
            pos: 0,
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn bump(&mut self) -> Option<u8> {
        let byte = self.peek()?;
        self.pos += 1;
        Some(byte)
    }

    /// JSON.parse whitespace is only space, tab, LF and CR.
    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.pos += 1;
        }
    }

    fn expect_literal(&mut self, literal: &str) -> Option<()> {
        if self.text[self.pos..].starts_with(literal) {
            self.pos += literal.len();
            Some(())
        } else {
            None
        }
    }

    fn parse_value(&mut self, depth: usize) -> Option<JsValue> {
        if depth > MAX_JSON_DEPTH {
            return None;
        }
        match self.peek()? {
            b'n' => {
                self.expect_literal("null")?;
                Some(JsValue::Null)
            }
            b't' => {
                self.expect_literal("true")?;
                Some(JsValue::Bool(true))
            }
            b'f' => {
                self.expect_literal("false")?;
                Some(JsValue::Bool(false))
            }
            b'"' => self.parse_string().map(JsValue::String),
            b'[' => self.parse_array(depth),
            b'{' => self.parse_object(depth),
            b'-' | b'0'..=b'9' => self.parse_number().map(JsValue::Number),
            _ => None,
        }
    }

    fn parse_string(&mut self) -> Option<String> {
        if self.bump()? != b'"' {
            return None;
        }
        let mut out = String::new();
        loop {
            match self.peek()? {
                b'"' => {
                    self.pos += 1;
                    return Some(out);
                }
                b'\\' => {
                    self.pos += 1;
                    match self.bump()? {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let unit = self.parse_hex4()?;
                            if (0xD800..=0xDBFF).contains(&unit) {
                                // A high surrogate: pair it with a following
                                // \uDC00-\uDFFF escape when there is one.
                                let save = self.pos;
                                if self.peek() == Some(b'\\') {
                                    self.pos += 1;
                                    if self.peek() == Some(b'u') {
                                        self.pos += 1;
                                        if let Some(low) = self.parse_hex4() {
                                            if (0xDC00..=0xDFFF).contains(&low) {
                                                let combined = 0x10000
                                                    + (((unit - 0xD800) as u32) << 10)
                                                    + (low - 0xDC00) as u32;
                                                out.push(
                                                    char::from_u32(combined)
                                                        .unwrap_or('\u{FFFD}'),
                                                );
                                                continue;
                                            }
                                        }
                                    }
                                }
                                self.pos = save;
                                // JS keeps the lone half; a Rust String cannot.
                                out.push('\u{FFFD}');
                            } else if (0xDC00..=0xDFFF).contains(&unit) {
                                out.push('\u{FFFD}');
                            } else {
                                out.push(char::from_u32(unit as u32).unwrap_or('\u{FFFD}'));
                            }
                        }
                        _ => return None,
                    }
                }
                byte if byte < 0x20 => return None,
                _ => {
                    let ch = self.text[self.pos..].chars().next()?;
                    out.push(ch);
                    self.pos += ch.len_utf8();
                }
            }
        }
    }

    fn parse_hex4(&mut self) -> Option<u16> {
        let mut value: u16 = 0;
        for _ in 0..4 {
            let digit = (self.bump()? as char).to_digit(16)? as u16;
            value = value * 16 + digit;
        }
        Some(value)
    }

    fn parse_number(&mut self) -> Option<f64> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek()? {
            b'0' => self.pos += 1,
            b'1'..=b'9' => {
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return None,
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        Some(parse_js_numeric_literal(&self.text[start..self.pos]))
    }

    fn parse_array(&mut self, depth: usize) -> Option<JsValue> {
        self.pos += 1; // [
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Some(JsValue::Array(items));
        }
        loop {
            self.skip_ws();
            items.push(self.parse_value(depth + 1)?);
            self.skip_ws();
            match self.peek()? {
                b',' => self.pos += 1,
                b']' => {
                    self.pos += 1;
                    return Some(JsValue::Array(items));
                }
                _ => return None,
            }
        }
    }

    fn parse_object(&mut self, depth: usize) -> Option<JsValue> {
        self.pos += 1; // {
        let mut entries: Vec<(String, JsValue)> = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Some(JsValue::Object(entries));
        }
        loop {
            self.skip_ws();
            if self.peek()? != b'"' {
                return None;
            }
            let key = self.parse_string()?;
            self.skip_ws();
            if self.bump()? != b':' {
                return None;
            }
            self.skip_ws();
            let value = self.parse_value(depth + 1)?;
            // JS assignment: the last value wins, the first position stays.
            if let Some(slot) = entries.iter_mut().find(|(k, _)| *k == key) {
                slot.1 = value;
            } else {
                entries.push((key, value));
            }
            self.skip_ws();
            match self.peek()? {
                b',' => self.pos += 1,
                b'}' => {
                    self.pos += 1;
                    return Some(JsValue::Object(entries));
                }
                _ => return None,
            }
        }
    }
}

/// `JSON.parse` for text already known to be JSON-shaped: strict grammar,
/// duplicate keys last-wins, numbers as f64 (overflow becomes Infinity,
/// `-0` keeps its sign), `\u` escapes decoded.
fn parse_js_json(text: &str) -> Option<JsValue> {
    let mut parser = JsonParser::new(text);
    parser.skip_ws();
    let value = parser.parse_value(0)?;
    parser.skip_ws();
    if parser.pos == parser.bytes.len() {
        Some(value)
    } else {
        None
    }
}

/// The numeric value of a JSON number literal (or a regex-validated numeric
/// string): correctly rounded, overflow to ±Infinity, underflow to ±0, and a
/// preserved negative zero, matching `Number()`.
fn parse_js_numeric_literal(text: &str) -> f64 {
    match text.parse::<f64>() {
        Ok(value) => {
            if value == 0.0 && text.starts_with('-') {
                -0.0
            } else {
                value
            }
        }
        Err(_) => {
            // Overflow or underflow: decide from the literal itself.
            let negative = text.starts_with('-');
            let body = text.trim_start_matches(|c| c == '-' || c == '+');
            let mut mantissa = body;
            let mut exponent_negative = false;
            if let Some(index) = body.find(|c| c == 'e' || c == 'E') {
                mantissa = &body[..index];
                exponent_negative = body[index + 1..].trim_start().starts_with('-');
            }
            let nonzero = mantissa.chars().any(|c| matches!(c, '1'..='9'));
            let magnitude = if !nonzero || exponent_negative {
                0.0
            } else {
                f64::INFINITY
            };
            if negative {
                -magnitude
            } else {
                magnitude
            }
        }
    }
}

// ── markdown fences and trailing commas ──────────────────────────────────

/// Remove trailing commas before `}` or `]` outside quoted strings.
fn strip_trailing_commas_outside_strings(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_string = false;
    let mut escaped = false;
    for (index, ch) in input.char_indices() {
        if in_string {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        if ch == '"' {
            in_string = true;
            out.push(ch);
            continue;
        }
        if ch == ',' {
            let mut next = input[index + ch.len_utf8()..].chars();
            let mut drop = false;
            loop {
                match next.next() {
                    Some(c) if is_js_whitespace(c) => continue,
                    Some(c) => {
                        drop = c == '}' || c == ']';
                        break;
                    }
                    None => break,
                }
            }
            if drop {
                continue;
            }
        }
        out.push(ch);
    }
    out
}

/// `` /^```(?:json|jsonc|js|javascript|ts)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i ``:
/// the language alternation keeps its order (so `jsonc` is read as `json`
/// plus a `c` capture), and the lazy capture plus the final trim make the
/// optional newlines unobservable.
fn strip_full_fence(text: &str) -> Option<String> {
    if text.len() < 6 || !text.starts_with("```") || !text.ends_with("```") {
        return None;
    }
    let middle = &text[3..text.len() - 3];
    let lower = middle.to_ascii_lowercase();
    let mut consumed = 0;
    for language in ["json", "jsonc", "js", "javascript", "ts"] {
        if lower.starts_with(language) {
            consumed = language.len();
            break;
        }
    }
    Some(js_trim(&middle[consumed..]).to_string())
}

/// `` /^```[a-z0-9_-]*\s*/i `` on the text after the opening fence.
fn strip_open_fence_info(rest: &str) -> &str {
    let mut end = 0;
    for (index, ch) in rest.char_indices() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            end = index + ch.len_utf8();
        } else {
            break;
        }
    }
    rest[end..].trim_start_matches(is_js_whitespace)
}

/// `` /\s*```$/i ``.
fn strip_trailing_fence(text: &str) -> &str {
    match text.strip_suffix("```") {
        Some(head) => js_trim_end(head),
        None => text,
    }
}

/// Strip markdown code fences and trailing commas from streamed or
/// text-emitted JSON tool arguments.
pub fn strip_json_markdown_fences(raw: &str) -> String {
    let text = js_trim(raw);
    if text.is_empty() {
        return String::new();
    }
    let cleaned = if let Some(fenced) = strip_full_fence(text) {
        fenced
    } else if let Some(rest) = text.strip_prefix("```") {
        let rest = strip_open_fence_info(rest);
        let rest = strip_trailing_fence(rest);
        js_trim(rest).to_string()
    } else {
        text.to_string()
    };
    strip_trailing_commas_outside_strings(&cleaned)
}

/// Parse a JSON object tolerantly (markdown fences and trailing commas are
/// stripped first). A non-object payload is wrapped as `{ value: payload }`;
/// `None` is the TS `null` for text that is still not valid JSON.
pub fn parse_tolerant_json_object(raw: &str) -> Option<JsValue> {
    let cleaned = strip_json_markdown_fences(raw);
    if cleaned.is_empty() {
        return None;
    }
    let parsed = parse_js_json(&cleaned)?;
    match parsed {
        JsValue::Object(_) => Some(parsed),
        other => Some(JsValue::Object(vec![("value".to_string(), other)])),
    }
}

// ── canonical argument hashing ───────────────────────────────────────────

fn normalize_for_hash(value: &JsValue) -> JsValue {
    match value {
        JsValue::Undefined | JsValue::Null => JsValue::Null,
        JsValue::Number(number) if number.is_finite() => JsValue::Number(*number),
        JsValue::Number(number) => JsValue::String(js_number_to_string(*number)),
        JsValue::Array(items) => {
            JsValue::Array(items.iter().map(normalize_for_hash).collect())
        }
        JsValue::Object(entries) => {
            let mut kept: Vec<&(String, JsValue)> = entries
                .iter()
                .filter(|(_, item)| !matches!(item, JsValue::Undefined))
                .collect();
            kept.sort_by(|a, b| utf16_cmp(&a.0, &b.0));
            JsValue::Object(
                kept.into_iter()
                    .map(|(key, item)| (key.clone(), normalize_for_hash(item)))
                    .collect(),
            )
        }
        other => other.clone(),
    }
}

/// Deterministically sorted JSON for an argument bag, so `{a:1,b:2}` and
/// `{b:2,a:1}` hash identically while `1` and `"1"` do not.
pub fn canonicalize_args_for_hash(value: &JsValue) -> String {
    js_json_stringify(&normalize_for_hash(value)).unwrap_or_else(|| "undefined".to_string())
}

// ── tool argument coercion ──────────────────────────────────────────────

/// The coerced bag plus the audit trail of every applied coercion.
#[derive(Debug, Clone, PartialEq)]
pub struct CoercedToolArgs {
    pub args: JsValue,
    pub coercions: Vec<String>,
}

fn entry_get<'a>(entries: &'a [(String, JsValue)], key: &str) -> Option<&'a JsValue> {
    entries
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, value)| value)
}

/// JS assignment: replace in place when the key exists, else append.
fn entry_set(entries: &mut Vec<(String, JsValue)>, key: &str, value: JsValue) {
    if let Some(slot) = entries.iter_mut().find(|(k, _)| k == key) {
        slot.1 = value;
    } else {
        entries.push((key.to_string(), value));
    }
}

fn entry_remove(entries: &mut Vec<(String, JsValue)>, key: &str) {
    if let Some(index) = entries.iter().position(|(k, _)| k == key) {
        entries.remove(index);
    }
}

fn apply_aliases(
    out: &mut Vec<(String, JsValue)>,
    aliases: &[(&str, &str)],
    coercions: &mut Vec<String>,
) {
    for (from, to) in aliases {
        let target_missing = matches!(
            entry_get(out, to),
            None | Some(JsValue::Undefined)
        );
        if !target_missing {
            continue;
        }
        let source = entry_get(out, from).cloned();
        if let Some(source) = source {
            if !matches!(source, JsValue::Undefined) {
                entry_set(out, to, source);
                entry_remove(out, from);
                coercions.push(format!("alias:{from}->{to}"));
            }
        }
    }
}

fn coerce_numeric_fields(
    out: &mut Vec<(String, JsValue)>,
    fields: &[&str],
    coercions: &mut Vec<String>,
) {
    for field in fields {
        let value = entry_get(out, field).cloned();
        if let Some(value) = value {
            if let Some(number) = parse_finite_numeric_string(&value) {
                entry_set(out, field, JsValue::Number(number));
                coercions.push(format!("string->number:{field}"));
            }
        }
    }
}

fn coerce_number_array_field(
    out: &mut Vec<(String, JsValue)>,
    field: &str,
    coercions: &mut Vec<String>,
) {
    let Some(value) = entry_get(out, field).cloned() else {
        return;
    };
    match value {
        JsValue::Undefined | JsValue::Null => {}
        JsValue::Number(number) if number.is_finite() => {
            entry_set(out, field, JsValue::Array(vec![JsValue::Number(number)]));
            coercions.push(format!("scalar->array:{field}"));
        }
        JsValue::String(_) => {
            if let Some(number) = parse_finite_numeric_string(&value) {
                entry_set(out, field, JsValue::Array(vec![JsValue::Number(number)]));
                coercions.push(format!("scalar_string->array:{field}"));
            }
        }
        JsValue::Array(items) => {
            let mut changed = false;
            let next: Vec<JsValue> = items
                .into_iter()
                .map(|item| match parse_finite_numeric_string(&item) {
                    Some(number) => {
                        changed = true;
                        JsValue::Number(number)
                    }
                    None => item,
                })
                .collect();
            if changed {
                entry_set(out, field, JsValue::Array(next));
                coercions.push(format!("string_items->numbers:{field}"));
            }
        }
        _ => {}
    }
}

/// `^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$` (case-insensitive).
fn is_strict_num(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = 0;
    if index < bytes.len() && (bytes[index] == b'+' || bytes[index] == b'-') {
        index += 1;
    }
    if index < bytes.len() && bytes[index].is_ascii_digit() {
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index < bytes.len() && bytes[index] == b'.' {
            index += 1;
            while index < bytes.len() && bytes[index].is_ascii_digit() {
                index += 1;
            }
        }
    } else if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        if !(index < bytes.len() && bytes[index].is_ascii_digit()) {
            return false;
        }
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
    } else {
        return false;
    }
    if index < bytes.len() && (bytes[index] == b'e' || bytes[index] == b'E') {
        index += 1;
        if index < bytes.len() && (bytes[index] == b'+' || bytes[index] == b'-') {
            index += 1;
        }
        if !(index < bytes.len() && bytes[index].is_ascii_digit()) {
            return false;
        }
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
    }
    index == bytes.len()
}

/// `^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$`.
fn is_comma_num(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = 0;
    if index < bytes.len() && (bytes[index] == b'+' || bytes[index] == b'-') {
        index += 1;
    }
    let mut digits = 0;
    while index < bytes.len() && bytes[index].is_ascii_digit() {
        index += 1;
        digits += 1;
    }
    if !(1..=3).contains(&digits) {
        return false;
    }
    let mut groups = 0;
    while index < bytes.len() && bytes[index] == b',' {
        if index + 4 > bytes.len()
            || !bytes[index + 1..index + 4].iter().all(u8::is_ascii_digit)
        {
            return false;
        }
        index += 4;
        groups += 1;
    }
    if groups == 0 {
        return false;
    }
    if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == start {
            return false;
        }
    }
    index == bytes.len()
}

/// `Number(text)` for text a numeric regex already validated: normalize the
/// mantissa to `digits.digits` so Rust's parser sees what JS does.
fn js_string_to_number(text: &str) -> f64 {
    let trimmed = text.trim();
    let (sign, rest) = match trimmed.as_bytes().first() {
        Some(b'-') => ("-", &trimmed[1..]),
        Some(b'+') => ("", &trimmed[1..]),
        _ => ("", trimmed),
    };
    let (mantissa, exponent) = match rest.find(|c| c == 'e' || c == 'E') {
        Some(index) => (&rest[..index], &rest[index + 1..]),
        None => (rest, ""),
    };
    let (int_part, frac_part) = match mantissa.find('.') {
        Some(index) => (&mantissa[..index], &mantissa[index + 1..]),
        None => (mantissa, ""),
    };
    let int_part = if int_part.is_empty() { "0" } else { int_part };
    let frac_part = if frac_part.is_empty() { "0" } else { frac_part };
    let exponent = exponent.strip_prefix('+').unwrap_or(exponent);
    let normalized = if exponent.is_empty() {
        format!("{sign}{int_part}.{frac_part}")
    } else {
        format!("{sign}{int_part}.{frac_part}e{exponent}")
    };
    parse_js_numeric_literal(&normalized)
}

/// A string that is a finite number, after trimming (and removing thousands
/// separators). `None` for "", "abc", "NaN", "Infinity", "1e400".
fn parse_finite_numeric_string(value: &JsValue) -> Option<f64> {
    let JsValue::String(text) = value else {
        return None;
    };
    let trimmed = js_trim(text);
    if trimmed.is_empty() {
        return None;
    }
    let (cleaned, comma) = if is_strict_num(trimmed) {
        (trimmed.to_string(), false)
    } else if is_comma_num(trimmed) {
        (trimmed.to_string(), true)
    } else {
        return None;
    };
    let cleaned = if comma { cleaned.replace(',', "") } else { cleaned };
    let number = js_string_to_number(&cleaned);
    if number.is_finite() {
        Some(number)
    } else {
        None
    }
}

/// Tolerantly normalize casing aliases, numeric strings and scalar → array
/// targets for the trading tools without mutating `raw_args`.
pub fn coerce_tool_arguments(tool_name: &str, raw_args: Option<&JsValue>) -> CoercedToolArgs {
    let mut out: Vec<(String, JsValue)> = match raw_args {
        Some(JsValue::Object(entries)) => entries.clone(),
        // `{ ...rawArgs }` spreads an array into its index keys.
        Some(JsValue::Array(items)) => items
            .iter()
            .enumerate()
            .map(|(index, item)| (index.to_string(), item.clone()))
            .collect(),
        _ => Vec::new(),
    };
    let mut coercions: Vec<String> = Vec::new();

    match tool_name {
        "present_trade" => {
            apply_aliases(
                &mut out,
                &[
                    ("stop_loss", "stopLoss"),
                    ("take_profits", "takeProfits"),
                    ("risk_pct", "riskPct"),
                    ("skill_slug", "skillSlug"),
                    ("entry_price", "entry"),
                    ("entryPrice", "entry"),
                ],
                &mut coercions,
            );
            coerce_numeric_fields(&mut out, &["entry", "stopLoss", "riskPct"], &mut coercions);
            coerce_number_array_field(&mut out, "takeProfits", &mut coercions);
            if let Some(JsValue::String(direction)) = entry_get(&out, "direction").cloned() {
                let lower = js_trim(&direction).to_lowercase();
                if lower == "long" && direction != "Long" {
                    entry_set(&mut out, "direction", JsValue::String("Long".to_string()));
                    coercions.push("case:direction->Long".to_string());
                } else if lower == "short" && direction != "Short" {
                    entry_set(&mut out, "direction", JsValue::String("Short".to_string()));
                    coercions.push("case:direction->Short".to_string());
                }
            }
        }
        "paper_order" => {
            apply_aliases(
                &mut out,
                &[
                    ("entryPrice", "entry_price"),
                    ("entry", "entry_price"),
                    ("stopLoss", "stop_loss"),
                    ("takeProfits", "take_profits"),
                    ("riskPct", "risk_pct"),
                    ("notionalUsd", "notional_usd"),
                    ("positionId", "position_id"),
                    ("orderId", "order_id"),
                    ("skillSlug", "skill_slug"),
                    ("cancelIf", "cancel_if"),
                    ("closeReason", "close_reason"),
                    ("closePct", "close_pct"),
                    ("profitFade", "profit_fade"),
                    ("candleInvalidation", "candle_invalidation"),
                ],
                &mut coercions,
            );
            coerce_numeric_fields(
                &mut out,
                &[
                    "entry_price",
                    "stop_loss",
                    "risk_pct",
                    "notional_usd",
                    "leverage",
                    "close_pct",
                ],
                &mut coercions,
            );
            coerce_number_array_field(&mut out, "take_profits", &mut coercions);
            if let Some(JsValue::String(side)) = entry_get(&out, "side").cloned() {
                let lower = js_trim(&side).to_lowercase();
                if (lower == "long" || lower == "short") && side != lower {
                    entry_set(&mut out, "side", JsValue::String(lower.clone()));
                    coercions.push(format!("case:side->{lower}"));
                }
            }
        }
        "trade_math" => {
            apply_aliases(
                &mut out,
                &[
                    ("stopLoss", "stop_loss"),
                    ("takeProfits", "take_profits"),
                    ("entryPrice", "entry"),
                    ("entry_price", "entry"),
                    ("tpWeights", "tp_weights"),
                    ("equityUsd", "equity_usd"),
                    ("riskPercent", "risk_percent"),
                    ("expectedHoldHours", "expected_hold_hours"),
                ],
                &mut coercions,
            );
            coerce_numeric_fields(
                &mut out,
                &[
                    "entry",
                    "stop_loss",
                    "equity_usd",
                    "risk_percent",
                    "leverage",
                    "expected_hold_hours",
                ],
                &mut coercions,
            );
            coerce_number_array_field(&mut out, "take_profits", &mut coercions);
            coerce_number_array_field(&mut out, "tp_weights", &mut coercions);
        }
        _ => {}
    }

    CoercedToolArgs {
        args: JsValue::Object(out),
        coercions,
    }
}

// ── typed repair rejections ─────────────────────────────────────────────

/// The fields `formatTypedRepairRejection` reads. `field` and `message` are
/// absent when JS has `undefined`/`null`.
#[derive(Debug, Clone, PartialEq)]
pub struct TypedRepairRejectionInput {
    pub tool: String,
    pub error_code: String,
    pub field: Option<String>,
    pub expected_constraint: String,
    pub repair_hint: String,
    pub auto_repair_remaining: f64,
    pub message: Option<String>,
}

const EXHAUSTED_REPAIR_HINT: &str = "Auto-repair budget exhausted for this turn (autoRepairRemaining=0). Do NOT retry this tool — synthesize your verdict or Wait/decline_trade from verified data.";

/// Compact machine-readable repair payload, keeping the
/// `{tool} rejected: ...` message text for legacy substring checks.
pub fn format_typed_repair_rejection(input: &TypedRepairRejectionInput) -> String {
    let remaining = js_math_max(0.0, input.auto_repair_remaining.floor());
    let repair_hint = if remaining > 0.0 {
        input.repair_hint.clone()
    } else {
        EXHAUSTED_REPAIR_HINT.to_string()
    };
    let message = match &input.message {
        Some(message) => message.clone(),
        None => format!("{} rejected: {}", input.tool, input.expected_constraint),
    };
    let mut entries: Vec<(String, JsValue)> = vec![
        ("ok".to_string(), JsValue::Bool(false)),
        (
            "kind".to_string(),
            JsValue::String("typed_repair_rejection".to_string()),
        ),
        ("tool".to_string(), JsValue::String(input.tool.clone())),
        (
            "errorCode".to_string(),
            JsValue::String(input.error_code.clone()),
        ),
    ];
    if let Some(field) = &input.field {
        if !field.is_empty() {
            entries.push(("field".to_string(), JsValue::String(field.clone())));
        }
    }
    entries.push((
        "expectedConstraint".to_string(),
        JsValue::String(input.expected_constraint.clone()),
    ));
    entries.push(("repairHint".to_string(), JsValue::String(repair_hint)));
    entries.push((
        "autoRepairRemaining".to_string(),
        JsValue::Number(remaining),
    ));
    entries.push(("message".to_string(), JsValue::String(message)));
    js_json_stringify(&JsValue::Object(entries)).unwrap_or_default()
}

/// The stamped content plus whether it was a typed repair payload.
#[derive(Debug, Clone, PartialEq)]
pub struct StampedRejection {
    pub content: String,
    pub is_typed_repair: bool,
}

fn entry_opt_string(entries: &[(String, JsValue)], key: &str) -> Option<String> {
    match entry_get(entries, key) {
        Some(JsValue::String(text)) => Some(text.clone()),
        _ => None,
    }
}

/// Update `autoRepairRemaining` on an already-formatted typed repair payload,
/// optionally behind a prose prefix ending in a line break before `{`.
pub fn stamp_auto_repair_budget_on_rejection(
    content: &str,
    auto_repair_remaining: f64,
) -> StampedRejection {
    let rewrite = |json_text: &str| -> Option<String> {
        let parsed = parse_js_json(json_text)?;
        let JsValue::Object(entries) = parsed else {
            return None;
        };
        if entry_get(&entries, "kind")
            != Some(&JsValue::String("typed_repair_rejection".to_string()))
        {
            return None;
        }
        let tool = entry_opt_string(&entries, "tool")?;
        let error_code = entry_opt_string(&entries, "errorCode")
            .unwrap_or_else(|| "validation_failed".to_string());
        let field = entry_opt_string(&entries, "field");
        let expected_constraint = entry_opt_string(&entries, "expectedConstraint")
            .unwrap_or_else(|| "valid arguments".to_string());
        let repair_hint = entry_opt_string(&entries, "repairHint")
            .unwrap_or_else(|| "Fix the invalid field and retry once.".to_string());
        let message = entry_opt_string(&entries, "message");
        Some(format_typed_repair_rejection(&TypedRepairRejectionInput {
            tool,
            error_code,
            field,
            expected_constraint,
            repair_hint,
            auto_repair_remaining,
            message,
        }))
    };

    if let Some(direct) = rewrite(content) {
        return StampedRejection {
            content: direct,
            is_typed_repair: true,
        };
    }
    if let Some(index) = content.find("\n{") {
        if index > 0 {
            let prefix = &content[..index];
            if let Some(tail) = rewrite(&content[index + 1..]) {
                return StampedRejection {
                    content: format!("{prefix}\n{tail}"),
                    is_typed_repair: true,
                };
            }
        }
    }
    StampedRejection {
        content: content.to_string(),
        is_typed_repair: false,
    }
}

// ── coercion audit log ──────────────────────────────────────────────────

/// One recorded coercion event.
#[derive(Debug, Clone, PartialEq)]
pub struct CoercionAuditRecord {
    pub tool: String,
    pub coercions: Vec<String>,
    pub at: f64,
}

const MAX_AUDIT_RECORDS: usize = 100;
static AUDIT_LOG: Mutex<Vec<CoercionAuditRecord>> = Mutex::new(Vec::new());

fn audit_lock() -> std::sync::MutexGuard<'static, Vec<CoercionAuditRecord>> {
    AUDIT_LOG
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Record silent argument coercions for diagnostics. Empty trails are not
/// recorded; the log keeps the last 100 records. `now_ms` is the TS
/// `Date.now()` default, made explicit for determinism.
pub fn record_coercion_audit(tool: &str, coercions: &[String], now_ms: f64) {
    if coercions.is_empty() {
        return;
    }
    let mut log = audit_lock();
    log.push(CoercionAuditRecord {
        tool: tool.to_string(),
        coercions: coercions.to_vec(),
        at: now_ms,
    });
    let excess = log.len().saturating_sub(MAX_AUDIT_RECORDS);
    if excess > 0 {
        log.drain(0..excess);
    }
}

/// A snapshot of the process-wide audit log.
pub fn coercion_audit_log() -> Vec<CoercionAuditRecord> {
    audit_lock().clone()
}

/// Clear the audit log (the TS `resetCoercionAuditForTests`).
pub fn reset_coercion_audit_for_tests() {
    audit_lock().clear();
}

// ── tests ─────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const FIXTURE: &str = include_str!("../tests/fixtures/tool_arg_coercion.json");

    fn fixture() -> Value {
        serde_json::from_str(FIXTURE).expect("tool_arg_coercion.json is valid JSON")
    }

    fn cases<'a>(fixture: &'a Value, prefix: &'a str) -> impl Iterator<Item = &'a Value> + 'a {
        fixture["cases"]
            .as_array()
            .expect("cases array")
            .iter()
            .filter(move |case| {
                case["name"]
                    .as_str()
                    .is_some_and(|name| name.starts_with(prefix))
            })
    }

    /// Decode the fixture's JS-only value tags (`$number`, `$undefined`).
    fn decode(value: &Value) -> JsValue {
        match value {
            Value::Null => JsValue::Null,
            Value::Bool(flag) => JsValue::Bool(*flag),
            Value::Number(number) => JsValue::Number(number.as_f64().expect("fixture number")),
            Value::String(text) => JsValue::String(text.clone()),
            Value::Array(items) => JsValue::Array(items.iter().map(decode).collect()),
            Value::Object(map) => {
                if map.len() == 1 {
                    if let Some(Value::String(tag)) = map.get("$number") {
                        return JsValue::Number(match tag.as_str() {
                            "NaN" => f64::NAN,
                            "Infinity" => f64::INFINITY,
                            "-Infinity" => f64::NEG_INFINITY,
                            "-0" => -0.0,
                            other => panic!("unknown $number tag {other}"),
                        });
                    }
                    if map.get("$undefined") == Some(&Value::Bool(true)) {
                        return JsValue::Undefined;
                    }
                }
                JsValue::Object(
                    map.iter()
                        .map(|(key, item)| (key.clone(), decode(item)))
                        .collect(),
                )
            }
        }
    }

    fn case_name(case: &Value) -> &str {
        case["name"].as_str().expect("case name")
    }

    fn expect_string(value: &JsValue) -> &str {
        value.as_str().expect("string value")
    }

    fn expect_number(value: &JsValue) -> f64 {
        value.as_f64().expect("number value")
    }

    fn expect_object(value: &JsValue) -> &Vec<(String, JsValue)> {
        match value {
            JsValue::Object(entries) => entries,
            _ => panic!("object value"),
        }
    }

    fn field<'a>(entries: &'a [(String, JsValue)], key: &str) -> Option<&'a JsValue> {
        entries
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, value)| value)
    }

    /// Deep equality with JS `assert.deepStrictEqual`'s useful parts: object
    /// key order is ignored, array order is not, NaN equals NaN, and numbers
    /// compare by bits (so -0 and 0 differ).
    fn js_eq(a: &JsValue, b: &JsValue) -> bool {
        match (a, b) {
            (JsValue::Undefined, JsValue::Undefined) | (JsValue::Null, JsValue::Null) => true,
            (JsValue::Bool(x), JsValue::Bool(y)) => x == y,
            (JsValue::Number(x), JsValue::Number(y)) => {
                (x.is_nan() && y.is_nan()) || x.to_bits() == y.to_bits()
            }
            (JsValue::String(x), JsValue::String(y)) => x == y,
            (JsValue::Array(x), JsValue::Array(y)) => {
                x.len() == y.len() && x.iter().zip(y.iter()).all(|(a, b)| js_eq(a, b))
            }
            (JsValue::Object(x), JsValue::Object(y)) => {
                x.len() == y.len()
                    && x.iter().all(|(key, value)| {
                        y.iter()
                            .find(|(other, _)| other == key)
                            .is_some_and(|(_, other)| js_eq(value, other))
                    })
            }
            _ => false,
        }
    }

    #[test]
    fn strip_json_markdown_fences_matches_every_fixture_case() {
        let fixture = fixture();
        let mut seen = 0;
        for case in cases(&fixture, "strip-") {
            seen += 1;
            let input = decode(&case["input"]);
            let expected = decode(&case["expected"]);
            assert_eq!(
                strip_json_markdown_fences(expect_string(&input)),
                expect_string(&expected),
                "{}",
                case_name(case)
            );
        }
        assert_eq!(seen, 21, "every strip fixture case ran");
    }

    #[test]
    fn parse_tolerant_json_object_matches_every_fixture_case() {
        let fixture = fixture();
        let mut seen = 0;
        for case in cases(&fixture, "parse-") {
            seen += 1;
            let input = decode(&case["input"]);
            let expected = decode(&case["expected"]);
            let actual =
                parse_tolerant_json_object(expect_string(&input)).unwrap_or(JsValue::Null);
            assert!(
                js_eq(&actual, &expected),
                "{}: {actual:?} != {expected:?}",
                case_name(case)
            );
        }
        assert_eq!(seen, 29, "every parse fixture case ran");
    }

    #[test]
    fn canonicalize_args_for_hash_matches_every_fixture_case() {
        let fixture = fixture();
        let mut seen = 0;
        for case in cases(&fixture, "canonical-") {
            seen += 1;
            let input = decode(&case["input"]);
            let expected = decode(&case["expected"]);
            assert_eq!(
                canonicalize_args_for_hash(&input),
                expect_string(&expected),
                "{}",
                case_name(case)
            );
        }
        assert_eq!(seen, 27, "every canonical fixture case ran");
    }

    #[test]
    fn coerce_tool_arguments_matches_every_fixture_case() {
        let fixture = fixture();
        let mut seen = 0;
        for case in cases(&fixture, "coerce-") {
            seen += 1;
            let input = decode(&case["input"]);
            let expected = decode(&case["expected"]);
            let input_entries = expect_object(&input);
            let tool = expect_string(field(input_entries, "tool").expect("tool"));
            let args = field(input_entries, "args").expect("args");
            let actual = coerce_tool_arguments(tool, Some(args));
            let expected_entries = expect_object(&expected);
            let expected_args = field(expected_entries, "args").expect("expected args");
            assert!(
                js_eq(&actual.args, expected_args),
                "{}: args {:?} != {expected_args:?}",
                case_name(case),
                actual.args
            );
            let expected_coercions: Vec<String> =
                match field(expected_entries, "coercions").expect("coercions") {
                    JsValue::Array(items) => items
                        .iter()
                        .map(|item| expect_string(item).to_string())
                        .collect(),
                    _ => panic!("coercions array"),
                };
            assert_eq!(actual.coercions, expected_coercions, "{}", case_name(case));
        }
        assert_eq!(seen, 36, "every coerce fixture case ran");
    }

    #[test]
    fn format_typed_repair_rejection_matches_every_fixture_case() {
        let fixture = fixture();
        let mut seen = 0;
        for case in cases(&fixture, "format-") {
            seen += 1;
            let input = decode(&case["input"]);
            let entries = expect_object(&input);
            let typed = TypedRepairRejectionInput {
                tool: expect_string(field(entries, "tool").expect("tool")).to_string(),
                error_code: expect_string(field(entries, "errorCode").expect("errorCode"))
                    .to_string(),
                field: field(entries, "field")
                    .and_then(|value| value.as_str())
                    .map(str::to_string),
                expected_constraint: expect_string(
                    field(entries, "expectedConstraint").expect("expectedConstraint"),
                )
                .to_string(),
                repair_hint: expect_string(field(entries, "repairHint").expect("repairHint"))
                    .to_string(),
                auto_repair_remaining: expect_number(
                    field(entries, "autoRepairRemaining").expect("autoRepairRemaining"),
                ),
                message: field(entries, "message")
                    .and_then(|value| value.as_str())
                    .map(str::to_string),
            };
            let expected = decode(&case["expected"]);
            assert_eq!(
                format_typed_repair_rejection(&typed),
                expect_string(&expected),
                "{}",
                case_name(case)
            );
        }
        assert_eq!(seen, 13, "every format fixture case ran");
    }

    #[test]
    fn stamp_auto_repair_budget_matches_every_fixture_case() {
        let fixture = fixture();
        let mut seen = 0;
        for case in cases(&fixture, "stamp-") {
            seen += 1;
            let input = decode(&case["input"]);
            let entries = expect_object(&input);
            let content = expect_string(field(entries, "content").expect("content"));
            let remaining =
                expect_number(field(entries, "autoRepairRemaining").expect("remaining"));
            let actual = stamp_auto_repair_budget_on_rejection(content, remaining);
            let expected = decode(&case["expected"]);
            let expected_entries = expect_object(&expected);
            assert_eq!(
                actual.content,
                expect_string(field(expected_entries, "content").expect("expected content")),
                "{}",
                case_name(case)
            );
            let expected_typed = matches!(
                field(expected_entries, "isTypedRepair"),
                Some(JsValue::Bool(true))
            );
            assert_eq!(actual.is_typed_repair, expected_typed, "{}", case_name(case));
        }
        assert_eq!(seen, 17, "every stamp fixture case ran");
    }

    #[test]
    fn coercion_audit_log_matches_every_fixture_case() {
        let fixture = fixture();
        let mut seen = 0;
        for case in cases(&fixture, "audit-") {
            seen += 1;
            let input = decode(&case["input"]);
            let entries = expect_object(&input);
            let records = match field(entries, "records").expect("records") {
                JsValue::Array(items) => items,
                _ => panic!("records array"),
            };
            let reset_after = field(entries, "resetAfter")
                .and_then(|value| value.as_f64())
                .map(|value| value as usize);
            reset_coercion_audit_for_tests();
            for (index, record) in records.iter().enumerate() {
                if Some(index) == reset_after {
                    reset_coercion_audit_for_tests();
                }
                let record = match record {
                    JsValue::Array(items) => items,
                    _ => panic!("record tuple"),
                };
                let tool = expect_string(&record[0]).to_string();
                let coercions: Vec<String> = match &record[1] {
                    JsValue::Array(items) => items
                        .iter()
                        .map(|item| expect_string(item).to_string())
                        .collect(),
                    _ => panic!("record coercions"),
                };
                record_coercion_audit(&tool, &coercions, expect_number(&record[2]));
            }
            if reset_after == Some(records.len()) {
                reset_coercion_audit_for_tests();
            }
            let actual = coercion_audit_log();
            reset_coercion_audit_for_tests();
            let expected = decode(&case["expected"]);
            let expected = match expected {
                JsValue::Array(items) => items,
                _ => panic!("expected log array"),
            };
            assert_eq!(actual.len(), expected.len(), "{}", case_name(case));
            for (actual, expected) in actual.iter().zip(expected.iter()) {
                let expected = expect_object(expected);
                assert_eq!(
                    actual.tool,
                    expect_string(field(expected, "tool").expect("tool")),
                    "{}",
                    case_name(case)
                );
                let expected_coercions: Vec<String> =
                    match field(expected, "coercions").expect("coercions") {
                        JsValue::Array(items) => items
                            .iter()
                            .map(|item| expect_string(item).to_string())
                            .collect(),
                        _ => panic!("coercions array"),
                    };
                assert_eq!(actual.coercions, expected_coercions, "{}", case_name(case));
                assert_eq!(
                    actual.at.to_bits(),
                    expect_number(field(expected, "at").expect("at")).to_bits(),
                    "{}",
                    case_name(case)
                );
            }
        }
        assert_eq!(seen, 5, "every audit fixture case ran");
    }

    #[test]
    fn every_fixture_case_has_a_replay() {
        let fixture = fixture();
        let prefixes = [
            "strip-",
            "parse-",
            "canonical-",
            "coerce-",
            "format-",
            "stamp-",
            "audit-",
        ];
        for case in fixture["cases"].as_array().expect("cases") {
            let name = case_name(case);
            assert!(
                prefixes.iter().any(|prefix| name.starts_with(prefix)),
                "{name} has no replay"
            );
        }
    }

    #[test]
    fn js_whitespace_is_the_ecmascript_set() {
        // U+0085 NEL is Rust whitespace but not JS whitespace.
        assert_eq!(js_trim("\u{0085}x\u{0085}"), "\u{0085}x\u{0085}");
        // U+FEFF is JS whitespace but not Rust whitespace.
        assert_eq!(js_trim("\u{FEFF}x\u{FEFF}"), "x");
        assert_eq!(js_trim("\u{00A0}x\u{2028}"), "x");
    }

    #[test]
    fn utf16_order_differs_from_rust_byte_order() {
        assert_eq!(utf16_cmp("\u{1F600}", "\u{E000}"), Ordering::Less);
        assert_eq!("\u{1F600}".cmp("\u{E000}"), Ordering::Greater);
    }

    #[test]
    fn array_index_boundaries_follow_js() {
        assert_eq!(array_index("0"), Some(0));
        assert_eq!(array_index("10"), Some(10));
        assert_eq!(array_index("4294967294"), Some(4_294_967_294));
        assert_eq!(array_index("4294967295"), None);
        assert_eq!(array_index("01"), None);
        assert_eq!(array_index("-1"), None);
        assert_eq!(array_index("1.5"), None);
        assert_eq!(array_index(""), None);
    }

    #[test]
    fn json_parser_rejects_js_isms_and_keeps_js_numbers() {
        assert!(parse_js_json("{\"a\":1,}").is_none());
        assert!(parse_js_json("{'a':1}").is_none());
        assert!(parse_js_json("{a:1}").is_none());
        assert!(parse_js_json("{\"a\":NaN}").is_none());
        assert!(parse_js_json("{\"a\":01}").is_none());
        assert!(parse_js_json("{\"a\":+1}").is_none());
        assert!(parse_js_json("{\"a\":1} trailing").is_none());
        assert_eq!(parse_js_json("1e400"), Some(JsValue::Number(f64::INFINITY)));
        assert_eq!(
            parse_js_json("-1e400"),
            Some(JsValue::Number(f64::NEG_INFINITY))
        );
        assert!(
            matches!(parse_js_json("-0"), Some(JsValue::Number(n)) if n == 0.0 && n.is_sign_negative())
        );
        // Duplicate keys: the last value wins.
        assert!(js_eq(
            &parse_js_json("{\"a\":1,\"a\":2}").unwrap(),
            &JsValue::Object(vec![("a".to_string(), JsValue::Number(2.0))])
        ));
        // Deeper than serde_json's default 128-level limit.
        let deep = format!("{}1{}", "[".repeat(300), "]".repeat(300));
        assert!(parse_js_json(&deep).is_some());
    }

    #[test]
    fn json_stringify_spells_numbers_like_js() {
        let value = JsValue::Object(vec![
            ("a".to_string(), JsValue::Number(1e21)),
            ("b".to_string(), JsValue::Number(1e-7)),
            ("c".to_string(), JsValue::Number(1e20)),
            ("d".to_string(), JsValue::Number(-0.0)),
            ("e".to_string(), JsValue::Number(f64::NAN)),
            ("f".to_string(), JsValue::Number(f64::INFINITY)),
            ("g".to_string(), JsValue::Undefined),
            (
                "h".to_string(),
                JsValue::Array(vec![JsValue::Undefined, JsValue::Number(1.0)]),
            ),
        ]);
        assert_eq!(
            js_json_stringify(&value).unwrap(),
            "{\"a\":1e+21,\"b\":1e-7,\"c\":100000000000000000000,\"d\":0,\"e\":null,\"f\":null,\"h\":[null,1]}"
        );
    }

    #[test]
    fn json_string_escaping_matches_js() {
        let mut out = String::new();
        write_json_string("a\"b\\c\n\t\u{1}\u{1f} é", &mut out);
        assert_eq!(out, "\"a\\\"b\\\\c\\n\\t\\u0001\\u001f é\"");
    }

    #[test]
    fn numeric_string_regexes_match_js() {
        for ok in ["5", "5.0", "1e3", "+.5", "5.", "-0", "1E-3"] {
            assert!(is_strict_num(ok), "{ok}");
        }
        for bad in ["", "abc", "NaN", "Infinity", "0x10", "1e", ".", "1,000"] {
            assert!(!is_strict_num(bad), "{bad}");
        }
        for ok in ["1,234", "+1,000", "1,234.5", "12,345"] {
            assert!(is_comma_num(ok), "{ok}");
        }
        for bad in ["1,23", "1,234e3", "1234", ",123", "1,234,56"] {
            assert!(!is_comma_num(bad), "{bad}");
        }
    }

    #[test]
    fn fence_language_alternation_keeps_its_order() {
        assert_eq!(strip_json_markdown_fences("```jsonc\nX\n```"), "c\nX");
        assert_eq!(strip_json_markdown_fences("```javascript\nX\n```"), "X");
        assert_eq!(strip_json_markdown_fences("```js\nX\n```"), "X");
        assert_eq!(strip_json_markdown_fences("```\n```\n```"), "```");
    }

    #[test]
    fn math_max_propagates_nan() {
        assert!(js_math_max(0.0, f64::NAN).is_nan());
        assert!(js_math_max(f64::NAN, 0.0).is_nan());
        assert_eq!(js_math_max(0.0, -0.0), 0.0);
        assert_eq!(js_math_max(0.0, -2.0), 0.0);
        assert_eq!(js_math_max(0.0, f64::INFINITY), f64::INFINITY);
    }
}