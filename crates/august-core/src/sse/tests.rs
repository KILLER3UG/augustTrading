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

/// An empty `reasoning_content` must not hide `reasoning_details` in the same chunk, and the
/// chunk's tool calls still count.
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
