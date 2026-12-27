/**
 * Requests to Binance: tries its other hosts when one fails, and slows down before Binance blocks this computer. Its
 * limits count per internet address, not per host.
 */
import {
    BINANCE_FUTURES_REST_BASES,
    BINANCE_SPOT_REST_BASES,
} from '../../../config/exchangeEndpoints';
import { clearMarketDataCache } from './cache';
import { devLog } from '../../../utils/devLog';

const BINANCE_ENDPOINTS = BINANCE_SPOT_REST_BASES;

/** For prices a screen refreshes every few seconds. Three hosts are tried in turn, so a long wait here would hold the
 *  screen up three times over. */
export const POINT_IN_TIME_FETCH_MS = 4000;

// Never the testnet: it answers with made-up prices when the real hosts are blocked.
const BINANCE_FUTURES_ENDPOINTS = BINANCE_FUTURES_REST_BASES;

/** A host behind a bot check can answer 'ok' with nothing in it. That counts as no answer. Reads only the start of a copy. */
const hasAnswer = async (response: Response): Promise<boolean> => {
    if (!response.ok) return false;
    if (typeof response.clone !== 'function') return true;
    const reader = response.clone().body?.getReader();
    if (!reader) return false;
    const first = await reader.read();
    void reader.cancel().catch(() => undefined);
    return !first.done && first.value.length > 0;
};

/** Spot prices. Tries each host in turn and throws when all fail. */
export const robustBinanceFetch = async (apiPath: string, timeoutMs: number = 10000): Promise<Response> => {
    let lastError: Error | null = null;
    let lastStatus: number | null = null;

    for (const baseUrl of BINANCE_ENDPOINTS) {
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

            const response = await fetchImpl(`${baseUrl}${apiPath}`, {
                method: 'GET',
                signal: controller.signal
            });

            const answered = await hasAnswer(response);
            clearTimeout(timeoutId);

            if (answered) {
                return response;
            } else {
                lastStatus = response.status;
                if (FUTURES_FETCH_DEBUG) console.warn(`[MarketDataService] ${baseUrl} returned ${response.status}, trying next...`);
            }
        } catch (error) {
            lastError = error as Error;
            if (FUTURES_FETCH_DEBUG) console.warn(`[MarketDataService] Failed with ${baseUrl}, trying next...`);
        }
    }

    console.warn(`[MarketDataService] All Binance endpoints failed for ${apiPath}${lastStatus ? ` (last status ${lastStatus})` : ''}`);
    if (lastStatus) {
        throw new Error(`Binance API error: ${lastStatus}`);
    }

    throw lastError || new Error('All Binance API endpoints failed');
};

/** Stops a runaway loop. One open chart makes about 65 requests a minute, so normal use never reaches it. */
const FUTURES_MAX_REQUESTS_PER_MINUTE = 120;
/** After this the request goes out anyway: a frozen price is worse, and Binance's own limit still holds. */
const FUTURES_SLOT_MAX_WAIT_MS = 1500;
const futuresRequestTimes: number[] = [];

// After a refusal (429) or a ban (418) every host is left alone for a while. Asking another host makes the ban longer,
// from 2 minutes up to 3 days.
let futuresCooldownUntilMs = 0;
let futuresCooldownReason = '';
const FUTURES_COOLDOWN_MAX_INLINE_WAIT_MS = 2500;
const FUTURES_429_DEFAULT_BACKOFF_MS = 2000;
const FUTURES_418_DEFAULT_BAN_MS = 120_000;
/** The longest ban Binance gives. */
const FUTURES_COOLDOWN_MAX_MS = 3 * 24 * 60 * 60 * 1000;

// Binance counts a cost per request, 2,400 a minute, and reports what is used. We stop at 90%. The count starts again
// with every minute of the clock, so an older report says nothing.
const FUTURES_WEIGHT_CEILING = 2400;
export const FUTURES_WEIGHT_THROTTLE_THRESHOLD = Math.floor(FUTURES_WEIGHT_CEILING * 0.9);
const FUTURES_WEIGHT_MAX_WAIT_MS = 5000;
let futuresUsedWeight1m = 0;
let futuresWeightMinute = -1;

/** Each host's last answer, for the line logged when all of them fail. */
const futuresHostLastStatus = new Map<string, { status: number; at: number }>();

/** Logs every attempt. Off unless someone is looking for a fault. */
const FUTURES_FETCH_DEBUG: boolean = (() => {
    try {
        if (typeof process !== 'undefined' && typeof process.env !== 'undefined' && process.env.AUGUST_FETCH_DEBUG === '1') return true;
    } catch { /* non-node runtime */ }
    try {
        if (typeof localStorage !== 'undefined' && localStorage.getItem('august_fetch_debug') === '1') return true;
    } catch { /* private mode */ }
    return false;
})();

