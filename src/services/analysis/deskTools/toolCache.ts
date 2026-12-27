import { candleAlignedTtlMs } from '../../../utils/candleTtl';
import { CACHEABLE_TOOLS, STAMPED_TOOLS } from '../../../utils/toolKinds';
import type { DeskToolCall } from './types';

/**
 * Keeps market data from the exchange for a short time, so that several seats asking the same thing cause one request.
 * Only market reads are kept. Everything else must run every time, or a read right after a write shows the old state.
 */

export const TOOL_CACHE_TTL_MS = 30_000;
const TOOL_CACHE_MAX = 200;

/** How many characters `read_tool_output` returns at once. */
export const READ_PAGE_CHARS = 2000;

/** Stands in for the conversation id when a caller has none. The same until August restarts. */
export const DESK_BOOT_SESSION_ID = `desk-${new Date().toISOString().slice(0, 10)}`;

export const toolCache = new Map<string, { at: number; ttl: number; content: string }>();

/** Lookups that a turn started while the model was still writing, by `prewarmKey`. */
export const inFlightPrewarm = new Map<string, Promise<unknown>>();

/** Never pass a "data unavailable" result: a short outage would then last until the entry expires. */
export const cacheTool = (key: string, content: string, ttl: number = TOOL_CACHE_TTL_MS): void => {
    if (toolCache.size >= TOOL_CACHE_MAX && !toolCache.has(key)) {
        const oldest = toolCache.keys().next();
        if (!oldest.done) toolCache.delete(oldest.value);
    }
    toolCache.set(key, { at: Date.now(), ttl, content });
};

/** The same for the same tool, chart and arguments. */
export const toolCacheKey = (call: DeskToolCall, scope?: string): string =>
    `${call.name}@${scope || 'anysymbol'}:${JSON.stringify(call.arguments ?? {}, Object.keys(call.arguments ?? {}).sort())}`;

/** The chart that fills in missing arguments. It needs the interval too: 15m and 4h charts of one coin differ. */
export const chartCacheScope = (symbol?: string | null, interval?: string | null): string | undefined =>
    symbol || interval ? `${symbol || 'anysymbol'}/${interval || 'anyinterval'}` : undefined;

/** Includes the turn, because a lookup ends when the turn that started it is stopped. */
export const prewarmKey = (turnScope: string, cacheKey: string): string => `${turnScope}|${cacheKey}`;

/** Put in front of stored data, so the model doesn't take it for a new reading. */
export const cacheAgeNote = (ageMs: number, ttlMs: number = TOOL_CACHE_TTL_MS): string =>
    `[DESK CACHE — this payload was fetched ${Math.round(ageMs / 1000)}s ago and is being replayed for the ${Math.round(ttlMs / 1000)}s window; the price stamp below (when present) is live.]`;

/** The answer to a call that this turn already made. It must not sound like a failure, or the model tries again. */
export const repeatCallNotice = (name: string, label: string, ageMs: number): string =>
    `ALREADY FETCHED — ${label} was called ${Math.round(ageMs / 1000)}s ago in this turn `
    + 'with these exact arguments and its full result is in your context above; it is '
    + 'not repeated here. '
    + `This is not a failure, and within the ${TOOL_CACHE_TTL_MS / 1000}s desk-cache window `
    + 'the data has not changed. Answer from the result you '
    + `already have — calling ${name} again with the same arguments returns this note, `
    + 'not the data.';

/** How long data with candles may be kept: until the current 5-minute candle closes, the shortest one it contains. */
export const klineBackedCacheTtlMs = (now: number): number => candleAlignedTtlMs('5m', now);

export const cacheableResult = (name: string): boolean =>
    CACHEABLE_TOOLS.has(name) || name.startsWith('custom_');

/**
 * Whether a repeated call may be answered with `repeatCallNotice`. Not for tools that add the live price, since that
 * is new each time. Not for the trader's custom tools either: one may write something, so each call must really run.
 */
export const isRepeatGatedTool = (name: string): boolean =>
    CACHEABLE_TOOLS.has(name) && !STAMPED_TOOLS.has(name);

/** Runs when a turn starts. It leaves running lookups and stored long results alone, because another turn may be using
 *  them. */
export const clearDeskToolCache = (): void => {
    toolCache.clear();
};
