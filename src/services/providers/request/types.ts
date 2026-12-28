/** What goes into a request to an AI provider and what comes back, the same for every format. */

import type { ReasoningEffort, WireAuditEntry } from '../../../types/provider';
import type { FinishReason } from '../../../utils/finishReason';
import type { RetryAttemptInfo } from '../../../utils/retryPolicyCore';
import type { TokenUsage } from '../../../utils/tokenUsage';

export type ContentPart =
    | { type: 'text'; text: string }
    | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
    role: string;
    content: string | ContentPart[] | null;
    /** The calls the model made, on an assistant message. */
    tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
    }>;
    /** The call this message answers, on a tool message. */
    tool_call_id?: string;
    name?: string;
}

export interface ToolCall {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
}

export interface ChatRequestOptions {
    maxTokens?: number;
    temperature?: number;
    /** Ask for a JSON object. */
    jsonMode?: boolean;
    /**
     * Asks for JSON of this shape. A provider that refuses it gets a simpler request, and the caller still checks the
     * result. Only for `chat_completions`.
     */
    jsonSchema?: { name?: string; schema: Record<string, unknown> };
    signal?: AbortSignal;
    /** How hard to think in this call. 'auto' changes nothing. */
    reasoningEffort?: ReasoningEffort;
    tools?: Array<{
        type: 'function';
        function: {
            name: string;
            description: string;
            parameters: Record<string, unknown>;
        };
    }>;
    toolChoice?: 'auto' | 'none' | 'required';
    onReasoning?: (reasoning: string) => void;
    /** A `</think>` came without an opening tag, so the text before it was thinking. */
    onOrphanThinkClose?: () => void;
    onUsage?: (usage: TokenUsage) => void;
    /** Runs once per finished call. 'length' means that the answer was cut off. */
    onFinishReason?: (reason: FinishReason) => void;
    /** Gets one entry per call: what was sent to set the thinking. */
    onWireAudit?: (entry: WireAuditEntry) => void;
    /** Tool calls in a stream arrive in pieces. They are handed over together at the end. */
    onStreamToolCalls?: (calls: ToolCall[]) => void;
    /** Runs as soon as one tool call is complete, so that a lookup can start while the answer is still coming. */
    onStreamToolCallReady?: (call: ToolCall) => void;
    /** The chat was shortened because the provider refused its length. Show the line, so that the trader knows. */
    onContextCompact?: (line: string) => void;
    /** Runs before each wait for another try, so that the chat can show it. A stop ends the wait. */
    onRetryAttempt?: (info: RetryAttemptInfo) => void;
}

export interface ChatTurnResult {
    text: string;
    reasoning: string;
    toolCalls: ToolCall[];
    /** For the message history of a turn that goes on after its tools. */
    assistantMessage?: ChatMessage;
    /** `unknown` means that the provider gave no reason. It doesn't mean that the answer is complete. */
    finishReason: FinishReason;
    /** The answer was cut off at the token limit, so its end is missing. */
    truncated: boolean;
}