/** The `Retry-After` header holds seconds or a date. */
const parseRetryAfterMs = (header: string | null): number | null => {
    if (!header) return null;
    const trimmed = header.trim();
    if (!trimmed) return null;
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, FUTURES_COOLDOWN_MAX_MS);
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs)) return Math.min(Math.max(0, dateMs - Date.now()), FUTURES_COOLDOWN_MAX_MS);
    return null;
};

/** Remembers the used cost that Binance reports, also on refusals. */
const noteFuturesResponse = (response: Response): void => {
    try {
        const weight = Number(response.headers?.get?.('x-mbx-used-weight-1m'));
        if (Number.isFinite(weight) && weight >= 0) {
            futuresUsedWeight1m = weight;
            futuresWeightMinute = Math.floor(nowImpl() / 60_000);
        }
    } catch { /* header access is best-effort */ }
};

/** Binance refused this computer, so no other host is worth trying. */
class FuturesRateLimitedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'FuturesRateLimitedError';
    }
}

const acquireFuturesSlot = async (): Promise<void> => {
    const deadline = nowImpl() + FUTURES_SLOT_MAX_WAIT_MS;
    for (;;) {
        const now = nowImpl();
        while (futuresRequestTimes.length > 0 && futuresRequestTimes[0] < now - 60_000) futuresRequestTimes.shift();
        const minute = Math.floor(now / 60_000);
        const weightHot = futuresWeightMinute === minute && futuresUsedWeight1m >= FUTURES_WEIGHT_THROTTLE_THRESHOLD;
        const countHot = futuresRequestTimes.length >= FUTURES_MAX_REQUESTS_PER_MINUTE;
        if (!weightHot && !countHot) {
            futuresRequestTimes.push(now);
            return;
        }
        const msLeftInMinute = 60_000 - (now % 60_000);
        // Close to the limit with much of the minute left: fail now. Waiting and asking anyway would end in a ban.
        if (weightHot && msLeftInMinute > FUTURES_WEIGHT_MAX_WAIT_MS) {
            throw new FuturesRateLimitedError(`Binance Futures weight gauge ${futuresUsedWeight1m}/${FUTURES_WEIGHT_CEILING} with ${(msLeftInMinute / 1000).toFixed(1)}s left in the minute — failing fast instead of slamming the ceiling`);
        }
        // Only the request count may be overrun. Near the cost limit, wait for the new minute.
        if (!weightHot && now >= deadline) {
            futuresRequestTimes.push(now);
            return;
        }
        await delayImpl(Math.min(100, Math.max(1, msLeftInMinute)));
    }
};

/**
 * A scan of the whole market stops at half the limit and waits for the next minute, so live prices keep the other half.
 * All scans share this one count. In the app the browser hides the cost Binance reports, so that can't be the only brake.
 */
export const FUTURES_BULK_WEIGHT_LIMIT = FUTURES_WEIGHT_CEILING / 2;
/** A short scan the AI asked for may go further, because its tool call has 20 seconds. */
export const FUTURES_DESK_SCAN_WEIGHT_LIMIT = FUTURES_BULK_WEIGHT_LIMIT + 300;
/** What one candle read of 100 to 499 bars costs. */
const BULK_READ_WEIGHT = 2;
let bulkMinute = -1;
let bulkWeight = 0;
const acquireBulkSlot = async (limit: number): Promise<void> => {
    for (;;) {
        const now = nowImpl();
        const minute = Math.floor(now / 60_000);
        if (minute !== bulkMinute) { bulkMinute = minute; bulkWeight = 0; }
        if (Math.max(bulkWeight, futuresWeightMinute === minute ? futuresUsedWeight1m : 0) < limit) {
            bulkWeight += BULK_READ_WEIGHT;
            return;
        }
        await delayImpl(60_000 - (now % 60_000) + 250);
    }
};

/** Tests swap these three. Changing the global `fetch` instead would reach every test file that runs beside them. */
const globalFetch: typeof fetch = typeof fetch === 'function'
    ? fetch.bind(globalThis)
    : (() => { throw new Error('fetch is unavailable in this runtime'); })();
let fetchImpl: typeof fetch = globalFetch;

const realDelay = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));
let delayImpl: (ms: number) => Promise<void> = realDelay;

const realClockNow = (): number => Date.now();
let nowImpl: () => number = realClockNow;

/**
 * Futures data. Tries each host in turn and throws when all fail. When Binance says to slow down, a short wait is sat
 * out once and a long one fails at once. `bulkLimit` marks a market-wide scan.
 */
