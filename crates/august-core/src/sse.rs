//! Port of `electron/sseParser.cjs`.
//!
//! One incremental SSE delta parser for the four provider wire formats
//! (`chat_completions`, `messages`, `responses`, `google`). Feed it decoded
//! response text as it arrives with [`SseParser::push`]; it emits text,
//! reasoning and mid-stream error events. [`SseParser::finish`] flushes the
//! trailing line and reports the accumulated tool calls and usage.
//!
//! Deliberately forgiving: unknown event types, malformed JSON lines and
//! non-SSE bodies are skipped, never rejected.

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};

/// The wire format a stream speaks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApiFormat {
    ChatCompletions,
    Messages,
    Responses,
    Google,
}

impl ApiFormat {
    /// Map a wire name to a format. Unknown names (and `gemini`) mirror the
    /// JS dispatch: `google`/`gemini` are the Gemini handler, everything else
    /// that is not `messages`/`responses` is OpenAI chat completions.
    pub fn from_wire(api_format: &str) -> Self {
        match api_format {
            "messages" => Self::Messages,
            "responses" => Self::Responses,
            "google" | "gemini" => Self::Google,
            _ => Self::ChatCompletions,
        }
    }
}

/// A delta emitted while the stream is being consumed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseEvent {
    Text { delta: String },
    Reasoning { delta: String },
    Error { message: String, status: Option<u16> },
}

/// A native tool call accumulated from streamed fragments.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

/// What [`SseParser::push`] produced for one chunk.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PushResult {
    pub events: Vec<SseEvent>,
    pub done: bool,
}

/// What [`SseParser::finish`] produced after flushing the trailing line.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FinishResult {
    pub events: Vec<SseEvent>,
    pub done: bool,
    pub tool_calls: Vec<ToolCall>,
    pub usage: Option<Value>,
    pub saw_data: bool,
}

#[derive(Debug, Clone)]
struct ToolSlot {
    key: f64,
    id: String,
    name: String,
    args: String,
}

/// Incremental SSE parser, one instance per stream.
#[derive(Debug)]
pub struct SseParser {
    api_format: ApiFormat,
    line_buf: String,
    /// Data lines of the CURRENT event, buffered until its terminating blank
    /// line (multi-line `data:` payloads are legal SSE).
    data_lines: Vec<String>,
    /// Accumulated native tool calls, keyed by wire index/slot in insertion
    /// order; sorted by key at `finish`.
    tool_slots: Vec<ToolSlot>,
    usage: Option<Value>,
    saw_data: bool,
}

impl SseParser {
    pub fn new(api_format: ApiFormat) -> Self {
        Self {
            api_format,
            line_buf: String::new(),
            data_lines: Vec::new(),
            tool_slots: Vec::new(),
            usage: None,
            saw_data: false,
        }
    }

    pub fn from_wire(api_format: &str) -> Self {
        Self::new(ApiFormat::from_wire(api_format))
    }

    /// Feed decoded text as it lands. Returns the delta events parsed so far
    /// and whether the stream signalled completion.
    pub fn push(&mut self, chunk_text: &str) -> PushResult {
        let mut out = PushResult::default();
        self.line_buf.push_str(chunk_text);
        if self.line_buf.contains("\r\n") {
            self.line_buf = self.line_buf.replace("\r\n", "\n");
        }
        while let Some(nl) = self.line_buf.find('\n') {
            let line: String = self.line_buf[..nl].to_string();
            self.line_buf.drain(..=nl);
            self.process_line(&line, &mut out);
        }
        out
    }

