/** One short-lived store for every market read, so what one part of the app fetched serves the next. */
import { intervalMsOf } from '../../../utils/chartIntervals';

const cache: Map<string, { data: unknown; timestamp: number }> = new Map();
const CACHE_TTL = 30_000;
const MAX_CACHE_SIZE = 100;
/** Requests under way. A second caller waits for the first one's answer. */
const inFlight: Map<string, Promise<unknown>> = new Map();

/** Null when there is nothing, or it is older than `ttlMs`. */
export const getCached = <T>(key: string, ttlMs: number = CACHE_TTL): T | null => {
    const cached = cache.get(key);
    if (cached && Date.now() - cached.timestamp < ttlMs) {
        return cached.data as T;
    }
    return null;
};

/** `asOf` is when the data was asked for; a slow answer is as old as its question. */
export const setCache = (key: string, data: unknown, asOf: number = Date.now()): void => {
    if (cache.size >= MAX_CACHE_SIZE) {
        const now = Date.now();
        for (const [k, v] of cache) {
            if (now - v.timestamp >= CACHE_TTL) {
                cache.delete(k);
            }
        }
    }
    // Still full of fresh entries: drop the oldest quarter.
    if (cache.size >= MAX_CACHE_SIZE) {
        const entries = [...cache.entries()].sort((a, b) => a[1].timestamp - b[1].timestamp);
        const toRemove = entries.slice(0, Math.ceil(MAX_CACHE_SIZE * 0.25));
        for (const [k] of toRemove) {
            cache.delete(k);
        }
    }
    cache.set(key, { data, timestamp: asOf });
};

/**
 * Candles from the store, else from `read`. A stored copy is dropped once its newest bar has closed: it holds that bar
 * half finished, and a reader that keeps closed bars only would take it for the final one.
 */
export const cachedCandles = async <T extends { time: number }>(
    key: string,
    timeframe: string,
    read: () => Promise<T[]>,
): Promise<T[]> => {
    const cached = getCached<T[]>(key);
    const closesAt = (cached?.[cached.length - 1]?.time ?? 0) + (intervalMsOf(timeframe) ?? 0);
    const closedSince = closesAt > (cache.get(key)?.timestamp ?? 0) && Date.now() >= closesAt;
    if (cached && !closedSince) return cached;
    const askedAt = Date.now();
    const candles = await read();
    setCache(key, candles, askedAt);
    return candles;
};

/** From the store, from a request already under way, or from `fetchPage`. `onError` decides what a failure answers. */
export const fetchOnceInFlight = <T>(
    cacheKey: string,
    fetchPage: () => Promise<T>,
    onError: (error: unknown) => T,
): Promise<T> => {
    const cached = getCached<T>(cacheKey);
    if (cached) return Promise.resolve(cached);
    const pending = inFlight.get(cacheKey) as Promise<T> | undefined;
    if (pending) return pending;

    const promise = (async () => {
        try {
            const value = await fetchPage();
            setCache(cacheKey, value);
            return value;
        } catch (error) {
            return onError(error);
        } finally {
            inFlight.delete(cacheKey);
        }
    })();
    inFlight.set(cacheKey, promise);
    return promise;
};

export const clearMarketDataCache = (): void => {
    cache.clear();
};

/** For tests. */
export const clearMarketDataInFlight = (): void => {
    inFlight.clear();
};
