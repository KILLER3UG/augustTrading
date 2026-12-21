/**
 * Finish-reason plumbing.
 *
 * Every wire format reports *why* a model stopped, under four different names
 * and value sets. Before this module nothing in production read any of them,
 * so an answer cut off at the token ceiling was indistinguishable from a
 * complete one — the verdict parser, the CONVICTION probe and the skill
 * evidence ledger all consumed truncated text as if it were the whole answer.
 *
 * Two surfaces:
 *   · pure normalization, so a caller can branch on one closed set of values;
 *   · a per-run truncation accumulator, because the ensemble call path threads
 *     40+ positional parameters and could not carry a flag without a rewrite.
 *     A run brackets itself with beginTruncationWindow()/consumeTruncations().
 */

import { isRecord } from './isRecord';

/** The closed set every format's stop signal normalizes onto. */
export type FinishReason =
    | 'stop'
    | 'length'
    | 'tool_calls'
    | 'content_filter'
    | 'refusal'
    | 'error'
    | 'unknown';

/**
 * The token ceiling was reached, so the answer is incomplete. `error` is not
 * included — a failed call already throws; this is specifically the silent
 * case where a call *succeeds* with a cut-off body.
 */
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

/** Map a provider's raw stop signal onto `FinishReason`. Unrecognized values
 *  return 'unknown' — deliberately not 'stop', so a new provider vocabulary is
 *  visible in telemetry instead of being silently classified as complete. */
export const normalizeFinishReason = (raw: unknown): FinishReason => {
    if (typeof raw !== 'string') return 'unknown';
    const token = raw.trim().toLowerCase();
    if (!token) return 'unknown';
    if (TRUNCATION_TOKENS.has(token)) return 'length';
    if (STOP_TOKENS.has(token)) return 'stop';
    if (TOOL_TOKENS.has(token)) return 'tool_calls';
    if (FILTER_TOKENS.has(token)) return 'content_filter';
    if (REFUSAL_TOKENS.has(token)) return 'refusal';
    // `model_context_window_exceeded` and friends arrive as longer phrases.
    if (token.includes('context') || token.includes('error')) return 'error';
    if (token.includes('max_token') || token.includes('length')) return 'length';
    return 'unknown';
};

type Body = Record<string, unknown>;

const read = (value: unknown): string | undefined =>
    typeof value === 'string' ? value : undefined;

/** `value[0][key]` when value is an array of records, else undefined. */
const firstField = (value: unknown, key: string): unknown => {
    const first: unknown = Array.isArray(value) ? value[0] : undefined;
    return isRecord(first) ? first[key] : undefined;
};

/**
 * Pull the stop signal out of any of the four response shapes. Returns
 * `undefined` when the provider sent none, which is NOT the same as 'unknown':
 * a missing signal must never be counted as a truncation, or every gateway that
 * omits the field would poison the run's truncation tally.
 */
export const extractFinishReason = (data: unknown): FinishReason | undefined => {
    if (!data || typeof data !== 'object') return undefined;
    const body = data as Body;

    // chat_completions: choices[].finish_reason
    const chat = read(firstField(body.choices, 'finish_reason'));
    if (chat) return normalizeFinishReason(chat);

    // Anthropic messages: stop_reason (absent on content_start-only bodies)
    const anthropic = read(body.stop_reason);
    if (anthropic) return normalizeFinishReason(anthropic);

    // OpenAI Responses: status + incomplete_details.reason. `incomplete` is
    // a SUCCESS-shaped response, which is precisely why it was being missed.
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

    // Google generateContent: candidates[].finishReason
    const gemini = read(firstField(body.candidates, 'finishReason'));
    if (gemini) return normalizeFinishReason(gemini);

    return undefined;
};

// ─── Per-run truncation tally ───────────────────────────────────────────────

let windowOpen = false;
let truncatedCalls = 0;
let callsObserved = 0;
/** What the last CLOSED window reported. `peekTruncations` falls back to this
 *  so the run that consumed the window can still read it afterwards, while
 *  nothing that happens later can be counted into it. */
let closedSummary: TruncationSummary = { truncated: false, truncatedCalls: 0, callsObserved: 0 };

interface TruncationSummary {
    /** True only when a call inside the window actually hit the token ceiling. */
    truncated: boolean;
    truncatedCalls: number;
    callsObserved: number;
}

