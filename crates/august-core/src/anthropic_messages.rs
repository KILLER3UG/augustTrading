//! Port of `shared/anthropicMessages.cjs`: the app's OpenAI-shaped history and
//! tool definitions mapped onto Anthropic's `messages` shape, and the answer's
//! `tool_use` blocks mapped back. Keep the two in step.

use std::collections::BTreeSet;

use serde_json::{json, Map, Value};

/// Said to a model that cannot be forced to call a tool.
const TOOL_FIRST_NOTE: &str = "Call at least one of the available tools before you answer.";

fn text_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn text_block(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}

/// Tool ids travel between providers in one chat; Anthropic refuses anything
/// outside this set (`functions.quote:0`). Both halves of a pair map the same.
fn tool_id(id: &str) -> String {
    if id.is_empty() {
        return "call_0".to_string();
    }
    id.chars()
        .map(|c| match c {
            'a'..='z' | 'A'..='Z' | '0'..='9' | '_' | '-' => c,
            _ => '_',
        })
        .collect()
}

/// One message's content as Anthropic blocks. An empty text block is a 400, so
/// none is emitted.
pub fn content_blocks(content: &Value) -> Vec<Value> {
    match content {
        Value::String(text) if !text.is_empty() => vec![text_block(text)],
        Value::Array(parts) => parts.iter().filter_map(content_block).collect(),
        _ => Vec::new(),
    }
}

fn content_block(part: &Value) -> Option<Value> {
    if text_of(part, "type") == "text" {
        let text = text_of(part, "text");
        return (!text.is_empty()).then(|| text_block(text));
    }
    let url = part
        .pointer("/image_url/url")
        .and_then(Value::as_str)
        .unwrap_or("");
    let source = match url.strip_prefix("data:").and_then(|rest| rest.split_once(',')) {
        Some((header, data)) => {
            let mime = header.split(';').next().unwrap_or("").to_ascii_lowercase();
            let mime = match mime.as_str() {
                "image/jpeg" | "image/webp" | "image/gif" => mime,
                _ => "image/png".to_string(),
            };
            json!({ "type": "base64", "media_type": mime, "data": data })
        }
        None => json!({ "type": "url", "url": url }),
    };
    Some(json!({ "type": "image", "source": source }))
}

fn tool_input(arguments: Option<&Value>) -> Value {
    let parsed = match arguments {
        Some(Value::String(raw)) => serde_json::from_str(raw).unwrap_or(Value::Null),
        Some(value) => value.clone(),
        None => Value::Null,
    };
    if parsed.is_object() {
        parsed
    } else {
        json!({})
    }
}

/// The history as `(role, blocks)` turns. System rows are the caller's. A tool
/// call becomes a `tool_use` block and its `role:"tool"` replies become
/// `tool_result` blocks at the head of ONE user message. Anthropic refuses a
/// half pair, so a call nobody answered is dropped and a result whose call was
/// compacted away stays as plain text.
fn turns(messages: &[Value]) -> Vec<(String, Vec<Value>)> {
    let rows: Vec<&Value> = messages
        .iter()
        .filter(|row| row.is_object() && text_of(row, "role") != "system")
        .collect();
    let blocks_of = |row: &Value| content_blocks(row.get("content").unwrap_or(&Value::Null));
    let mut out: Vec<(String, Vec<Value>)> = Vec::new();
    // Whether the last turn is a set of tool results that later user rows join.
    let mut results_open = false;
    let mut index = 0;
    while index < rows.len() {
        let row = rows[index];
        index += 1;
        let role = text_of(row, "role");
        if role == "tool" {
            let text: String = blocks_of(row).iter().map(|b| text_of(b, "text")).collect();
            if text.is_empty() {
                continue;
            }
            match out.last_mut() {
                Some((_, content)) if results_open => content.push(text_block(&text)),
                _ => out.push(("user".to_string(), vec![text_block(&text)])),
            }
            continue;
        }
        let mut content = blocks_of(row);
        let calls = row
            .get("tool_calls")
            .and_then(Value::as_array)
            .filter(|_| role == "assistant");
        if let Some(calls) = calls {
            let replies = rows[index..]
                .iter()
                .take_while(|next| text_of(next, "role") == "tool")
                .copied()
                .collect::<Vec<_>>();
            let mut open: Vec<String> = Vec::new();
            for call in calls {
                let name = call
                    .pointer("/function/name")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let id = tool_id(text_of(call, "id"));
                let answered = replies
                    .iter()
                    .any(|reply| tool_id(text_of(reply, "tool_call_id")) == id);
                if name.is_empty() || !answered {
                    continue;
                }
                content.push(json!({
                    "type": "tool_use",
                    "id": id,
                    "name": name,
                    "input": tool_input(call.pointer("/function/arguments")),
                }));
                open.push(id);
            }
            if !open.is_empty() {
                index += replies.len();
                let mut results = Vec::new();
                let mut orphans = Vec::new();
                for reply in replies {
                    let id = tool_id(text_of(reply, "tool_call_id"));
                    let blocks = blocks_of(reply);
                    let Some(position) = open.iter().position(|waiting| *waiting == id) else {
                        orphans.extend(blocks);
                        continue;
                    };
                    open.remove(position);
                    let mut result = Map::new();
                    result.insert("type".to_string(), json!("tool_result"));
                    result.insert("tool_use_id".to_string(), json!(id));
                    if !blocks.is_empty() {
                        result.insert("content".to_string(), Value::Array(blocks));
                    }
                    results.push(Value::Object(result));
                }
                results.extend(orphans);
                out.push((role.to_string(), content));
                out.push(("user".to_string(), results));
                results_open = true;
                continue;
            }
        }
        if content.is_empty() {
            continue;
        }
        if role == "user" && results_open {
            // Whatever the harness adds after the results belongs to the same turn.
            if let Some((_, results)) = out.last_mut() {
                results.extend(content);
            }
            continue;
        }
        results_open = false;
        out.push((role.to_string(), content));
    }
    out
}

