/** Reads the text, the thinking and the tool calls from an answer. Providers put the thinking in many places. */

import type { ProviderConfig } from '../../../types/provider';
import { extractReasoningFields, mergeReasoningParts } from '../../../../shared/providerRequestPolicy.cjs';
import { parseGeminiResponse } from '../../../utils/googleGeminiFormat';
import { extractAndStripThinkBlocks } from '../../../utils/thinkingSplit';
import { parseTolerantJsonObject } from '../../analysis/toolArgCoercionCore';
import type { WireBody, WireChatMessage, WireToolCall } from '../providerWireShapes';
import type { ToolCall } from './types';

interface ContentBlock {
    type?: string;
    thought?: boolean;
    thinking?: string;
    text?: string;
}

const isThinkingBlock = (block: ContentBlock): boolean => {
    const type = String(block.type || '');
    return type === 'thinking' || type === 'reason' || type === 'reasoning' || block.thought === true;
};

/** `content` is text or a list of blocks. */
export function splitChatContent(content: unknown): { text: string; reasoning: string } {
    if (typeof content === 'string') {
        const split = extractAndStripThinkBlocks(content);
        return { text: split.visible, reasoning: split.leaked };
    }
    if (!Array.isArray(content)) return { text: '', reasoning: '' };
    const texts: string[] = [];
    const thoughts: string[] = [];
    for (const part of content) {
        if (typeof part === 'string') {
            texts.push(part);
            continue;
        }
        if (!part || typeof part !== 'object') continue;
        const block = part as ContentBlock;
        if (isThinkingBlock(block)) {
            const inner = block.thinking || block.text || '';
            if (inner.trim()) thoughts.push(inner);
        } else if (typeof block.text === 'string' && block.text) {
            texts.push(block.text);
        }
    }
    const stripped = extractAndStripThinkBlocks(texts.join('\n'));
    return {
        text: stripped.visible,
        reasoning: [...thoughts, stripped.leaked].filter(Boolean).join('\n'),
    };
}

/** The thinking in one piece of a stream. */
export function deltaReasoning(delta: WireChatMessage | undefined): string {
    let reasoning = extractReasoningFields(delta);
    if (!Array.isArray(delta?.content)) return reasoning;
    for (const part of delta.content) {
        if (!part || typeof part !== 'object') continue;
        const block = part as ContentBlock;
        const inner = isThinkingBlock(block) ? block.thinking ?? block.text : '';
        if (typeof inner === 'string') reasoning += inner;
    }
    return reasoning;
}

/** The text in one piece of a stream. */
export function deltaVisibleText(delta: { content?: unknown } | undefined): string {
    if (typeof delta?.content === 'string') return delta.content;
    if (!Array.isArray(delta?.content)) return '';
    let text = '';
    for (const part of delta.content) {
        if (typeof part === 'string') {
            text += part;
            continue;
        }
        if (!part || typeof part !== 'object') continue;
        const block = part as ContentBlock;
        if (!isThinkingBlock(block) && typeof block.text === 'string') text += block.text;
    }
    return text;
}

/** Anthropic. A part that the provider hides is shown as a mark. */
export function extractMessagesThinking(content: unknown): string {
    if (!Array.isArray(content)) return '';
    const parts: string[] = [];
    for (const block of content) {
        if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            parts.push(block.thinking.trim());
        } else if (block?.type === 'redacted_thinking') {
            parts.push('[Thinking redacted by provider]');
        }
    }
    return parts.join('\n');
}

/** OpenAI Responses. The full text or the summary, because some gateways send only one. */
export function extractResponsesReasoning(output: unknown): string {
    if (!Array.isArray(output)) return '';
    const parts: string[] = [];
    for (const item of output) {
        if (item?.type !== 'reasoning') continue;
        if (Array.isArray(item.content)) {
            for (const block of item.content) {
                if (block?.type === 'output_text' && typeof block.text === 'string') parts.push(block.text);
            }
        }
        if (Array.isArray(item.summary)) {
            for (const block of item.summary) {
                if (block?.type === 'summary_text' && typeof block.text === 'string') parts.push(block.text);
            }
        }
    }
    return parts.join('\n');
}

const messagesText = (data: WireBody): string => (Array.isArray(data.content)
    ? data.content
        .filter((block: { type?: unknown } | null) => block?.type === 'text')
        .map((block: { text?: unknown }) => block.text)
        .join('\n')
    : data.text || '');

/**
 * Reads the text and the thinking from a provider's answer, for all four formats. `statedReasoning` is what the proxy
 * already found.
 */
export const readWireBody = (
    format: ProviderConfig['apiFormat'],
    data: WireBody,
    statedReasoning?: string,
): { text: string; reasoning: string } => {
    const stated = statedReasoning || '';
    const withoutThinkTags = (rawText: string, thinking: string) => {
        const { visible, leaked } = extractAndStripThinkBlocks(rawText);
        return { text: visible, reasoning: [thinking, leaked].filter(Boolean).join('\n\n') };
    };
    if (format === 'messages') {
        return withoutThinkTags(messagesText(data), stated || extractMessagesThinking(data.content));
    }
    if (format === 'responses') {
        return withoutThinkTags(data.output_text || '', stated || extractResponsesReasoning(data.output));
    }
    if (format === 'google') {
        const parsed = parseGeminiResponse(data);
        return withoutThinkTags(parsed.text, stated || parsed.reasoning);
    }
    const message = data.choices?.[0]?.message || {};
    const split = splitChatContent(message.content);
    return {
        text: split.text,
        reasoning: mergeReasoningParts([stated || extractReasoningFields(message), split.reasoning], '\n\n'),
    };
};

/** The tool calls of a whole `chat_completions` answer. Arguments that are no JSON are kept as text for the repair. */
export const readToolCalls = (calls: WireChatMessage['tool_calls']): ToolCall[] => (calls || []).map(
    (call: WireToolCall | null, index) => {
        const raw = call?.function?.arguments;
        let args: unknown;
        try {
            args = raw ? JSON.parse(raw) : {};
        } catch {
            args = { raw: raw || '', _invalidJsonRaw: raw || '' };
        }
        return {
            id: call?.id || `call_${index}`,
            name: String(call?.function?.name || ''),
            arguments: args && typeof args === 'object' ? args as Record<string, unknown> : {},
        };
    }).filter(call => call.name);

/** Forgives code fences and trailing commas. Arguments that were cut off come back as `_unparsed`. */
export const parseStreamedToolArguments = (raw: string): Record<string, unknown> => {
    if (!raw.trim()) return {};
    return parseTolerantJsonObject(raw) ?? { _unparsed: raw };
};