    /// Flush any unterminated trailing line and pending event, then report the
    /// accumulated tool calls (arguments JSON parsed best-effort) and usage.
    pub fn finish(&mut self) -> FinishResult {
        let mut pending = PushResult::default();
        if !self.line_buf.is_empty() {
            let line = std::mem::take(&mut self.line_buf);
            self.process_line(&line, &mut pending);
        }
        // Providers may omit the final blank line.
        self.dispatch(&mut pending);

        let mut slots = self.tool_slots.clone();
        slots.sort_by(|a, b| a.key.partial_cmp(&b.key).unwrap_or(std::cmp::Ordering::Equal));
        let fallback_stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let tool_calls = slots
            .iter()
            .enumerate()
            .map(|(i, slot)| {
                let arguments = if slot.args.is_empty() {
                    Value::Object(Map::new())
                } else {
                    serde_json::from_str(&slot.args).unwrap_or_else(|_| Value::Object(Map::new()))
                };
                ToolCall {
                    id: if slot.id.is_empty() {
                        format!("call_{fallback_stamp}_{i}")
                    } else {
                        slot.id.clone()
                    },
                    name: slot.name.clone(),
                    arguments,
                }
            })
            .filter(|call| !call.name.is_empty())
            .collect();

        FinishResult {
            events: pending.events,
            done: pending.done,
            tool_calls,
            usage: self.usage.clone(),
            saw_data: self.saw_data,
        }
    }

    fn slot_for(&mut self, key: f64) -> &mut ToolSlot {
        if let Some(i) = self.tool_slots.iter().position(|s| s.key == key) {
            return &mut self.tool_slots[i];
        }
        self.tool_slots.push(ToolSlot {
            key,
            id: String::new(),
            name: String::new(),
            args: String::new(),
        });
        let last = self.tool_slots.len() - 1;
        &mut self.tool_slots[last]
    }

    fn ensure_slot(&mut self, key: f64, id: &str, name: &str) {
        if self.tool_slots.iter().any(|s| s.key == key) {
            return;
        }
        self.tool_slots.push(ToolSlot {
            key,
            id: id.to_string(),
            name: name.to_string(),
            args: String::new(),
        });
    }

    /// `message.tool_calls` and `delta.tool_calls` carry the same fragment shape.
    fn accumulate_tool_calls(&mut self, tool_calls: &Value) {
        let Some(items) = tool_calls.as_array() else {
            return;
        };
        for (position, tc) in items.iter().enumerate() {
            let key = tc
                .get("index")
                .and_then(Value::as_f64)
                .unwrap_or(position as f64);
            let id = tc.get("id").filter(|v| js_truthy(v)).map(js_string);
            let name = tc
                .get("function")
                .and_then(|f| f.get("name"))
                .filter(|v| js_truthy(v))
                .map(js_string);
            let args = tc
                .get("function")
                .and_then(|f| f.get("arguments"))
                .and_then(Value::as_str);
            let slot = self.slot_for(key);
            if let Some(id) = id {
                slot.id = id;
            }
            if let Some(name) = name {
                if name != slot.name {
                    slot.name.push_str(&name);
                }
            }
            if let Some(args) = args {
                slot.args.push_str(args);
            }
        }
    }

