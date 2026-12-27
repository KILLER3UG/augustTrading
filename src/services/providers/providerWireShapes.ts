/** The parts of a provider's answer that August reads, for all four formats. Every field may be missing. */

/** One native tool call on a chat_completions message or delta. */
export interface WireToolCall {
    id?: string;
    type?: string;
    function?: { name?: unknown; arguments?: string };
}

/** A chat_completions message or stream delta, with the fields providers hide reasoning in. */
export interface WireChatMessage {
    content?: unknown;
    tool_calls?: Array<WireToolCall | null> | null;
    reasoning_content?: unknown;
    reasoning?: unknown;
    reasoning_text?: unknown;
    thinking?: unknown;
    thought?: unknown;
    reasoning_details?: unknown;
}

export interface WireChatChoice {
    finish_reason?: string | null;
    message?: WireChatMessage;
    delta?: WireChatMessage;
}

/** A whole (non-stream) response body: `readWireBody` reads one of these per format. */
export interface WireBody {
    content?: unknown;
    text?: string;
    output_text?: string;
    output?: unknown;
    choices?: WireChatChoice[];
    candidates?: Array<{
        finishReason?: string;
        content?: { parts?: Array<{ text?: unknown; thought?: unknown } | null> };
    }>;
}

/** An Anthropic `content_block_delta` / `message_delta` payload. */
export interface WireAnthropicDelta {
    type?: string;
    text?: unknown;
    thinking?: unknown;
    partial_json?: unknown;
    stop_reason?: string;
}

/** An error a provider streams in place of content. */
export interface WireStreamError {
    message?: unknown;
    type?: unknown;
    code?: unknown;
    status?: number;
}

/** One parsed SSE / NDJSON event, any format. `delta` is a string on `responses`, an object on `messages`. */
export interface WireStreamChunk extends WireBody {
    type?: string;
    index?: number;
    output_index?: number;
    error?: string | WireStreamError;
    status?: unknown;
    usage?: unknown;
    usageMetadata?: unknown;
    message?: { usage?: unknown };
    content_block?: { type?: string; id?: string; name?: string };
    delta?: string | WireAnthropicDelta;
    item?: { type?: string; call_id?: string; id?: string; name?: string };
    response?: { usage?: unknown; status?: string; error?: { message?: unknown } };
}
