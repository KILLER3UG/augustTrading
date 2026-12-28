//! Reads a streamed answer and passes each piece on as it arrives.

use super::answer::extract_stop_reason_from_sse;
use super::*;

/// UTF-8 decoder that keeps an incomplete character until the next chunk or the end.
#[derive(Debug, Default)]
pub(super) struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    pub(super) fn decode(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    out.push_str(text);
                    self.pending.clear();
                    break;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    if valid > 0 {
                        out.push_str(
                            std::str::from_utf8(&self.pending[..valid]).unwrap_or_default(),
                        );
                    }
                    match error.error_len() {
                        Some(len) => {
                            out.push('\u{FFFD}');
                            self.pending.drain(..valid + len);
                        }
                        None => {
                            self.pending.drain(..valid);
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    pub(super) fn finish(&mut self) -> String {
        let tail = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        tail
    }
}

#[derive(Debug, Clone)]
pub(super) struct StreamError {
    pub(super) message: String,
    pub(super) status: Option<u16>,
}

#[derive(Debug)]
pub(super) struct StreamOutcome {
    pub(super) text: String,
    pub(super) reasoning: String,
    pub(super) tool_calls: Vec<ToolCall>,
    pub(super) usage: Option<Value>,
    pub(super) saw_data: bool,
    pub(super) raw: String,
    pub(super) stop_reason: Option<String>,
    pub(super) error: Option<StreamError>,
}

fn send_chunk(
    sender: Option<&UnboundedSender<ProviderChunk>>,
    request_id: Option<&str>,
    kind: &str,
    delta: &str,
) {
    if let Some(sender) = sender {
        let _ = sender.send(ProviderChunk {
            request_id: request_id.map(str::to_owned),
            kind: kind.to_string(),
            delta: delta.to_string(),
        });
    }
}

fn emit_events(
    events: Vec<SseEvent>,
    request_id: Option<&str>,
    sender: Option<&UnboundedSender<ProviderChunk>>,
    text: &mut String,
    reasoning: &mut String,
    stream_error: &mut Option<StreamError>,
) {
    for event in events {
        match event {
            SseEvent::Error { message, status } => {
                *stream_error = Some(StreamError {
                    message: if message.is_empty() {
                        "the provider reported an error mid-stream".to_string()
                    } else {
                        message
                    },
                    status,
                });
            }
            SseEvent::Text { delta } => {
                text.push_str(&delta);
                send_chunk(sender, request_id, "text", &delta);
            }
            SseEvent::Reasoning { delta } => {
                reasoning.push_str(&delta);
                send_chunk(sender, request_id, "reasoning", &delta);
            }
        }
    }
}

async fn consume_stream_loop<S>(
    mut stream: S,
    mut parser: SseParser,
    request_id: Option<&str>,
    sender: Option<&UnboundedSender<ProviderChunk>>,
) -> Result<StreamOutcome, NetError>
where
    S: Stream<Item = Result<Vec<u8>, NetError>> + Unpin,
{
    let mut decoder = Utf8StreamDecoder::default();
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut raw = String::new();
    let mut terminal = false;
    let mut stream_error: Option<StreamError> = None;

    while let Some(item) = stream.next().await {
        let chunk = item?;
        let chunk_text = decoder.decode(&chunk);
        raw.push_str(&chunk_text);
        let out = parser.push(&chunk_text);
        emit_events(
            out.events,
            request_id,
            sender,
            &mut text,
            &mut reasoning,
            &mut stream_error,
        );
        if out.done {
            terminal = true;
            break;
        }
    }
    if !terminal {
        // Flush the decoder: an incomplete multi-byte sequence at the end of
        // the body would otherwise be lost.
        let tail = decoder.finish();
        if !tail.is_empty() {
            raw.push_str(&tail);
            let out = parser.push(&tail);
            emit_events(
                out.events,
                request_id,
                sender,
                &mut text,
                &mut reasoning,
                &mut stream_error,
            );
        }
    }
    let fin = parser.finish();
    emit_events(
        fin.events,
        request_id,
        sender,
        &mut text,
        &mut reasoning,
        &mut stream_error,
    );

    Ok(StreamOutcome {
        text,
        reasoning,
        tool_calls: fin
            .tool_calls
            .into_iter()
            .map(|call| ToolCall {
                id: call.id,
                name: call.name,
                arguments: call.arguments,
            })
            .collect(),
        usage: fin.usage,
        saw_data: terminal || fin.saw_data,
        stop_reason: extract_stop_reason_from_sse(&raw),
        raw,
        error: stream_error,
    })
}

pub(super) async fn consume_provider_stream(
    response: HttpResponse,
    api_format: &str,
    request_id: Option<&str>,
    sender: Option<&UnboundedSender<ProviderChunk>>,
    cancel: &CancellationToken,
) -> Result<StreamOutcome, ProviderError> {
    let stream = response.stream();
    let parser = create_sse_parser(api_format);
    tokio::select! {
        _ = cancel.cancelled() => Err(ProviderError::Cancelled),
        result = tokio::time::timeout(
            PROVIDER_STREAM_TIMEOUT,
            consume_stream_loop(stream, parser, request_id, sender),
        ) => match result {
            Err(_) => Err(ProviderError::Timeout),
            Ok(Err(error)) => Err(ProviderError::Net(error)),
            Ok(Ok(outcome)) => Ok(outcome),
        }
    }
}

pub(super) fn is_event_stream_content_type(content_type: &str) -> bool {
    let content_type = content_type.to_lowercase();
    content_type.contains("text/event-stream") || !content_type.contains("application/json")
}