    fn handle_chat_completions(&mut self, data: &str) -> PushResult {
        let mut out = PushResult::default();
        if data == "[DONE]" {
            out.done = true;
            return out;
        }
        let Ok(json) = serde_json::from_str::<Value>(data) else {
            return out;
        };
        if let Some(failed) = error_from(&json) {
            out.events.push(failed);
            out.done = true;
            return out;
        }
        if let Some(usage) = json.get("usage").filter(|v| js_truthy(v)) {
            self.usage = Some(usage.clone());
        }
        let Some(choice) = json
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|choices| choices.first())
        else {
            return out;
        };
        let delta_value = choice.get("delta");
        if let Some(message) = choice.get("message").filter(|v| js_truthy(v)) {
            if !delta_value.map(js_truthy).unwrap_or(false) {
                let (text, split_reasoning) = split_chat_content_payload(message.get("content"));
                let reasoning = merge_reasoning_parts(
                    [extract_reasoning_fields(message), split_reasoning],
                    "\n",
                );
                if !reasoning.is_empty() {
                    out.events.push(SseEvent::Reasoning { delta: reasoning });
                }
                if !text.is_empty() {
                    out.events.push(SseEvent::Text { delta: text });
                }
                if let Some(tool_calls) = message.get("tool_calls") {
                    self.accumulate_tool_calls(tool_calls);
                }
                return out;
            }
        }
        let Some(delta) = delta_value.filter(|v| js_truthy(v)) else {
            return out;
        };
        // Emit reasoning before visible text whenever both co-travel in the
        // same SSE chunk.
        let reasoning = extract_reasoning_fields(delta);
        if !reasoning.is_empty() {
            out.events.push(SseEvent::Reasoning { delta: reasoning });
        }
        match delta.get("content") {
            Some(Value::String(content)) if !content.is_empty() => {
                out.events.push(SseEvent::Text {
                    delta: content.clone(),
                });
            }
            Some(Value::Array(parts)) => {
                for part in parts {
                    if let Value::String(text) = part {
                        if !text.is_empty() {
                            out.events.push(SseEvent::Text { delta: text.clone() });
                        }
                        continue;
                    }
                    if !part.is_object() {
                        continue;
                    }
                    let part_type = js_type_name(part.get("type"));
                    if matches!(part_type.as_str(), "thinking" | "reason" | "reasoning")
                        || part.get("thought") == Some(&Value::Bool(true))
                    {
                        let inner = part
                            .get("thinking")
                            .and_then(Value::as_str)
                            .or_else(|| part.get("text").and_then(Value::as_str))
                            .unwrap_or("");
                        if !inner.is_empty() {
                            out.events.push(SseEvent::Reasoning {
                                delta: inner.to_string(),
                            });
                        }
                    } else if let Some(text) = part.get("text").and_then(Value::as_str) {
                        if !text.is_empty() {
                            out.events.push(SseEvent::Text {
                                delta: text.to_string(),
                            });
                        }
                    }
                }
            }
            _ => {}
        }
        if let Some(tool_calls) = delta.get("tool_calls") {
            self.accumulate_tool_calls(tool_calls);
        }
        out
    }

    fn handle_gemini(&mut self, data: &str) -> PushResult {
        let mut out = PushResult::default();
        let Ok(json) = serde_json::from_str::<Value>(data) else {
            return out;
        };
        if let Some(failed) = error_from(&json) {
            out.events.push(failed);
            out.done = true;
            return out;
        }
        if let Some(meta) = json.get("usageMetadata").filter(|v| js_truthy(v)) {
            let mut usage = Map::new();
            if let Some(v) = meta.get("promptTokenCount") {
                usage.insert("prompt_tokens".to_string(), v.clone());
            }
            if let Some(v) = meta.get("candidatesTokenCount") {
                usage.insert("completion_tokens".to_string(), v.clone());
            }
            if let Some(v) = meta.get("totalTokenCount") {
                usage.insert("total_tokens".to_string(), v.clone());
            }
            self.usage = Some(Value::Object(usage));
        }
        let parts = json
            .get("candidates")
            .and_then(|c| c.get(0))
            .and_then(|c| c.get("content"))
            .and_then(|c| c.get("parts"));
        if let Some(Value::Array(parts)) = parts {
            for part in parts {
                let Some(text) = part.get("text").and_then(Value::as_str) else {
                    continue;
                };
                if text.is_empty() {
                    continue;
                }
                if part.get("thought") == Some(&Value::Bool(true)) {
                    out.events.push(SseEvent::Reasoning {
                        delta: text.to_string(),
                    });
                } else {
                    out.events.push(SseEvent::Text {
                        delta: text.to_string(),
                    });
                }
            }
        }
        out
    }

    fn handle_messages(&mut self, data: &str) -> PushResult {
        let mut out = PushResult::default();
        let Ok(json) = serde_json::from_str::<Value>(data) else {
            return out;
        };
        if let Some(failed) = error_from(&json) {
            out.events.push(failed);
            out.done = true;
            return out;
        }
        let event_type = json.get("type").and_then(Value::as_str).unwrap_or("");
        if event_type == "content_block_start"
            && json
                .get("content_block")
                .and_then(|b| b.get("type"))
                .and_then(Value::as_str)
                == Some("tool_use")
        {
            if let Some(block) = json.get("content_block") {
                let id = block
                    .get("id")
                    .filter(|v| js_truthy(v))
                    .map(js_string)
                    .unwrap_or_default();
                let name = block
                    .get("name")
                    .filter(|v| js_truthy(v))
                    .map(js_string)
                    .unwrap_or_default();
                let key = index_key(&json, "index");
                self.ensure_slot(key, &id, &name);
            }
        } else if event_type == "content_block_delta" {
            let delta = json.get("delta").filter(|v| js_truthy(v));
            let delta_type = delta
                .and_then(|d| d.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("");
            match delta_type {
                "text_delta" => {
                    if let Some(text) = delta.and_then(|d| d.get("text")).and_then(Value::as_str)
                    {
                        if !text.is_empty() {
                            out.events.push(SseEvent::Text {
                                delta: text.to_string(),
                            });
                        }
                    }
                }
                "thinking_delta" | "reasoning_delta" => {
                    let chunk = delta
                        .and_then(|d| d.get("thinking"))
                        .filter(|v| !v.is_null())
                        .or_else(|| delta.and_then(|d| d.get("text")));
                    if let Some(Value::String(chunk)) = chunk {
                        if !chunk.is_empty() {
                            out.events.push(SseEvent::Reasoning {
                                delta: chunk.clone(),
                            });
                        }
                    }
                }
                "input_json_delta" => {
                    let partial = delta
                        .and_then(|d| d.get("partial_json"))
                        .and_then(Value::as_str);
                    if let Some(partial) = partial {
                        let key = index_key(&json, "index");
                        self.slot_for(key).args.push_str(partial);
                    }
                }
                _ => {}
            }
        } else if event_type == "message_delta" {
            if let Some(usage) = json.get("usage").filter(|v| js_truthy(v)) {
                let mut merged = match &self.usage {
                    Some(Value::Object(existing)) => existing.clone(),
                    _ => Map::new(),
                };
                if let Some(output_tokens) = usage.get("output_tokens") {
                    merged.insert("output_tokens".to_string(), output_tokens.clone());
                }
                self.usage = Some(Value::Object(merged));
            }
        }
        out
    }

    fn handle_responses(&mut self, data: &str) -> PushResult {
        let mut out = PushResult::default();
        let Ok(json) = serde_json::from_str::<Value>(data) else {
            return out;
        };
        if let Some(failed) = error_from(&json) {
            out.events.push(failed);
            out.done = true;
            return out;
        }
        match json.get("type").and_then(Value::as_str).unwrap_or("") {
            "response.output_text.delta" => {
                if let Some(delta) = json.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        out.events.push(SseEvent::Text {
                            delta: delta.to_string(),
                        });
                    }
                }
            }
            "response.reasoning_summary_text.delta"
            | "response.output_reasoning.text.delta"
            | "response.reasoning_text.delta" => {
                if let Some(delta) = json.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        out.events.push(SseEvent::Reasoning {
                            delta: delta.to_string(),
                        });
                    }
                }
            }
            "response.output_item.added" => {
                let item = json.get("item").filter(|v| js_truthy(v));
                if item.and_then(|i| i.get("type")).and_then(Value::as_str)
                    == Some("function_call")
                {
                    if let Some(item) = item {
                        let id = item
                            .get("call_id")
                            .filter(|v| js_truthy(v))
                            .or_else(|| item.get("id").filter(|v| js_truthy(v)))
                            .map(js_string)
                            .unwrap_or_default();
                        let name = item
                            .get("name")
                            .filter(|v| js_truthy(v))
                            .map(js_string)
                            .unwrap_or_default();
                        let key = index_key(&json, "output_index");
                        self.ensure_slot(key, &id, &name);
                    }
                }
            }
            "response.function_call_arguments.delta" => {
                let key = index_key(&json, "output_index");
                let slot = self.slot_for(key);
                if let Some(delta) = json.get("delta").and_then(Value::as_str) {
                    slot.args.push_str(delta);
                }
            }
            "response.completed" => {
                if let Some(usage) = json
                    .get("response")
                    .and_then(|r| r.get("usage"))
                    .filter(|v| js_truthy(v))
                {
                    self.usage = Some(usage.clone());
                }
                out.done = true;
            }
            _ => {}
        }
        out
    }

    fn handle_data(&mut self, data: &str) -> PushResult {
        match self.api_format {
            ApiFormat::Messages => self.handle_messages(data),
            ApiFormat::Responses => self.handle_responses(data),
            ApiFormat::Google => self.handle_gemini(data),
            ApiFormat::ChatCompletions => self.handle_chat_completions(data),
        }
    }

    /// Dispatch the buffered event (if it carried any data lines).
    fn dispatch(&mut self, out: &mut PushResult) {
        if self.data_lines.is_empty() {
            return;
        }
        let data = self.data_lines.join("\n").trim().to_string();
        self.data_lines.clear();
        if data.is_empty() {
            return;
        }
        self.saw_data = true;
        let res = self.handle_data(&data);
        out.events.extend(res.events);
        if res.done {
            out.done = true;
        }
    }

    fn process_line(&mut self, raw_line: &str, out: &mut PushResult) {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.is_empty() {
            // Blank line ⇒ event boundary.
            self.dispatch(out);
            return;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            // Per spec only ONE leading space is stripped from the value.
            self.data_lines
                .push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
            let joined = self.data_lines.join("\n");
            let joined = joined.trim().to_string();
            if joined == "[DONE]" {
                self.data_lines.clear();
                self.saw_data = true;
                let res = self.handle_data("[DONE]");
                out.events.extend(res.events);
                if res.done {
                    out.done = true;
                }
                return;
            }
            if (joined.starts_with('{') || joined.starts_with('['))
                && serde_json::from_str::<Value>(&joined).is_ok()
            {
                self.data_lines.clear();
                self.saw_data = true;
                let res = self.handle_data(&joined);
                out.events.extend(res.events);
                if res.done {
                    out.done = true;
                }
            }
            return;
        }
        if self.data_lines.is_empty()
            && line.trim_start().starts_with('{')
            && serde_json::from_str::<Value>(line).is_ok()
        {
            self.saw_data = true;
            let res = self.handle_data(line);
            out.events.extend(res.events);
            if res.done {
                out.done = true;
            }
        }
    }
}

