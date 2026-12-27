import type { ProviderConfig } from '../../../types/provider';
import type { FinishReason } from '../../../utils/finishReason';
import { truncatesOutput } from '../../../utils/finishReason';
import type { ChatMessage, ChatRequestOptions, ChatTurnResult } from '../../providers/GenericProviderService';
import type { DeskStreamTurn } from './types';

/** The start of a tool call that a model writes as text. */
const TOOL_CALL_MARKUP = /<(?:tool_call\b|function\s*=|parameter\s*=)/i;

/**
 * Asks the model once over a stream. Text is passed on while it arrives, up to the point where a tool call written as
 * text starts. Returns the same result as a request without a stream.
 */
export const runStreamingTurn = async (
    streamTurn: DeskStreamTurn,
    config: ProviderConfig,
    messages: ChatMessage[],
    options: ChatRequestOptions,
    onTextDelta?: (delta: string) => void,
    onToken?: (delta: string) => void,
    onStreamReset?: () => void,
): Promise<ChatTurnResult> => {
    let text = '';
    let reasoning = '';
    let toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    let finishReason: FinishReason = 'unknown';
    let inMarkup = false;

    const show = (part: string): void => {
        onTextDelta?.(part);
        onToken?.(part);
    };
    const stream = streamTurn(config, messages, {
        ...options,
        onReasoning: chunk => {
            reasoning += chunk;
            options.onReasoning?.(chunk);
        },
        // The model closed its thinking without opening it, so the text so far was thinking.
        onOrphanThinkClose: () => {
            if (text) {
                reasoning += text;
                options.onReasoning?.(text);
                text = '';
            }
            inMarkup = false;
            onStreamReset?.();
        },
        onFinishReason: reason => {
            finishReason = reason;
            options.onFinishReason?.(reason);
        },
        onStreamToolCalls: calls => { toolCalls = calls; },
    });
    for await (const delta of stream) {
        const shownTo = text.length;
        text += delta;
        if (inMarkup) continue;
        const markupAt = text.search(TOOL_CALL_MARKUP);
        if (markupAt < 0) {
            show(delta);
            continue;
        }
        inMarkup = true;
        if (markupAt > shownTo) show(text.slice(shownTo, markupAt));
    }
    return {
        text,
        reasoning,
        toolCalls,
        finishReason,
        truncated: truncatesOutput(finishReason),
        // The chat needs this message in front of the tool results.
        assistantMessage: toolCalls.length > 0
            ? {
                role: 'assistant',
                content: text || null,
                tool_calls: toolCalls.map(c => ({
                    id: c.id,
                    type: 'function' as const,
                    function: { name: c.name, arguments: JSON.stringify(c.arguments) },
                })),
            }
            : undefined,
    };
};
