/**
 * Talks to every AI provider, in four formats: `chat_completions` (OpenAI and most others), `messages` (Anthropic),
 * `responses` (OpenAI Responses) and `google` (Gemini). With or without streaming, with images, JSON answers and tool
 * calls. The parts are in ./request.
 */

import type { ProviderConfig } from '../../types/provider';
import { sendChatRequest } from './request/send';
import type { ChatMessage, ChatRequestOptions } from './request/types';

export { contextRecoveryMessages } from './request/contextRecovery';
export { unstreamedReasoningTail } from './request/desktop';
export { resolveEffectiveMaxTokens } from './request/limits';
export { readWireBody } from './request/readAnswer';
export { sendChatRequest, sendChatTurn, streamChatRequest } from './request/send';
export { createBrowserSseParser } from './request/sseParser';
export { reasoningPreambleMessages } from './request/thinking';
export type { ChatMessage, ChatRequestOptions, ChatTurnResult, ContentPart } from './request/types';

/** A message of the app (`text`) or of a provider (`content`). */
const toChatMessage = (msg: unknown): ChatMessage | null => {
    if (!msg || typeof msg !== 'object' || !('role' in msg)) return null;
    if ('text' in msg) {
        const role = String(msg.role).toLowerCase();
        return {
            role: role === 'user' || role === 'system' ? role : 'assistant',
            content: typeof msg.text === 'string' ? msg.text : '',
        };
    }
    return 'content' in msg ? msg as ChatMessage : null;
};

/** One question. The third argument is the system prompt, or the messages before it. */
export async function getQuickResponse(
    config: ProviderConfig,
    prompt: string,
    historyOrSystem?: string | readonly unknown[],
    options?: ChatRequestOptions
): Promise<string> {
    const messages: ChatMessage[] = [];
    if (typeof historyOrSystem === 'string') {
        if (historyOrSystem.trim()) messages.push({ role: 'system', content: historyOrSystem });
    } else {
        for (const msg of historyOrSystem ?? []) {
            const message = toChatMessage(msg);
            if (message) messages.push(message);
        }
    }
    if (!messages.some(m => m.content === prompt)) messages.push({ role: 'user', content: prompt });
    return sendChatRequest(config, messages, { maxTokens: 2048, ...options });
}

export async function testConnection(config: ProviderConfig): Promise<{ success: boolean; message: string }> {
    const selectedModel = config.selectedModel?.trim();
    if (!selectedModel) {
        return { success: false, message: 'Choose a model before testing the connection.' };
    }
    try {
        const result = await sendChatRequest(
            { ...config, selectedModel },
            [{ role: 'user', content: 'Reply with exactly: OK' }],
            { maxTokens: 64, temperature: 0, signal: AbortSignal.timeout(30_000) }
        );
        // A 200 can come with an empty or wrong answer.
        if (!/OK/i.test(result || '')) {
            return { success: false, message: `${config.name} · ${selectedModel} responded without the expected 'OK'.` };
        }
        return { success: true, message: `${config.name} · ${selectedModel} replied OK` };
    } catch (error) {
        return { success: false, message: (error as { message?: string }).message || 'Connection failed' };
    }
}
