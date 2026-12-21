/**
 * The in-memory TTL cache and in-flight coalescing shared by the market data
 * reads. One map per process: every module that imports these helpers sees the
 * same entries, so a read cached by one fetcher is a hit for the next.
 */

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

export const setCache = (key: string, data: unknown): void => {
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
    cache.set(key, { data, timestamp: Date.now() });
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
