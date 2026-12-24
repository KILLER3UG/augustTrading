/**
 * The exchange transport for MarketDataService: the failover fetch helpers,
 * the IP-level futures rate limiter, Deribit's public read and the injectable
 * transport the tests drive. The log prefix stays "[MarketDataService]" so
 * operator-facing output is unchanged.
 */

import {
    BINANCE_FUTURES_REST_BASES,
    BINANCE_SPOT_REST_BASES,
} from '../../config/exchangeEndpoints';
import { clearMarketDataCache } from './marketDataCache';
import { devLog } from '../../utils/devLog';

const BINANCE_ENDPOINTS = BINANCE_SPOT_REST_BASES;

/** Per-attempt give-up budget for the point-in-time reads a SURFACE polls: the
 *  order-book ladder, mark/index, 24 h ticker. robustFuturesFetch walks the
 *  three mirror hosts SEQUENTIALLY, so this multiplies by three in the worst
 *  case -- and on the generic 15 s default a hung primary host put 15-45 s
 *  inside a single fetch, which chained ahead of the caller's own 5 s wait. The
 *  order book therefore refreshed every 20 s or worse while its badge said
 *  "REST poll every 5s". A healthy round trip is under a second, so 4 s absorbs
 *  a slow network without lying about cadence. Kline series, screeners and
 *  history keep the 15 s default, where the payload really can be slow. */
export const POINT_IN_TIME_FETCH_MS = 4000;

// List of available Binance Futures API endpoints to try.
// NO testnet here: testnet.binancefuture.com used to sit at the end of this
// chain as a "last resort", but on a geo-block (451 on the prod hosts) the
// testnet happily answers 200 with SYNTHETIC prices — which were then cached
// 30s and served to the model and the desk as "live" mark/funding/OI. A wrong
// price labeled live is worse than a failed fetch, so the prod path must only
// ever talk to the real futures hosts.
const BINANCE_FUTURES_ENDPOINTS = BINANCE_FUTURES_REST_BASES;

/** A usable answer: a success that carries data. A host behind a bot check can
 *  reply `ok` with an empty body, which holds no candles; that host has not
 *  answered, so the next one is tried. Only the first chunk of a copy is read. */
const hasAnswer = async (response: Response): Promise<boolean> => {
    if (!response.ok) return false;
    if (typeof response.clone !== 'function') return true;
    const reader = response.clone().body?.getReader();
    if (!reader) return false;
    const first = await reader.read();
    void reader.cancel().catch(() => undefined);
    return !first.done && first.value.length > 0;
};

/**
 * Robust fetch helper that tries multiple Binance endpoints
 * Handles SSL certificate errors by falling back to working endpoints
 */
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
            // Continue to next endpoint
        }
    }

    console.warn(`[MarketDataService] All Binance endpoints failed for ${apiPath}${lastStatus ? ` (last status ${lastStatus})` : ''}`);
    if (lastStatus) {
        throw new Error(`Binance API error: ${lastStatus}`);
    }

    throw lastError || new Error('All Binance API endpoints failed');
};

/**
 * Sliding-window budget for Binance Futures calls, so a runaway loop can't
 * trip 429s. Binance's real limit is request WEIGHT (2400/min per IP) and these
 * endpoints cost 1-10 each, so a cap counted in requests only has to catch a
 * stuck loop -- it must not throttle ordinary traffic.
 *
 * Measured in the running app, steady state with one chart open and no
 * analysis running: ~65 futures calls/min (mark + ticker on the feed cadence,
 * klines, and the derivatives/ratios block). The old cap of 40 therefore sat
 * permanently saturated during any burst, and because the wait below booked a
 * slot after a fixed 5 s whether or not one had freed, every price read --
 * mark, ticker, depth -- paid 5 s of latency it never needed, while the heavy
 * kline calls fell through to the CORS-blocked mirror hosts. 120 leaves ~2x
 * headroom over normal traffic: still low enough to bound request WEIGHT (the
 * kline calls cost 10 each, so 120/min stays inside Binance's 2400) while no
 * longer throttling the surface that is just trying to show a price.
 */
const FUTURES_MAX_REQUESTS_PER_MINUTE = 120;
/** Ceiling on waiting for a slot. Past it the request goes anyway: starving
 *  the live price strip is the worse failure, and Binance's weight limit is the
 *  actual authority. */
