//! What one event means in each of the four formats.

use serde_json::{json, Map, Value};

use crate::js::{js_string, js_truthy, utf16_slice_lossy};
use crate::policy::{
    extract_reasoning_fields, is_thinking_part, merge_reasoning_parts, split_chat_content_payload,
};

use super::{PushResult, SseEvent, SseParser};

/// The value under `key`, unless JavaScript would call it false.
fn truthy<'a>(json: &'a Value, key: &str) -> Option<&'a Value> {
    json.get(key).filter(|v| js_truthy(v))
}

fn text_of<'a>(json: &'a Value, key: &str) -> &'a str {
    json.get(key).and_then(Value::as_str).unwrap_or("")
}

fn index_of(json: &Value, key: &str) -> f64 {
    json.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

/// The error of a provider that fails during the stream, where it can't send an HTTP status. OpenAI
/// sends `{error:{message}}`, Anthropic `{type:'error'}`, Responses `{type:'response.failed',
/// response:{error}}`.
pub(super) fn error_from(json: &Value) -> Option<SseEvent> {
    let error = json.get("error").filter(|v| v.is_object() || v.is_array());
    if error.is_none() && !matches!(text_of(json, "type"), "error" | "response.failed") {
        return None;
    }
    let message = error
        .and_then(|e| truthy(e, "message").or_else(|| truthy(e, "type")))
        .or_else(|| json.pointer("/response/error/message").filter(|v| js_truthy(v)))
        .or_else(|| truthy(json, "error").filter(|v| v.is_string()))
        .map_or_else(|| "the provider reported an error mid-stream".to_owned(), js_string);
    let status = error
        .and_then(|e| truthy(e, "status").or_else(|| truthy(e, "code")))
        .or_else(|| truthy(json, "status"))
        .and_then(Value::as_u64)
        .and_then(|n| u16::try_from(n).ok());
    Some(SseEvent::Error { message: utf16_slice_lossy(&message, 400), status })
}

impl SseParser {
    pub(super) fn read_chat_completions(&mut self, json: &Value, out: &mut PushResult) {
        if let Some(usage) = truthy(json, "usage") {
            self.usage = Some(usage.clone());
        }
        let Some(choice) = json.pointer("/choices/0") else { return };
        if let Some(delta) = truthy(choice, "delta") {
            // Reasoning comes before the text when one event has both.
            out.reasoning(&extract_reasoning_fields(delta));
            match delta.get("content") {
                Some(Value::String(content)) => out.text(content),
                Some(Value::Array(parts)) => parts.iter().for_each(|part| read_part(part, out)),
                _ => {}
            }
            self.add_tool_calls(delta);
        } else if let Some(message) = truthy(choice, "message") {
            // Some gateways answer a stream request with one whole message.
            let content = split_chat_content_payload(message.get("content").unwrap_or(&Value::Null));
            let fields = extract_reasoning_fields(message);
            out.reasoning(&merge_reasoning_parts(&[&fields, &content.reasoning], "\n"));
            out.text(&content.text);
            self.add_tool_calls(message);
        }
    }

    /// `tool_calls` looks the same in a `message` and a `delta`. A name can come in pieces, or whole
    /// in every piece.
    fn add_tool_calls(&mut self, holder: &Value) {
        let calls = holder.get("tool_calls").and_then(Value::as_array);
        for (position, call) in calls.into_iter().flatten().enumerate() {
            let key = call.get("index").and_then(Value::as_f64).unwrap_or(position as f64);
            let slot = self.slot_for(key);
            if let Some(id) = truthy(call, "id") {
                slot.id = js_string(id);
            }
            let Some(function) = call.get("function") else { continue };
            if let Some(name) = truthy(function, "name").map(js_string) {
                if name != slot.name {
                    slot.name.push_str(&name);
                }
            }
            slot.args.push_str(text_of(function, "arguments"));
        }
    }

    pub(super) fn read_messages(&mut self, json: &Value, out: &mut PushResult) {
        match text_of(json, "type") {
            "content_block_start" => {
                let block = json.get("content_block").unwrap_or(&Value::Null);
                if text_of(block, "type") == "tool_use" {
                    self.start_tool(index_of(json, "index"), truthy(block, "id"), block);
                }
            }
            "content_block_delta" => {
                let delta = json.get("delta").unwrap_or(&Value::Null);
                match text_of(delta, "type") {
                    "text_delta" => out.text(text_of(delta, "text")),
                    "thinking_delta" | "reasoning_delta" => {
                        let has_thinking = delta.get("thinking").is_some_and(|v| !v.is_null());
                        out.reasoning(text_of(delta, if has_thinking { "thinking" } else { "text" }));
                    }
                    "input_json_delta" => {
                        if let Some(piece) = delta.get("partial_json").and_then(Value::as_str) {
                            self.slot_for(index_of(json, "index")).args.push_str(piece);
                        }
                    }
                    _ => {}
                }
            }
            "message_delta" => {
                if let Some(usage) = truthy(json, "usage") {
                    let mut merged = match self.usage.take() {
                        Some(Value::Object(earlier)) => earlier,
                        _ => Map::new(),
                    };
                    if let Some(tokens) = usage.get("output_tokens") {
                        merged.insert("output_tokens".to_owned(), tokens.clone());
                    }
                    self.usage = Some(Value::Object(merged));
                }
            }
            _ => {}
        }
    }

    /// A start that comes twice changes nothing.
    fn start_tool(&mut self, key: f64, id: Option<&Value>, tool: &Value) {
        if self.tool_slots.iter().any(|slot| slot.key == key) {
            return;
        }
        let slot = self.slot_for(key);
        slot.id = id.map(js_string).unwrap_or_default();
        slot.name = truthy(tool, "name").map(js_string).unwrap_or_default();
    }

    pub(super) fn read_responses(&mut self, json: &Value, out: &mut PushResult) {
        match text_of(json, "type") {
            "response.output_text.delta" => out.text(text_of(json, "delta")),
            "response.reasoning_summary_text.delta"
            | "response.output_reasoning.text.delta"
            | "response.reasoning_text.delta" => out.reasoning(text_of(json, "delta")),
            "response.output_item.added" => {
                let item = json.get("item").unwrap_or(&Value::Null);
                if text_of(item, "type") == "function_call" {
                    let id = truthy(item, "call_id").or_else(|| truthy(item, "id"));
                    self.start_tool(index_of(json, "output_index"), id, item);
                }
            }
            "response.function_call_arguments.delta" => {
                self.slot_for(index_of(json, "output_index")).args.push_str(text_of(json, "delta"));
            }
            "response.completed" => {
                if let Some(usage) = json.pointer("/response/usage").filter(|v| js_truthy(v)) {
                    self.usage = Some(usage.clone());
                }
                out.done = true;
            }
            _ => {}
        }
    }

    pub(super) fn read_google(&mut self, json: &Value, out: &mut PushResult) {
        if let Some(meta) = truthy(json, "usageMetadata") {
            let mut usage = json!({});
            for (google, ours) in [
                ("promptTokenCount", "prompt_tokens"),
                ("candidatesTokenCount", "completion_tokens"),
                ("totalTokenCount", "total_tokens"),
            ] {
                if let Some(count) = meta.get(google) {
                    usage[ours] = count.clone();
                }
            }
            self.usage = Some(usage);
        }
        let parts = json.pointer("/candidates/0/content/parts").and_then(Value::as_array);
        for part in parts.into_iter().flatten() {
            let text = text_of(part, "text");
            if part.get("thought") == Some(&Value::Bool(true)) {
                out.reasoning(text);
            } else {
                out.text(text);
            }
        }
    }
}

/// One part of a chat `content` list.
fn read_part(part: &Value, out: &mut PushResult) {
    if let Value::String(text) = part {
        out.text(text);
    } else if is_thinking_part(part) {
        let thinking = part.get("thinking").and_then(Value::as_str);
        out.reasoning(thinking.unwrap_or_else(|| text_of(part, "text")));
    } else {
        out.text(text_of(part, "text"));
    }
}