export const robustFuturesFetch = async (apiPath: string, timeoutMs: number = 15000, allowCooldownRetry: boolean = true, bulkLimit: number = 0): Promise<Response> => {
    const cooldownRemaining = futuresCooldownUntilMs - nowImpl();
    if (cooldownRemaining > 0) {
        if (allowCooldownRetry && cooldownRemaining <= FUTURES_COOLDOWN_MAX_INLINE_WAIT_MS) {
            await delayImpl(cooldownRemaining);
            return robustFuturesFetch(apiPath, timeoutMs, false, bulkLimit);
        }
        throw new FuturesRateLimitedError(`Binance Futures unavailable: IP-level cooldown active${futuresCooldownReason ? ` (${futuresCooldownReason})` : ''} for another ${Math.ceil(cooldownRemaining / 1000)}s — failing fast instead of hammering the rate limiter`);
    }
    await (bulkLimit > 0 ? acquireBulkSlot(bulkLimit) : acquireFuturesSlot());
    let lastError: Error | null = null;
    let lastStatus: number | null = null;

    for (const baseUrl of BINANCE_FUTURES_ENDPOINTS) {
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
            const fullUrl = `${baseUrl}${apiPath}`;

            if (FUTURES_FETCH_DEBUG) devLog(`[MarketDataService] Trying Futures endpoint: ${fullUrl}`);

            const response = await fetchImpl(fullUrl, {
                method: 'GET',
                signal: controller.signal,
                headers: {
                    'Accept': 'application/json'
                }
            });

            const answered = await hasAnswer(response);
            clearTimeout(timeoutId);
            noteFuturesResponse(response);
            futuresHostLastStatus.set(baseUrl, { status: response.status, at: nowImpl() });

            if (answered) {
                if (FUTURES_FETCH_DEBUG) devLog(`[MarketDataService] Success with ${baseUrl}`);
                return response;
            }
            lastStatus = response.status;
            if (response.status === 429 || response.status === 418) {
                const isBan = response.status === 418;
                const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null);
                const backoffMs = retryAfterMs ?? (isBan ? FUTURES_418_DEFAULT_BAN_MS : FUTURES_429_DEFAULT_BACKOFF_MS);
                futuresCooldownUntilMs = Math.max(futuresCooldownUntilMs, nowImpl() + backoffMs);
                futuresCooldownReason = isBan ? '418 IP auto-ban' : '429 rate limit';
                const remainingMs = futuresCooldownUntilMs - nowImpl();
                if (allowCooldownRetry && remainingMs <= FUTURES_COOLDOWN_MAX_INLINE_WAIT_MS) {
                    await delayImpl(remainingMs);
                    return robustFuturesFetch(apiPath, timeoutMs, false, bulkLimit);
                }
                throw new FuturesRateLimitedError(`Binance Futures ${response.status} (${futuresCooldownReason}): IP cooldown latched for ${Math.ceil(remainingMs / 1000)}s — failing fast without trying the remaining hosts`);
            }
            if (FUTURES_FETCH_DEBUG) console.warn(`[MarketDataService] ${baseUrl} returned ${response.status}, trying next...`);
        } catch (error) {
            if (error instanceof FuturesRateLimitedError) throw error;
            lastError = error as Error;
            if (FUTURES_FETCH_DEBUG) console.warn(`[MarketDataService] Futures API failed with ${baseUrl}:`, (error as Error).message);
        }
    }

    const hostLines = BINANCE_FUTURES_ENDPOINTS
        .map(h => { const s = futuresHostLastStatus.get(h); return `${h}→${s ? s.status : 'no answer'}`; })
        .join(', ');
    console.warn(`[MarketDataService] All Futures endpoints failed for ${apiPath} [${hostLines}]`);
    if (lastStatus) {
        throw new Error(`All Binance Futures endpoints failed with status: ${lastStatus}`);
    }

    throw lastError || new Error('All Binance Futures endpoints failed');
};

export const __futuresRateLimitTestHooks = {
    fetch: robustFuturesFetch,
    setFetchImpl: (fn: (url: string) => Promise<Response>): void => {
        fetchImpl = fn as unknown as typeof fetch;
    },
    setDelayImpl: (fn: (ms: number) => Promise<void>): void => {
        delayImpl = fn;
    },
    setNowImpl: (fn: () => number): void => {
        nowImpl = fn;
    },
    reset: (): void => {
        fetchImpl = globalFetch;
        delayImpl = realDelay;
        nowImpl = realClockNow;
        futuresCooldownUntilMs = 0;
        futuresCooldownReason = '';
        futuresUsedWeight1m = 0;
        futuresWeightMinute = -1;
        bulkMinute = -1;
        futuresRequestTimes.length = 0;
        futuresHostLastStatus.clear();
        clearMarketDataCache();
    },
    seedWeight: (weight: number, minutesAgo: number = 0): void => {
        futuresUsedWeight1m = weight;
        futuresWeightMinute = Math.floor(Date.now() / 60_000) - minutesAgo;
    },
    state: (): { cooldownUntil: number; cooldownReason: string; usedWeight: number; weightMinute: number; currentMinute: number } => ({
        cooldownUntil: futuresCooldownUntilMs,
        cooldownReason: futuresCooldownReason,
        usedWeight: futuresUsedWeight1m,
        weightMinute: futuresWeightMinute,
        currentMinute: Math.floor(Date.now() / 60_000),
    }),
};

/** Options data. Deribit needs no key. */
export const deribitFetch = async (url: string, timeoutMs = 3500): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetchImpl(url, { method: 'GET', signal: controller.signal, headers: { Accept: 'application/json' } });
    } finally {
        clearTimeout(timer);
    }
};
