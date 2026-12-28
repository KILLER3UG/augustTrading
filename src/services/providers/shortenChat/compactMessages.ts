/**
 * Shortens a chat that has grown too long for the model. Every tool result stays in the request, so a turn with many
 * lookups grows quickly.
 * The oldest text goes first: images, then tool results, then answers, then whole turns. The question and the newest
 * messages stay. Every cut leaves a note for the model and a line for the trader.
 */

import type { ProviderConfig } from '../../../types/provider';
import {
    DEFAULT_OUTPUT_RESERVE_TOKENS, MIN_KEEP_MESSAGES, promptTokenCeiling, resolveContextWindow, type ContextWindowSource,
} from '../../../utils/contextWindow';
import type { ChatMessage } from '../GenericProviderService';
import { DEFAULT_MAX_HISTORY_IMAGES } from './historyImages';
import { callsKey, contentKey } from './messageTokens';
import { activeTurnStartIndex, shorten, type CompactResult } from './shorten';

export interface CompactInput {
    messages: readonly ChatMessage[];
    /** The most tokens the messages may take. From `promptTokenCeiling`. */
    ceilingTokens: number;
    /** Messages at the end that are never touched. At least `MIN_KEEP_MESSAGES`. */
    keepAtLeast?: number;
    maxHistoryImages?: number;
    /** False only for `npm run bench:harness`, which measures what the list of dropped decisions is worth. */
    digest?: boolean;
}

/** The last result per chat, and what it was made from. */
let results = new WeakMap<readonly ChatMessage[], { madeFrom: string[]; result: CompactResult }>();

/** For tests. */
export const resetCompactResultCache = (): void => { results = new WeakMap(); };

const messageKeys = (m: ChatMessage): string[] =>
    [m.role, m.tool_call_id ?? '', m.name ?? '', contentKey(m.content), callsKey(m.tool_calls)];

/**
 * First only what is before the current turn. When that isn't enough, the current turn as well. The same chat with the
 * same limits gives the same result object.
 */
export const compactMessages = (input: CompactInput): CompactResult => {
    const { messages, ceilingTokens: maxTokens, maxHistoryImages: maxImages = DEFAULT_MAX_HISTORY_IMAGES } = input;
    const limits = {
        maxTokens, maxImages, keepLast: Math.max(MIN_KEEP_MESSAGES, input.keepAtLeast ?? 0), digest: input.digest !== false,
    };
    const madeFrom = [...Object.values(limits).map(String), ...messages.flatMap(messageKeys)];
    const last = results.get(messages);
    if (last?.madeFrom.length === madeFrom.length && madeFrom.every((key, i) => key === last.madeFrom[i])) return last.result;

    const gentle = shorten(messages, { ...limits, protectFrom: activeTurnStartIndex(messages) });
    const result = gentle.stillOver > 0 ? shorten(messages, { ...limits, protectFrom: Infinity }) : gentle;
    results.set(messages, { madeFrom, result });
    return result;
};

export interface WireCompactResult extends CompactResult {
    windowTokens: number;
    /** Where the size of the window comes from. */
    windowSource: ContextWindowSource;
    ceilingTokens: number;
}

/**
 * Shortens a chat to what the model can take. `windowTokens` is a limit that the provider just stated. It goes before
 * all others, also before the number in Settings.
 */
export const compactForWire = (
    config: ProviderConfig,
    messages: readonly ChatMessage[],
    { outputReserveTokens = DEFAULT_OUTPUT_RESERVE_TOKENS, windowTokens: stated, keepAtLeast }: {
        outputReserveTokens?: number; windowTokens?: number; keepAtLeast?: number;
    } = {},
): WireCompactResult => {
    const known = resolveContextWindow(config);
    const windowTokens = stated ?? known.tokens;
    const ceilingTokens = promptTokenCeiling(windowTokens, outputReserveTokens);
    return {
        ...compactMessages({ messages, ceilingTokens, keepAtLeast }),
        windowTokens,
        windowSource: stated !== undefined ? 'measured' : known.source,
        ceilingTokens,
    };
};
