/** How long data with candles may be kept: until the current candle closes, since that changes the last row. */

import { intervalMsOf } from './chartIntervals';

/** Every other interval uses the fixed time. */
const ALIGNED_INTERVALS: ReadonlySet<string> = new Set(['5m', '15m', '1h']);

const FLAT_TTL_MS = 30_000;
const MAX_TTL_MS = 300_000;
const FLOOR_MS = 5_000;

/** In milliseconds. Never less than `FLOOR_MS`, or the last seconds of a candle would cause a request each time. */
export const candleAlignedTtlMs = (interval: string, now: number): number => {
    const span = ALIGNED_INTERVALS.has(interval) ? intervalMsOf(interval) : undefined;
    if (!span) return FLAT_TTL_MS;
    const remaining = span - (now % span);
    return Math.max(FLOOR_MS, Math.min(remaining, MAX_TTL_MS));
};