/// Insert `messages`, `tools` and `tool_choice` into an Anthropic body. Returns
/// whether the request answers a tool call.
///
/// Current Claude models refuse a forced call (`any`), and so does any model
/// while it thinks, so `required` becomes `auto` plus a written instruction
/// unless `can_force_tool`. A history that holds tool blocks must still declare
/// those tools, so a words-only round names them with `tool_choice: none`.
pub fn insert_conversation(
    body: &mut Map<String, Value>,
    messages: &[Value],
    tools: &[Value],
    tool_choice: Option<&Value>,
    can_force_tool: bool,
) -> bool {
    let mut turns = turns(messages);
    let has = |blocks: &[Value], kind: &str| blocks.iter().any(|b| text_of(b, "type") == kind);
    let tool_continuation = turns
        .last()
        .is_some_and(|(role, blocks)| role == "user" && has(blocks, "tool_result"));
    let mut definitions: Vec<Value> = tools
        .iter()
        .filter_map(|tool| {
            let function = tool.get("function")?;
            let name = function.get("name")?.as_str().filter(|n| !n.is_empty())?;
            let mut schema = json!({ "type": "object" });
            match function.get("parameters").and_then(Value::as_object) {
                Some(parameters) => {
                    for (key, value) in parameters {
                        schema[key] = value.clone();
                    }
                }
                None => schema["properties"] = json!({}),
            }
            Some(json!({
                "name": name,
                "description": text_of(function, "description"),
                "input_schema": schema,
            }))
        })
        .collect();
    let mut choice = "auto";
    if definitions.is_empty() {
        let used: BTreeSet<&str> = turns
            .iter()
            .flat_map(|(_, blocks)| blocks)
            .filter(|block| text_of(block, "type") == "tool_use")
            .map(|block| text_of(block, "name"))
            .collect();
        definitions = used
            .into_iter()
            .map(|name| {
                json!({
                    "name": name,
                    "description": "Not available for this answer.",
                    "input_schema": { "type": "object", "properties": {} },
                })
            })
            .collect();
        choice = "none";
    } else {
        match tool_choice.and_then(Value::as_str) {
            Some("none") => choice = "none",
            Some("required") if can_force_tool => choice = "any",
            Some("required") => {
                if let Some((_, blocks)) = turns.last_mut().filter(|(role, _)| role == "user") {
                    blocks.push(text_block(TOOL_FIRST_NOTE));
                }
            }
            _ => {}
        }
    }
    let messages = turns
        .into_iter()
        .map(|(role, content)| json!({ "role": role, "content": content }))
        .collect();
    body.insert("messages".to_string(), Value::Array(messages));
    if !definitions.is_empty() {
        body.insert("tools".to_string(), Value::Array(definitions));
        body.insert("tool_choice".to_string(), json!({ "type": choice }));
    }
    tool_continuation
}

/// `tool_use` blocks of an Anthropic response, as the app's OpenAI-shaped calls.
pub fn tool_calls(content: Option<&Value>) -> Vec<Value> {
    content
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|block| text_of(block, "type") == "tool_use" && !text_of(block, "name").is_empty())
        .enumerate()
        .map(|(index, block)| {
            let id = match text_of(block, "id") {
                "" => format!("call_{index}"),
                id => id.to_string(),
            };
            let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
            json!({
                "id": id,
                "type": "function",
                "function": { "name": text_of(block, "name"), "arguments": input.to_string() },
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The cases the JavaScript mapper answers in tests/claudeConnection.test.ts.
    const PARITY: &str = include_str!("../../../tests/fixtures/anthropicConversation.json");

    #[test]
    fn conversations_match_the_javascript_mapper() {
        let cases: Vec<Value> = serde_json::from_str(PARITY).unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let input = &case["input"];
            let list = |key: &str| input[key].as_array().cloned().unwrap_or_default();
            let mut body = Map::new();
            let continuation = insert_conversation(
                &mut body,
                &list("messages"),
                &list("tools"),
                input.get("toolChoice"),
                input["canForceTool"] == json!(true),
            );
            assert_eq!(Value::Object(body), case["expected"]["fields"], "{}", case["name"]);
            assert_eq!(json!(continuation), case["expected"]["toolContinuation"], "{}", case["name"]);
        }
    }

    #[test]
    fn tool_use_blocks_become_openai_shaped_calls() {
        let content = json!([
            { "type": "text", "text": "Checking." },
            { "type": "tool_use", "id": "toolu_1", "name": "get_quote", "input": { "symbol": "BTC" } },
        ]);
        assert_eq!(
            tool_calls(Some(&content)),
            vec![json!({
                "id": "toolu_1",
                "type": "function",
                "function": { "name": "get_quote", "arguments": "{\"symbol\":\"BTC\"}" },
            })]
        );
        assert!(tool_calls(None).is_empty());
    }
}