/** Open a tally window. Idempotent-safe: nested begins do not double-count. */
export const beginTruncationWindow = (): void => {
    windowOpen = true;
    truncatedCalls = 0;
    callsObserved = 0;
    closedSummary = { truncated: false, truncatedCalls: 0, callsObserved: 0 };
};

/** Record one normalized finish reason. Cheap to call from any transport. */
export const recordFinishReason = (reason: FinishReason | undefined): void => {
    if (!windowOpen || reason === undefined) return;
    callsObserved += 1;
    if (truncatesOutput(reason)) truncatedCalls += 1;
};

/** Close the window and report what happened inside it. Recording stops here:
 *  a later call from anywhere else in the app belongs to a different run. The
 *  closed figure stays readable through `peekTruncations` until the next
 *  `beginTruncationWindow`, because the verdict finalizer runs after the
 *  generator that owns the window has already finished. */
export const consumeTruncations = (): TruncationSummary => {
    const summary = { truncated: truncatedCalls > 0, truncatedCalls, callsObserved };
    windowOpen = false;
    truncatedCalls = 0;
    callsObserved = 0;
    closedSummary = summary;
    return summary;
};

/** Read the tally: live while a window is open, otherwise whatever the last
 *  closed one found. Never zero-and-meaningless, so a caller cannot mistake
 *  "no window was open" for "nothing was truncated". */
export const peekTruncations = (): TruncationSummary => (
    windowOpen
        ? { truncated: truncatedCalls > 0, truncatedCalls, callsObserved }
        : closedSummary
);

/**
 * Run a turn inside a truncation window and report what it found.
 *
 * `recordFinishReason` only counts while a window is open, so a tally that
 * nothing brackets records NOTHING — which is why the window functions had
 * no production caller and every run reported "complete" even when the
 * provider stopped at the token ceiling. A caller that wants to know whether
 * ITS answer was cut off brackets the turn with this and reads the summary
 * it gets back.
 *
 * The window is closed in a `finally`, so an aborted or failed turn still
 * closes it: a leaked window would let the NEXT run's finish reasons land in
 * this one's tally.
 *
 * The tally is one process-wide counter, not per-connection — the window API
 * has always been a single slot, and a second concurrent bracket would reset
 * the first. So the summary RETURNED here is the reading to use; the global
 * `peekTruncations()` is only a fallback for a caller that brackets nothing
 * of its own.
 */
export const withTruncationWindow = async <T>(
    fn: (record: FinishReasonSink) => Promise<T>,
): Promise<{ value: T; summary: TruncationSummary }> => {
    // ONE frame per bracket, owned by its caller. The tally used to be one global
    // slot, so a second turn starting anywhere in the app reset the first one's
    // counters and both runs read the wrong number (the 2026-10-27 audit L-7). The frame
    // travels to the transport as a callback, so a run can only ever count ITS OWN
    // requests — no async-context magic, and no reset to race.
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
    // The closed reading stays available to a verdict finalizer that runs after
    // the bracket returned; nothing later can be counted into it.
    closedSummary = summary;
    windowOpen = false;
    return { value, summary };
};

/** A per-run recorder. `recordFinishReason` remains the fallback for a transport
 *  called outside any bracket. */
type FinishReasonSink = (reason: FinishReason | undefined) => void;

/**
 * The one sentence a run shows when the provider stopped early.
 *
 * The tally is the only way to know an answer was cut off at the token
 * ceiling — a truncated body is a SUCCESS-shaped response, so nothing else
 * in the transport reports it. Re-deriving it from a missing sentence is
 * exactly what `AGENTS.md` forbids ("Read the ceiling with
 * `peekTruncations()`; don't re-derive it from a missing regex match").
 */
export const truncationNotice = (summary: TruncationSummary): string => {
    if (!summary.truncated) return '';
    const calls = summary.truncatedCalls === 1
        ? 'one answer'
        : `${summary.truncatedCalls} answers`;
    return `THE PROVIDER STOPPED EARLY: ${calls} in this run hit the token ceiling, so the text may be cut off mid-thought. Re-ask, or use a model with a bigger context window.`;
};

/** Test/seam helper: a fresh module state per case. */