const FUTURES_SLOT_MAX_WAIT_MS = 1500;
const futuresRequestTimes: number[] = [];

// ── IP-level rate-limit state ────────────────────────────────────────────────
// Binance USD-M Futures 429/418 limits are IP-level, NOT per-host: cycling to
// fapi1/fapi2 after a 429 hammers the same gate and escalates into a 418
// auto-ban (2 minutes to 3 days). One latch governs every host.
let futuresCooldownUntilMs = 0;
let futuresCooldownReason = '';
const FUTURES_COOLDOWN_MAX_INLINE_WAIT_MS = 2500;
const FUTURES_429_DEFAULT_BACKOFF_MS = 2000;
const FUTURES_418_DEFAULT_BAN_MS = 120_000;
/** Never latch a cooldown beyond Binance's own maximum ban window. */
const FUTURES_COOLDOWN_MAX_MS = 3 * 24 * 60 * 60 * 1000;

// The authoritative weight gauge (x-mbx-used-weight-1m) — self-throttle at 90%
// of the 2,400/min ceiling instead of trusting the local request count. The
// gauge is only valid within the UTC MINUTE it was reported in: when
// Math.floor(Date.now() / 60000) rolls over, Binance's window resets and
// stale weight must never throttle the next minute.
const FUTURES_WEIGHT_CEILING = 2400;
export const FUTURES_WEIGHT_THROTTLE_THRESHOLD = Math.floor(FUTURES_WEIGHT_CEILING * 0.9);
const FUTURES_WEIGHT_MAX_WAIT_MS = 5000;
let futuresUsedWeight1m = 0;
let futuresWeightMinute = -1;

/** Per-host last-seen status, for the one concise all-hosts-failed line. */
const futuresHostLastStatus = new Map<string, { status: number; at: number }>();

/** Verbose per-attempt logging is a debug instrument, not default noise. */
const FUTURES_FETCH_DEBUG: boolean = (() => {
    try {
        if (typeof process !== 'undefined' && typeof process.env !== 'undefined' && process.env.AUGUST_FETCH_DEBUG === '1') return true;
    } catch { /* non-node runtime */ }
    try {
        if (typeof localStorage !== 'undefined' && localStorage.getItem('august_fetch_debug') === '1') return true;
    } catch { /* private mode */ }
    return false;
})();

/** Retry-After: delay-seconds or HTTP-date, bounded to a sane ceiling. */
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

/** Record the authoritative weight gauge from any response (ok or not). */
const noteFuturesResponse = (response: Response): void => {
    try {
        const weight = Number(response.headers?.get?.('x-mbx-used-weight-1m'));
        if (Number.isFinite(weight) && weight >= 0) {
            futuresUsedWeight1m = weight;
            futuresWeightMinute = Math.floor(nowImpl() / 60_000);
        }
    } catch { /* header access is best-effort */ }
};

/** A 429/418 refusal is a FINAL IP-level verdict — never a host-failover cue. */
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
        // The gauge is only valid within the UTC minute it was reported in:
        // when Math.floor(Date.now() / 60000) rolls over, Binance's window
        // resets and stale weight never throttles the next minute.
        const minute = Math.floor(now / 60_000);
        const weightHot = futuresWeightMinute === minute && futuresUsedWeight1m >= FUTURES_WEIGHT_THROTTLE_THRESHOLD;
        const countHot = futuresRequestTimes.length >= FUTURES_MAX_REQUESTS_PER_MINUTE;
        if (!weightHot && !countHot) {
            futuresRequestTimes.push(now);
            return;
        }
        const msLeftInMinute = 60_000 - (now % 60_000);
        // Hot gauge with more than the short wait budget left in the minute:
        // FAIL FAST — sleeping 5 s and firing anyway would slam straight into
        // the 2,400 ceiling and a 429/418.
        if (weightHot && msLeftInMinute > FUTURES_WEIGHT_MAX_WAIT_MS) {
            throw new FuturesRateLimitedError(`Binance Futures weight gauge ${futuresUsedWeight1m}/${FUTURES_WEIGHT_CEILING} with ${(msLeftInMinute / 1000).toFixed(1)}s left in the minute — failing fast instead of slamming the ceiling`);
        }
        // The count gate keeps its bounded escape (the live price strip must
        // not starve); a hot gauge waits out the last ≤5 s of the minute.
        if (!weightHot && now >= deadline) {
            futuresRequestTimes.push(now);
            return;
        }
        // Re-check until a slot genuinely frees, instead of sleeping a fixed
        // 5 s and booking regardless -- which grew the window without bound
        // while making every caller pay the stall.
        await delayImpl(Math.min(100, Math.max(1, msLeftInMinute)));
    }
};

