/** Estimates how many tokens a message takes: its text, tool calls and images. */

import { estimateTokens } from '../../../utils/tokenEstimate';
import type { ChatMessage, ContentPart } from '../GenericProviderService';

/** A guess, since the size of the data says nothing. Too high only shortens a chat earlier. */
export const IMAGE_TOKENS = 1_500;

/** The text of a message, without its images. */
export const textOf = (content: ChatMessage['content']): string => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map((part: ContentPart) => (part?.type === 'text' ? part.text ?? '' : '')).join('\n');
};

/** Equal for the same content, so an estimate can be kept until the message changes. */
export const contentKey = (content: ChatMessage['content']): string => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map(part => {
        if (part?.type === 'text') return `t:${part.text ?? ''}`;
        return part?.type === 'image_url' ? 'i' : '?';
    }).join('\u0000');
};

export const callsKey = (calls: ChatMessage['tool_calls']): string =>
    (calls ?? []).map(call => `${call.id}|${call.function?.name ?? ''}|${call.function?.arguments ?? ''}`).join('\u0000');

const countTokens = ({ content, tool_calls: calls }: ChatMessage): number => {
    const images = Array.isArray(content) ? content.filter(part => part?.type === 'image_url').length : 0;
    const inCalls = (calls ?? []).map(call => estimateTokens(`${call.function?.name ?? ''} ${call.function?.arguments ?? ''}`));
    return [estimateTokens(textOf(content)), images * IMAGE_TOKENS, ...inCalls].reduce((a, b) => a + b, 0);
};

const estimates = new WeakMap<ChatMessage, { content: string; calls: string; tokens: number }>();

const estimateMessageTokens = (message: ChatMessage): number => {
    const content = contentKey(message.content);
    const calls = callsKey(message.tool_calls);
    const known = estimates.get(message);
    if (known?.content === content && known.calls === calls) return known.tokens;
    const tokens = countTokens(message);
    estimates.set(message, { content, calls, tokens });
    return tokens;
};

export const estimateMessagesTokens = (messages: readonly ChatMessage[]): number =>
    messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
