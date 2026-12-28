//! Splits what a server sends into messages, and reads the replies.

use std::collections::HashMap;
use std::future::Future;
use std::time::Duration;

use serde_json::Value;
use tokio::sync::{oneshot, Mutex};
use tokio::time::timeout;

use crate::net::NetError;

use super::{MAX_RESPONSE_BYTES, MAX_TOOL_PAGES};

pub(super) const STDERR_KEEP: usize = 4_000;

/// Splits a stream into lines. The size limit is checked on every chunk, before the lines are taken
/// out.
pub(super) struct LineFramer {
    buffer: Vec<u8>,
    cap: usize,
}

impl LineFramer {
    pub(super) fn new(cap: usize) -> Self {
        Self {
            buffer: Vec::new(),
            cap,
        }
    }

    /// Add a chunk and return the lines it completed. `Err` means too much data, and the stream
    /// must be dropped.
    pub(super) fn push(&mut self, chunk: &[u8]) -> Result<Vec<Vec<u8>>, ()> {
        self.buffer.extend_from_slice(chunk);
        if self.buffer.len() > self.cap {
            return Err(());
        }
        let mut lines = Vec::new();
        while let Some(index) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let mut line: Vec<u8> = self.buffer.drain(..=index).collect();
            line.pop();
            lines.push(line);
        }
        Ok(lines)
    }
}

/// JS truthiness for a parsed JSON value.
pub(super) fn json_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|float| float != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// A JSON-RPC id as a `u64`, accepting an integral float the way JS number
/// equality does (`1.0 === 1`).
pub(super) fn id_as_u64(value: &Value) -> Option<u64> {
    if let Some(id) = value.as_u64() {
        return Some(id);
    }
    let number = value.as_f64()?;
    if number >= 0.0 && number.fract() == 0.0 && number <= u64::MAX as f64 {
        Some(number as u64)
    } else {
        None
    }
}

/// A reply body: plain JSON, or the first SSE `data:` event with this id. Empty and `[DONE]` events
/// are skipped.
pub(super) fn parse_rpc_body(text: &str, content_type: &str, id: u64) -> Option<Value> {
    if text.trim().is_empty() {
        return None;
    }
    if content_type.to_ascii_lowercase().contains("text/event-stream") {
        let normalized = text.replace("\r\n", "\n");
        for block in normalized.split("\n\n") {
            let data = block
                .split('\n')
                .filter_map(|line| line.strip_prefix("data:"))
                .map(str::trim_start)
                .collect::<Vec<_>>()
                .join("\n");
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            if let Ok(message) = serde_json::from_str::<Value>(data) {
                if json_truthy(&message)
                    && message.get("id").and_then(id_as_u64) == Some(id)
                {
                    return Some(message);
                }
            }
        }
        return None;
    }
    let parsed = serde_json::from_str::<Value>(text).ok()?;
    if json_truthy(&parsed) {
        Some(parsed)
    } else {
        None
    }
}

/// The text of a server's error.
pub(super) fn rpc_error_text(error: &Value) -> String {
    if let Some(message) = error.get("message").and_then(Value::as_str) {
        if !message.is_empty() {
            return message.to_owned();
        }
    }
    let code = match error.get("code") {
        Some(Value::String(code)) => code.clone(),
        Some(Value::Number(code)) => code.to_string(),
        _ => String::new(),
    };
    format!("MCP error {code}").trim().to_owned()
}

pub(super) fn request_duration(timeout_ms: u64) -> Duration {
    Duration::from_millis(timeout_ms.max(1_000))
}

pub(super) fn timeout_message(method: &str, timeout_ms: u64) -> String {
    let seconds = (timeout_ms as f64 / 1_000.0).round() as u64;
    format!("{method} timed out after {seconds}s")
}

pub(super) fn map_net_error(error: NetError) -> String {
    match error {
        NetError::BodyTooLarge(_) => format!("MCP response exceeded {MAX_RESPONSE_BYTES} bytes"),
        other => other.to_string(),
    }
}

/// Follow `tools/list` cursors for at most [`MAX_TOOL_PAGES`] pages.
pub(super) async fn collect_tool_pages<F, Fut>(mut page: F) -> Result<Vec<Value>, String>
where
    F: FnMut(Option<String>) -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    let mut tools = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..MAX_TOOL_PAGES {
        let result = page(cursor.clone()).await?;
        if let Some(rows) = result.get("tools").and_then(Value::as_array) {
            tools.extend(rows.iter().cloned());
        }
        cursor = result
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    Ok(tools)
}

/// Wait for one reply, for at least a second. A timeout forgets the request.
pub(super) async fn await_reply(
    pending: &Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    id: u64,
    receiver: oneshot::Receiver<Result<Value, String>>,
    method: &str,
    timeout_ms: u64,
) -> Result<Value, String> {
    match timeout(request_duration(timeout_ms), receiver).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("MCP reply channel closed".to_owned()),
        Err(_) => {
            pending.lock().await.remove(&id);
            Err(timeout_message(method, timeout_ms))
        }
    }
}
