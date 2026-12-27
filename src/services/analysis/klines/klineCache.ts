/**
 * Keeps fetched candles until the current bar closes, and lets callers that ask for the same candles at the
 * same time share one request.
 */
import type { Kline } from '../../../types';
import { candleAlignedTtlMs } from '../../../utils/candleTtl';

const MAX_ENTRIES = 200;

const cache = new Map<string, { at: number; ttl: number; data: Kline[] }>();
const inFlight = new Map<string, Promise<unknown>>();

/** The saved candles, or null when there are none or they are out of date. */
export const freshKlines = (key: string): Kline[] | null => {
    const entry = cache.get(key);
    return entry && Date.now() - entry.at < entry.ttl ? entry.data : null;
};

export const saveKlines = (key: string, interval: string, data: Kline[]): void => {
    const now = Date.now();
    cache.set(key, { at: now, ttl: candleAlignedTtlMs(interval, now), data });
    for (const [savedKey, entry] of cache) {
        if (now - entry.at >= entry.ttl) cache.delete(savedKey);
    }
    // A Map lists its keys oldest first.
    for (const oldest of cache.keys()) {
        if (cache.size <= MAX_ENTRIES) break;
        cache.delete(oldest);
    }
};

/** Joins the request already running under `key`, or starts one. */
export const shareRequest = <T>(key: string, start: () => Promise<T>): Promise<T> => {
    const running = inFlight.get(key) as Promise<T> | undefined;
    if (running) return running;
    const request = start().finally(() => inFlight.delete(key));
    inFlight.set(key, request);
    return request;
};
