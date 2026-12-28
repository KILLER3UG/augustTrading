//! Reads JSON that a model wrapped in a code block or ended with extra commas.

use crate::js::{is_js_whitespace, js_trim, js_trim_end};

use super::js_value::JsValue;
use super::json_read::parse_js_json;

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

/// `` /^```(?:json|jsonc|js|javascript|ts)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i ``. The order of the
/// names matters: `jsonc` reads as `json` and leaves a `c` in the text.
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

/// Read a JSON object, ignoring code fences and trailing commas. Any other value becomes `{ value:
/// … }`. `None` when it still isn't JSON.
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
