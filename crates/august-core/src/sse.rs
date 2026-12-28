//! Reads the streamed answer of an AI provider, in any of the four formats (`chat_completions`,
//! `messages`, `responses`, `google`).
//!
//! [`SseParser::push`] takes the text as it arrives and returns text, reasoning and errors.
//! [`SseParser::finish`] returns the tool calls and usage. Unknown events and broken JSON lines are
//! skipped.

mod formats;
#[cfg(test)]
mod tests;

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use self::formats::error_from;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApiFormat {
    ChatCompletions,
    Messages,
    Responses,
    Google,
}

impl ApiFormat {
    /// The format for a name. `google` and `gemini` are the same, and an unknown name is OpenAI
    /// chat completions.
    pub fn from_wire(api_format: &str) -> Self {
        match api_format {
            "messages" => Self::Messages,
            "responses" => Self::Responses,
            "google" | "gemini" => Self::Google,
            _ => Self::ChatCompletions,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseEvent {
    Text { delta: String },
    Reasoning { delta: String },
    Error { message: String, status: Option<u16> },
}

/// A tool call, put together from its streamed pieces.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

/// What one piece of the stream held.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PushResult {
    pub events: Vec<SseEvent>,
    pub done: bool,
}

impl PushResult {
    fn text(&mut self, delta: &str) {
        if !delta.is_empty() {
            self.events.push(SseEvent::Text { delta: delta.to_owned() });
        }
    }

    fn reasoning(&mut self, delta: &str) {
        if !delta.is_empty() {
            self.events.push(SseEvent::Reasoning { delta: delta.to_owned() });
        }
    }
}

/// What the last line held, and the tool calls and usage of the whole stream.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FinishResult {
    pub events: Vec<SseEvent>,
    pub done: bool,
    pub tool_calls: Vec<ToolCall>,
    pub usage: Option<Value>,
    pub saw_data: bool,
}

/// A tool call that is still arriving.
#[derive(Debug, Clone, Default)]
struct ToolSlot {
    /// Its place among the calls of this answer, as the provider numbers them.
    key: f64,
    id: String,
    name: String,
    args: String,
}

/// Reads one stream.
#[derive(Debug)]
pub struct SseParser {
    api_format: ApiFormat,
    /// The start of a line that has not ended yet.
    line_buf: String,
    /// The `data:` lines of the current event. One event may have several.
    data_lines: Vec<String>,
    tool_slots: Vec<ToolSlot>,
    usage: Option<Value>,
    saw_data: bool,
}

/// A parser for a format by its name. See [`ApiFormat::from_wire`].
pub fn create_sse_parser(api_format: &str) -> SseParser {
    SseParser::from_wire(api_format)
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

    /// Reads the next piece of the stream, which can end anywhere in a line.
    pub fn push(&mut self, chunk_text: &str) -> PushResult {
        let mut out = PushResult::default();
        self.line_buf.push_str(chunk_text);
        while let Some(end) = self.line_buf.find('\n') {
            let line: String = self.line_buf.drain(..=end).collect();
            self.read_line(line.trim_end_matches('\n'), &mut out);
        }
        out
    }

    /// Reads what is left of the last line, then returns the tool calls and usage.
    pub fn finish(&mut self) -> FinishResult {
        let mut pending = PushResult::default();
        if !self.line_buf.is_empty() {
            let line = std::mem::take(&mut self.line_buf);
            self.read_line(&line, &mut pending);
        }
        // Some providers leave out the last blank line.
        self.end_event(&mut pending);
        FinishResult {
            events: pending.events,
            done: pending.done,
            tool_calls: self.tool_calls(),
            usage: self.usage.clone(),
            saw_data: self.saw_data,
        }
    }

    /// The calls in the provider's order. One without a name is left out, one without an id gets
    /// one, and arguments that are not JSON become an empty object.
    fn tool_calls(&self) -> Vec<ToolCall> {
        let mut slots: Vec<&ToolSlot> = self.tool_slots.iter().collect();
        slots.sort_by(|a, b| a.key.partial_cmp(&b.key).unwrap_or(std::cmp::Ordering::Equal));
        let now_ms = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
        slots
            .into_iter()
            .enumerate()
            .filter(|(_, slot)| !slot.name.is_empty())
            .map(|(i, slot)| ToolCall {
                id: if slot.id.is_empty() { format!("call_{now_ms}_{i}") } else { slot.id.clone() },
                name: slot.name.clone(),
                arguments: serde_json::from_str(&slot.args).unwrap_or_else(|_| json!({})),
            })
            .collect()
    }

    fn slot_for(&mut self, key: f64) -> &mut ToolSlot {
        let at = self.tool_slots.iter().position(|slot| slot.key == key).unwrap_or_else(|| {
            self.tool_slots.push(ToolSlot { key, ..ToolSlot::default() });
            self.tool_slots.len() - 1
        });
        &mut self.tool_slots[at]
    }

    fn read_line(&mut self, line: &str, out: &mut PushResult) {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty() {
            self.end_event(out);
        } else if let Some(data) = line.strip_prefix("data:") {
            self.data_lines.push(data.strip_prefix(' ').unwrap_or(data).to_owned());
            // Some providers send no blank line between events, so complete JSON ends one too.
            let event = self.data_lines.join("\n");
            let event = event.trim();
            if event == "[DONE]" || (event.starts_with(['{', '[']) && is_json(event)) {
                self.data_lines.clear();
                self.read_event(event, out);
            }
        } else if self.data_lines.is_empty()
            && line.trim_start().starts_with('{')
            && is_json(line)
        {
            // A line of JSON without `data:`.
            self.read_event(line, out);
        }
    }

    fn end_event(&mut self, out: &mut PushResult) {
        let event = std::mem::take(&mut self.data_lines).join("\n");
        if !event.trim().is_empty() {
            self.read_event(event.trim(), out);
        }
    }

    fn read_event(&mut self, event: &str, out: &mut PushResult) {
        self.saw_data = true;
        if event == "[DONE]" {
            out.done |= self.api_format == ApiFormat::ChatCompletions;
            return;
        }
        let Ok(json) = serde_json::from_str::<Value>(event) else { return };
        if let Some(error) = error_from(&json) {
            out.events.push(error);
            out.done = true;
            return;
        }
        match self.api_format {
            ApiFormat::ChatCompletions => self.read_chat_completions(&json, out),
            ApiFormat::Messages => self.read_messages(&json, out),
            ApiFormat::Responses => self.read_responses(&json, out),
            ApiFormat::Google => self.read_google(&json, out),
        }
    }
}

fn is_json(text: &str) -> bool {
    serde_json::from_str::<Value>(text).is_ok()
}
