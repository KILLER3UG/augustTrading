import type { ProviderConfig } from '../../../types/provider';
import { DEFAULT_OUTPUT_RESERVE_TOKENS, measuredContextWindow, outputTokenBudget } from '../../../utils/contextWindow';
import { compactForWire } from '../../providers/shortenChat/compactMessages';
import type { ChatMessage } from '../../providers/GenericProviderService';

/** A reply can't be shorter than this and still be useful. */
const MIN_OUTPUT_TOKENS = 128;

export interface CompactedOutbound {
    messages: ChatMessage[];
    maxTokens: number;
    /** The model's context window. */
    windowTokens: number;
    /** The most tokens the messages may take. */
    ceilingTokens: number;
    /** What the messages take now. */
    afterTokens: number;
    /** Characters saved by shortening old tool results. */
    microCompactChars: number;
}

/**
 * Fits the messages and the reply into the model's context window before they are sent. `report` gets a line for
 * whatever was cut. Throws when not even a short reply would fit.
 */
export const compactOutbound = (
    config: ProviderConfig,
    messages: ChatMessage[],
    maxTokens: number | undefined,
    report?: (line: string) => void,
): CompactedOutbound => {
    const requested = maxTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS;
    // A window that the provider itself reported when it refused a request beats the one in Settings.
    const measured = measuredContextWindow(config.id ?? '', config.selectedModel);
    const result = compactForWire(config, messages, {
        outputReserveTokens: requested,
        ...(measured ? { windowTokens: measured } : {}),
    });
    // Also when it is still too long, or nothing explains the provider's refusal that follows.
    if ((result.changed || result.stillOver > 0) && result.notice) report?.(result.notice);

    // The reply counts against the same window as the messages.
    const available = outputTokenBudget(result.windowTokens, result.afterTokens);
    if (available < MIN_OUTPUT_TOKENS) {
        const line = `CONTEXT WINDOW TOO SMALL: ${result.windowTokens.toLocaleString()} tokens cannot hold this prompt plus a reply`
            + ` (${result.afterTokens.toLocaleString()} estimated prompt tokens, ${result.ceilingTokens.toLocaleString()}-token ceiling).`
            + ' Raise the provider context window or shorten the conversation.';
        report?.(line);
        throw new Error(line);
    }
    const effective = Math.min(requested, available);
    if (effective < requested) {
        report?.(`OUTPUT BUDGET: ${requested.toLocaleString()} output tokens requested, ${effective.toLocaleString()} fit the ${result.windowTokens.toLocaleString()}-token window.`);
    }
    return {
        messages: result.messages,
        maxTokens: effective,
        windowTokens: result.windowTokens,
        ceilingTokens: result.ceilingTokens,
        afterTokens: result.afterTokens,
        microCompactChars: result.microCompactChars,
    };
};
