import type { ToolCallOutcome } from './types';

/** Spots a model that repeats itself. The limit on rounds would let it go on until every round is used up. */

const SAME_CALL_LIMIT = 3;

/** How often the newest calls repeat: 3 for the same call three times, 2 for two calls taking turns twice, else 0. */
export const detectStalledLoop = (history: string[]): number => {
    if (history.length < 2) return 0;
    const last = history[history.length - 1];
    if (history.slice(-SAME_CALL_LIMIT).filter(h => h === last).length >= SAME_CALL_LIMIT) return SAME_CALL_LIMIT;
    const [a, b, c, d] = history.slice(-4);
    return d !== undefined && a === c && b === d && a !== b ? 2 : 0;
};

/** The last call, when it failed twice in a row with the same arguments. Data that was only unavailable doesn't count. */
export const detectConsecutiveToolFailures = (history: ToolCallOutcome[]): ToolCallOutcome | null => {
    if (history.length < 2) return null;
    const last = history[history.length - 1];
    const prev = history[history.length - 2];
    const failed = (r: ToolCallOutcome): boolean => !r.dataUnavailable && (!r.ok || r.refused);
    if (!failed(last) || !failed(prev)) return null;
    if (last.name !== prev.name || last.args !== prev.args) return null;
    // Two failures in one round are not a retry: the model had not seen the first one yet.
    if (last.round !== undefined && last.round === prev.round) return null;
    return last;
};
