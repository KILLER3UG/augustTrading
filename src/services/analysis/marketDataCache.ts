/**
 * The in-memory TTL cache and in-flight coalescing shared by the market data
 * reads. One map per process: every module that imports these helpers sees the
 * same entries, so a read cached by one fetcher is a hit for the next.
 */

import { intervalMsOf } from '../../utils/chartIntervals';

// Simple in-memory cache with eviction
const cache: Map<string, { data: unknown; timestamp: number }> = new Map();
const CACHE_TTL = 30000; // 30 seconds
const MAX_CACHE_SIZE = 100; // Maximum number of cached entries
// In-flight dedupe: concurrent identical requests share one promise instead of
// fanning out N identical exchange calls.
const inFlight: Map<string, Promise<unknown>> = new Map();

/**
 * Get cached data or fetch new
 */
export const getCached = <T>(key: string, ttlMs: number = CACHE_TTL): T | null => {
    const cached = cache.get(key);
    if (cached && Date.now() - cached.timestamp < ttlMs) {
        return cached.data as T;
    }
    return null;
};

/** `asOf` is when the data was asked for; a slow answer is as old as its question. */
export const setCache = (key: string, data: unknown, asOf: number = Date.now()): void => {
    // Evict expired entries first
    if (cache.size >= MAX_CACHE_SIZE) {
        const now = Date.now();
        for (const [k, v] of cache) {
            if (now - v.timestamp >= CACHE_TTL) {
                cache.delete(k);
            }
        }
    }
    // If still over limit, evict oldest entries
    if (cache.size >= MAX_CACHE_SIZE) {
        const entries = [...cache.entries()].sort((a, b) => a[1].timestamp - b[1].timestamp);
        const toRemove = entries.slice(0, Math.ceil(MAX_CACHE_SIZE * 0.25)); // Remove oldest 25%
        for (const [k] of toRemove) {
            cache.delete(k);
        }
    }
    cache.set(key, { data, timestamp: asOf });
};

/** Candles from the cache, else from `read`. A copy is dropped once its newest bar has
 *  closed since it was asked for: it holds that bar half-finished, and a reader that
 *  keeps closed bars only would take it for the final one. */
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

/**
 * Cache lookup, in-flight coalescing, the store and the in-flight release.
 * The caller owns the fetch, its log lines and its failure semantics.
 */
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

/** Drop every cached entry (the futures test hook resets this). */
export const clearMarketDataCache = (): void => {
    cache.clear();
};

/** Drop the in-flight promises (the full test reset clears both layers). */
export const clearMarketDataInFlight = (): void => {
    inFlight.clear();
};