/// Create a parser for a wire format name (`chat_completions`, `messages`,
/// `responses`, `google`/`gemini`).
pub fn create_sse_parser(api_format: &str) -> SseParser {
    SseParser::from_wire(api_format)
}

/// A provider that fails MID-STREAM says so in the event data, not in an HTTP
/// status: OpenAI-compatible `{error:{message}}`, Anthropic `{type:'error'}`,
/// Responses `{type:'response.failed', response:{error}}`. This is the one
/// place that recognises the shape, so no handler can forget it.
fn error_from(json: &Value) -> Option<SseEvent> {
    let obj = json.as_object()?;
    let nested = obj
        .get("error")
        .filter(|v| matches!(v, Value::Object(_) | Value::Array(_)));
    let is_error_event = matches!(
        obj.get("type").and_then(Value::as_str),
        Some("error") | Some("response.failed")
    );
    if nested.is_none() && !is_error_event {
        return None;
    }
    let message = if let Some(value) = nested.and_then(|n| {
        n.get("message")
            .filter(|v| js_truthy(v))
            .or_else(|| n.get("type").filter(|v| js_truthy(v)))
    }) {
        js_string(value)
    } else if let Some(value) = obj
        .get("response")
        .and_then(|r| r.get("error"))
        .and_then(|e| e.get("message"))
        .filter(|v| js_truthy(v))
    {
        js_string(value)
    } else if let Some(value) = obj.get("error").and_then(Value::as_str) {
        if value.is_empty() {
            "the provider reported an error mid-stream".to_string()
        } else {
            value.to_string()
        }
    } else {
        "the provider reported an error mid-stream".to_string()
    };
    let status = nested
        .and_then(|n| {
            n.get("status")
                .filter(|v| js_truthy(v))
                .or_else(|| n.get("code").filter(|v| js_truthy(v)))
        })
        .or_else(|| obj.get("status").filter(|v| js_truthy(v)))
        .and_then(Value::as_u64)
        .and_then(|n| u16::try_from(n).ok());
    Some(SseEvent::Error {
        message: truncate_utf16(&message, 400),
        status,
    })
}

