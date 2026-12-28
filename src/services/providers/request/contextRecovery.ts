import type { ProviderConfig } from '../../../types/provider';
import { contextLengthLimitFromError, recordMeasuredContextWindow } from '../../../utils/contextWindow';
import { compactForWire } from '../shortenChat/compactMessages';
import type { ChatMessage, ChatRequestOptions } from './types';

/** The chat doesn't fit even after it was shortened, so another try would fail the same way. */
export class ContextFullError extends Error {
    readonly code = 'CONTEXT_FULL' as const;
    readonly stillOver: number;
    readonly ceilingTokens: number;

    constructor(notice: string, stillOver: number, ceilingTokens: number) {
        super(notice);
        this.name = 'ContextFullError';
        this.stillOver = stillOver;
        this.ceilingTokens = ceilingTokens;
    }
}

/**
 * When a provider refuses a request for its length, it states the limit. August remembers it and shortens the chat to
 * fit. Null when the error is about something else, or nothing could be shortened.
 */
export function contextRecoveryMessages(
    config: ProviderConfig,
    messages: ChatMessage[],
    options: ChatRequestOptions | undefined,
    error: unknown,
): ChatMessage[] | null {
    const message = (error as { message?: unknown })?.message;
    const limit = contextLengthLimitFromError(typeof message === 'string' ? message : '');
    if (!limit) return null;
    recordMeasuredContextWindow(config.id, config.selectedModel, limit);
    const compacted = compactForWire(config, messages, {
        outputReserveTokens: options?.maxTokens,
        windowTokens: limit,
    });
    if (compacted.stillOver > 0) {
        throw new ContextFullError(compacted.notice, compacted.stillOver, compacted.ceilingTokens);
    }
    if (!compacted.changed) return null;
    if (compacted.notice) options?.onContextCompact?.(compacted.notice);
    return compacted.messages;
}