/** A market-wide scan stops at half the weight ceiling and waits for the next
 *  minute, so the live prices always have the other half. It books no slot in
 *  the request window above: 500 candle reads there would stall every price.
 *
 *  All scans share one count kept HERE. Binance sends its used-weight header
 *  without exposing it to cross-origin script, so in the app the gauge reads 0
 *  and cannot be the only brake. */
export const FUTURES_BULK_WEIGHT_LIMIT = FUTURES_WEIGHT_CEILING / 2;
/** A short desk scan may go past a market-wide one: its tool call has a 20s deadline. */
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

/**
 * Injectable transport: tests swap `fetchImpl` through the test hooks below
 * instead of mutating `globalThis.fetch` (which races every concurrent test
 * file). Production always uses the real global fetch.
 */
const globalFetch: typeof fetch = typeof fetch === 'function'
    ? fetch.bind(globalThis)
    : (() => { throw new Error('fetch is unavailable in this runtime'); })();
let fetchImpl: typeof fetch = globalFetch;

/** The production backoff wait: a real clock sleep. Tests swap this through
 *  `__futuresRateLimitTestHooks.setDelayImpl` so the 1–2 s inline 429 backoffs
 *  resolve instantly while still exercising the identical retry decisions and
 *  cooldown math. Production defaults are unchanged. */
const realDelay = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));
let delayImpl: (ms: number) => Promise<void> = realDelay;

/** The production clock for the rate-limit math. Tests swap it through
 *  `__futuresRateLimitTestHooks.setNowImpl` (paired with a delay that advances
 *  the same clock) so a latched cooldown expires without waiting out real
 *  seconds — the retry decisions still run the production path verbatim. */
const realClockNow = (): number => Date.now();
let nowImpl: () => number = realClockNow;

/**
 * Robust fetch helper for Binance Futures API.
 * Tries the prod-only futures hosts to handle CORS/SSL issues, with two
 * IP-level protections:
 *  - a 429/418 latches a shared cooldown (from Retry-After, bounded) and stops
 *    host cycling immediately — short waits retry once inline, long waits fail
 *    fast so adapters emit an honest DATA_UNAVAILABLE envelope;
 *  - the x-mbx-used-weight-1m gauge self-throttles issuance at 90% of the
 *    2,400/min ceiling (see acquireFuturesSlot; reads with a `bulkLimit`: acquireBulkSlot).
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
                // Short wait: one clean inline retry. Long wait: fail fast —
                // NEVER cycle hosts against an IP-level gate.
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
            // Continue to next endpoint
        }
    }

    // ONE concise line when every host failed — the per-attempt detail is a
    // debug instrument (AUGUST_FETCH_DEBUG=1 / august_fetch_debug=1).
    const hostLines = BINANCE_FUTURES_ENDPOINTS
        .map(h => { const s = futuresHostLastStatus.get(h); return `${h}→${s ? s.status : 'no answer'}`; })
        .join(', ');
    console.warn(`[MarketDataService] All Futures endpoints failed for ${apiPath} [${hostLines}]`);
    // If we got a specific HTTP error, throw more info
    if (lastStatus) {
        throw new Error(`All Binance Futures endpoints failed with status: ${lastStatus}`);
    }

    // FIX: Always throw if we reach here (all endpoints failed without HTTP status)
    throw lastError || new Error('All Binance Futures endpoints failed');
};

/** Test hooks: the rate-limit state is module-private; the deterministic
 *  tests reset it, seed the weight gauge, and drive robustFuturesFetch
 *  against a mocked global fetch. */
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

/** Deribit public REST read: zero-key, short timeout. The URL is the caller's. */
export const deribitFetch = async (url: string, timeoutMs = 3500): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetchImpl(url, { method: 'GET', signal: controller.signal, headers: { Accept: 'application/json' } });
    } finally {
        clearTimeout(timer);
    }
};