fn index_key(json: &Value, field: &str) -> f64 {
    json.get(field).and_then(Value::as_f64).unwrap_or(0.0)
}

/// JavaScript truthiness for a JSON value.
fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// JavaScript `String(value)` for a JSON value.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    js_string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// `String(part.type || '')`.
fn js_type_name(value: Option<&Value>) -> String {
    value
        .filter(|v| js_truthy(v))
        .map(js_string)
        .unwrap_or_default()
}

/// JS `String(message).slice(0, 400)` cuts UTF-16 code units.
fn truncate_utf16(value: &str, max_units: usize) -> String {
    let units: Vec<u16> = value.encode_utf16().take(max_units).collect();
    String::from_utf16_lossy(&units)
}

/// Merge reasoning fragments without dropping a populated alias or repeating
/// a fragment another field already contains.
fn merge_reasoning_parts(parts: impl IntoIterator<Item = String>, separator: &str) -> String {
    let mut unique: Vec<String> = Vec::new();
    for part in parts {
        if part.is_empty() {
            continue;
        }
        if unique.iter().any(|existing| existing.contains(&part)) {
            continue;
        }
        unique.retain(|existing| !part.contains(existing));
        unique.push(part);
    }
    unique.join(separator)
}

/// Normalize every structured reasoning spelling used by OpenAI-compatible
/// gateways.
fn extract_reasoning_payload(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(extract_reasoning_payload).collect(),
        Value::Object(map) => merge_reasoning_parts(
            [
                "text",
                "summary",
                "thinking",
                "thought",
                "content",
                "reasoning",
                "reasoning_content",
            ]
            .iter()
            .map(|key| {
                map.get(*key)
                    .map(extract_reasoning_payload)
                    .unwrap_or_default()
            }),
            "",
        ),
        _ => String::new(),
    }
}

