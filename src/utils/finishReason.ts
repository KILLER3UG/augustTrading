/**
 * Why a model stopped writing. An answer that was cut off at the token limit looks like a normal answer, so this is the
 * only way to know.
 */

import { isRecord } from './isRecord';

export type FinishReason =
    | 'stop'
    | 'length'
    | 'tool_calls'
    | 'content_filter'
    | 'refusal'
    | 'error'
    | 'unknown';

/** A failed call is no cut: it throws an error. */
export const truncatesOutput = (reason: FinishReason): boolean => reason === 'length';

const TRUNCATION_TOKENS = new Set([
    'length',
    'max_tokens',
    'max_output_tokens',
    'token_limit',
    'model_max_tokens',
]);

const STOP_TOKENS = new Set([
    'stop', 'end_turn', 'stop_sequence', 'complete', 'completed',
    'eos', 'max_length_reached_no', 'response',
]);

const TOOL_TOKENS = new Set(['tool_calls', 'tool_use', 'function_call', 'mcp_call']);
const FILTER_TOKENS = new Set(['content_filter', 'safety', 'recitation', 'prohibited_content']);
const REFUSAL_TOKENS = new Set(['refusal']);

/** An unknown value stays `unknown`, so that a new one doesn't pass as a complete answer. */
export const normalizeFinishReason = (raw: unknown): FinishReason => {
    if (typeof raw !== 'string') return 'unknown';
    const token = raw.trim().toLowerCase();
    if (!token) return 'unknown';
    if (TRUNCATION_TOKENS.has(token)) return 'length';
    if (STOP_TOKENS.has(token)) return 'stop';
    if (TOOL_TOKENS.has(token)) return 'tool_calls';
    if (FILTER_TOKENS.has(token)) return 'content_filter';
    if (REFUSAL_TOKENS.has(token)) return 'refusal';
    // Such as `model_context_window_exceeded`.
    if (token.includes('context') || token.includes('error')) return 'error';
    if (token.includes('max_token') || token.includes('length')) return 'length';
    return 'unknown';
};

type Body = Record<string, unknown>;

const read = (value: unknown): string | undefined =>
    typeof value === 'string' ? value : undefined;

const firstField = (value: unknown, key: string): unknown => {
    const first: unknown = Array.isArray(value) ? value[0] : undefined;
    return isRecord(first) ? first[key] : undefined;
};

/** Undefined when the provider sent no reason. That is not the same as `unknown` and never counts as a cut. */
export const extractFinishReason = (data: unknown): FinishReason | undefined => {
    if (!data || typeof data !== 'object') return undefined;
    const body = data as Body;

    // Chat completions.
    const chat = read(firstField(body.choices, 'finish_reason'));
    if (chat) return normalizeFinishReason(chat);

    // Anthropic.
    const anthropic = read(body.stop_reason);
    if (anthropic) return normalizeFinishReason(anthropic);

    // OpenAI Responses: a cut answer has the status `incomplete`.
    const status = read(body.status);
    if (status) {
        if (status.toLowerCase() === 'incomplete') {
            const why = read(isRecord(body.incomplete_details) ? body.incomplete_details.reason : undefined);
            return why ? normalizeFinishReason(why) : 'length';
        }
        if (status.toLowerCase() === 'failed') return 'error';
        if (status.toLowerCase() === 'cancelled') return 'error';
        return normalizeFinishReason(status);
    }

    // Google.
    const gemini = read(firstField(body.candidates, 'finishReason'));
    if (gemini) return normalizeFinishReason(gemini);

    return undefined;
};

let windowOpen = false;
let truncatedCalls = 0;
let callsObserved = 0;
/** The result of the last closed count, for readers that come after the run. */
let closedSummary: TruncationSummary = { truncated: false, truncatedCalls: 0, callsObserved: 0 };

interface TruncationSummary {
    truncated: boolean;
    truncatedCalls: number;
    callsObserved: number;
}

/** Starts a count. */
export const beginTruncationWindow = (): void => {
    windowOpen = true;
    truncatedCalls = 0;
    callsObserved = 0;
    closedSummary = { truncated: false, truncatedCalls: 0, callsObserved: 0 };
};

export const recordFinishReason = (reason: FinishReason | undefined): void => {
    if (!windowOpen || reason === undefined) return;
    callsObserved += 1;
    if (truncatesOutput(reason)) truncatedCalls += 1;
};

/** Ends the count and returns it. Later calls belong to another run. */
export const consumeTruncations = (): TruncationSummary => {
    const summary = { truncated: truncatedCalls > 0, truncatedCalls, callsObserved };
    windowOpen = false;
    truncatedCalls = 0;
    callsObserved = 0;
    closedSummary = summary;
    return summary;
};

/** The running count, or else the last one. */
export const peekTruncations = (): TruncationSummary => (
    windowOpen
        ? { truncated: truncatedCalls > 0, truncatedCalls, callsObserved }
        : closedSummary
);

/**
 * Runs a turn and counts the answers that were cut. Use the count that is returned: `peekTruncations` shows only the
 * latest run in the app. A failed or stopped turn closes its count too.
 */
export const withTruncationWindow = async <T>(
    fn: (record: FinishReasonSink) => Promise<T>,
): Promise<{ value: T; summary: TruncationSummary }> => {
    // Each run has its own count, so two at the same time don't mix.
    const frame = { callsObserved: 0, truncatedCalls: 0 };
    const record: FinishReasonSink = (reason) => {
        if (reason === undefined) return;
        frame.callsObserved += 1;
        if (truncatesOutput(reason)) frame.truncatedCalls += 1;
    };
    const value = await fn(record);
    const summary: TruncationSummary = {
        truncated: frame.truncatedCalls > 0,
        truncatedCalls: frame.truncatedCalls,
        callsObserved: frame.callsObserved,
    };
    closedSummary = summary;
    windowOpen = false;
    return { value, summary };
};

/** The recorder of one run. `recordFinishReason` is for a request outside any run. */
type FinishReasonSink = (reason: FinishReason | undefined) => void;

/** The sentence for the trader when an answer was cut off. */
export const truncationNotice = (summary: TruncationSummary): string => {
    if (!summary.truncated) return '';
    const calls = summary.truncatedCalls === 1
        ? 'one answer'
        : `${summary.truncatedCalls} answers`;
    return `THE PROVIDER STOPPED EARLY: ${calls} in this run hit the token ceiling, so the text may be cut off mid-thought. Re-ask, or use a model with a bigger context window.`;
};

/** Test/seam helper: a fresh module state per case. */