/// Read all top-level reasoning aliases together. Gateways may send a plain
/// alias plus reasoning_details; first-non-empty selection loses the detail.
fn extract_reasoning_fields(record: &Value) -> String {
    if !record.is_object() {
        return String::new();
    }
    merge_reasoning_parts(
        [
            "reasoning_content",
            "reasoning",
            "reasoning_text",
            "thinking",
            "thought",
            "reasoning_details",
        ]
        .iter()
        .map(|key| {
            record
                .get(*key)
                .map(extract_reasoning_payload)
                .unwrap_or_default()
        }),
        "",
    )
}

/// Split chat content parts without painting thinking/reasoning blocks as the
/// answer.
fn split_chat_content_payload(content: Option<&Value>) -> (String, String) {
    match content {
        Some(Value::String(s)) => (s.clone(), String::new()),
        Some(Value::Array(items)) => {
            let mut texts: Vec<String> = Vec::new();
            let mut thoughts: Vec<String> = Vec::new();
            for part in items {
                match part {
                    Value::String(s) => texts.push(s.clone()),
                    Value::Object(map) => {
                        let part_type = js_type_name(map.get("type"));
                        let is_thought = matches!(
                            part_type.as_str(),
                            "thinking" | "reason" | "reasoning"
                        ) || map.get("thought") == Some(&Value::Bool(true));
                        if is_thought {
                            let inner = match map.get("thinking") {
                                Some(Value::String(s)) => Some(s.clone()),
                                _ => map.get("text").and_then(Value::as_str).map(str::to_string),
                            };
                            if let Some(inner) = inner {
                                thoughts.push(inner);
                            }
                        } else if let Some(text) = map.get("text").and_then(Value::as_str) {
                            texts.push(text.to_string());
                        }
                    }
                    _ => {}
                }
            }
            (texts.join("\n"), thoughts.join(""))
        }
        _ => (String::new(), String::new()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn sse(line: &str) -> String {
        format!("{line}\n\n")
    }

    fn text(delta: &str) -> SseEvent {
        SseEvent::Text {
            delta: delta.to_string(),
        }
    }

    fn reasoning(delta: &str) -> SseEvent {
        SseEvent::Reasoning {
            delta: delta.to_string(),
        }
    }

    fn error(message: &str, status: Option<u16>) -> SseEvent {
        SseEvent::Error {
            message: message.to_string(),
            status,
        }
    }

    #[test]
    fn chat_completions_emits_reasoning_then_text_and_done() {
        let mut parser = create_sse_parser("chat_completions");
        let result = parser.push(&sse(
            r#"data: {"choices":[{"delta":{"reasoning_content":"think","content":"Hi"}}]}"#,
        ));
        assert_eq!(result.events, vec![reasoning("think"), text("Hi")]);
        assert!(!result.done);

        let result = parser.push(&sse("data: [DONE]"));
        assert_eq!(result.events, Vec::<SseEvent>::new());
        assert!(result.done);

        let finished = parser.finish();
        assert!(finished.saw_data);
        assert!(finished.tool_calls.is_empty());
        assert!(finished.usage.is_none());
    }

    #[test]
    fn chat_completions_accumulates_tool_call_split_across_chunks() {
        let mut parser = create_sse_parser("chat_completions");
        parser.push(&sse(
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_weather","arguments":"{\"ci"}}]}}]}"#,
        ));
        parser.push(&sse(
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ty\":\"Paris\"}"}}]}}]}"#,
        ));

        let finished = parser.finish();
        assert_eq!(
            finished.tool_calls,
            vec![ToolCall {
                id: "call_1".to_string(),
                name: "get_weather".to_string(),
                arguments: json!({ "city": "Paris" }),
            }]
        );
    }

    #[test]
    fn chat_completions_captures_usage_and_reasoning_details() {
        let mut parser = create_sse_parser("chat_completions");
        let result = parser.push(&sse(
            r#"data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","text":"step"}]}}]}"#,
        ));
        assert_eq!(result.events, vec![reasoning("step")]);

        parser.push(&sse(
            r#"data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}"#,
        ));
        let finished = parser.finish();
        assert_eq!(
            finished.usage,
            Some(json!({"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}))
        );
    }

    /// Ported from the retired Electron parser's contract: an empty
    /// `reasoning_content` alias must not hide the `reasoning_details` array on
    /// the same chunk, and tool calls riding that chunk still accumulate.
    #[test]
    fn chat_completions_detail_arrays_survive_an_empty_alias_beside_tool_calls() {
        let mut parser = create_sse_parser("chat_completions");
        let result = parser.push(&sse(
            r#"data: {"choices":[{"delta":{"reasoning_content":"","reasoning_details":[{"type":"reasoning.text","text":"Read. "},{"type":"reasoning.summary","summary":"Compare."}],"tool_calls":[{"index":0,"id":"call_contract","type":"function","function":{"name":"get_trade_log","arguments":"{}"}}]}}]}"#,
        ));
        assert_eq!(result.events, vec![reasoning("Read. Compare.")]);
        let finished = parser.finish();
        assert_eq!(finished.tool_calls.len(), 1);
        assert_eq!(finished.tool_calls[0].name, "get_trade_log");
    }

    #[test]
    fn chat_completions_content_array_splits_thinking_from_text() {
        let mut parser = create_sse_parser("chat_completions");
        let result = parser.push(&sse(
            r#"data: {"choices":[{"delta":{"content":[{"type":"thinking","thinking":"deep"},{"type":"text","text":"out"}]}}]}"#,
        ));
        assert_eq!(result.events, vec![reasoning("deep"), text("out")]);
    }

    #[test]
    fn chat_completions_error_mid_stream() {
        let mut parser = create_sse_parser("chat_completions");
        let result = parser.push(&sse(
            r#"data: {"error":{"message":"rate limited","status":429}}"#,
        ));
        assert_eq!(result.events, vec![error("rate limited", Some(429))]);
        assert!(result.done);
    }

    #[test]
    fn chat_completions_multiline_data_frame() {
        let mut parser = create_sse_parser("chat_completions");
        let first = parser.push("data: {\"choices\":[{\"delta\":\n");
        assert!(first.events.is_empty());
        let second = parser.push("data: {\"content\":\"split\"}}]}\n\n");
        assert_eq!(second.events, vec![text("split")]);
    }

    #[test]
    fn crlf_split_across_chunks() {
        let mut parser = create_sse_parser("chat_completions");
        let first = parser.push("data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\r");
        assert!(first.events.is_empty());
        let second = parser.push("\n\r\n");
        assert_eq!(second.events, vec![text("a")]);
    }

    #[test]
    fn non_sse_json_body_is_parsed_on_finish() {
        let mut parser = create_sse_parser("chat_completions");
        let result = parser.push(
            r#"{"choices":[{"message":{"content":"buffered","reasoning":"why","tool_calls":[{"index":0,"id":"c1","function":{"name":"f","arguments":"{\"a\":1}"}}]}}]}"#,
        );
        assert!(result.events.is_empty());

        let finished = parser.finish();
        assert_eq!(finished.events, vec![reasoning("why"), text("buffered")]);
        assert!(finished.saw_data);
        assert_eq!(finished.tool_calls.len(), 1);
        assert_eq!(finished.tool_calls[0].arguments, json!({ "a": 1 }));
    }

    #[test]
    fn messages_reasoning_text_and_tool_use() {
        let mut parser = create_sse_parser("messages");
        assert!(parser
            .push("event: message_start\ndata: {\"type\":\"message_start\"}\n\n")
            .events
            .is_empty());
        parser.push(&sse(
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"lookup"}}"#,
        ));
        parser.push(&sse(
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"q\":"}}"#,
        ));
        parser.push(&sse(
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\"rust\"}"}}"#,
        ));
        let reasoning_result = parser.push(&sse(
            r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"hmm"}}"#,
        ));
        assert_eq!(reasoning_result.events, vec![reasoning("hmm")]);
        let text_result = parser.push(&sse(
            r#"data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Answer"}}"#,
        ));
        assert_eq!(text_result.events, vec![text("Answer")]);

        let finished = parser.finish();
        assert_eq!(
            finished.tool_calls,
            vec![ToolCall {
                id: "toolu_1".to_string(),
                name: "lookup".to_string(),
                arguments: json!({ "q": "rust" }),
            }]
        );
    }

    #[test]
    fn messages_error_event() {
        let mut parser = create_sse_parser("messages");
        let result = parser.push(&sse(
            r#"data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#,
        ));
        assert_eq!(result.events, vec![error("Overloaded", None)]);
        assert!(result.done);
    }

    #[test]
    fn responses_text_reasoning_tool_call_and_completion() {
        let mut parser = create_sse_parser("responses");
        let text_result = parser.push(&sse(
            r#"data: {"type":"response.output_text.delta","delta":"Hello"}"#,
        ));
        assert_eq!(text_result.events, vec![text("Hello")]);
        let reasoning_result = parser.push(&sse(
            r#"data: {"type":"response.reasoning_summary_text.delta","delta":"why"}"#,
        ));
        assert_eq!(reasoning_result.events, vec![reasoning("why")]);
        parser.push(&sse(
            r#"data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"call_9","name":"f"}}"#,
        ));
        parser.push(&sse(
            r#"data: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\"a\":"}"#,
        ));
        parser.push(&sse(
            r#"data: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"1}"}"#,
        ));
        let completed = parser.push(&sse(
            r#"data: {"type":"response.completed","response":{"usage":{"total_tokens":7}}}"#,
        ));
        assert!(completed.done);

        let finished = parser.finish();
        assert_eq!(finished.usage, Some(json!({"total_tokens":7})));
        assert_eq!(
            finished.tool_calls,
            vec![ToolCall {
                id: "call_9".to_string(),
                name: "f".to_string(),
                arguments: json!({ "a": 1 }),
            }]
        );
    }

    #[test]
    fn responses_failed_error() {
        let mut parser = create_sse_parser("responses");
        let result = parser.push(&sse(
            r#"data: {"type":"response.failed","response":{"error":{"message":"boom"}}}"#,
        ));
        assert_eq!(result.events, vec![error("boom", None)]);
        assert!(result.done);
    }

    #[test]
    fn google_parts_and_usage() {
        let mut parser = create_sse_parser("google");
        let result = parser.push(&sse(
            r#"data: {"candidates":[{"content":{"parts":[{"text":"think","thought":true},{"text":"answer"}]}}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":2,"totalTokenCount":3}}"#,
        ));
        assert_eq!(result.events, vec![reasoning("think"), text("answer")]);
        let finished = parser.finish();
        assert_eq!(
            finished.usage,
            Some(json!({"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}))
        );
    }

    #[test]
    fn malformed_and_unknown_lines_are_skipped() {
        let mut parser = create_sse_parser("chat_completions");
        let result = parser.push("data: not json\n\ndata: {\"choices\":[]}\n\n: comment\n\n");
        assert!(result.events.is_empty());
        assert!(!result.done);
        let finished = parser.finish();
        // A dispatched non-JSON data event still counts as data, like the JS.
        assert!(finished.saw_data);
    }
}
