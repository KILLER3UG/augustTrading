/**
 * ExchangeAdapterService — one public, unauthenticated feed surface for the
 * venues the desk can read.
 *
 * WHY THIS EXISTS. Binance USD-M is the only venue with the deep orderflow
 * metrics (taker-buy volume, L/S ratios, liquidations) the analysis tools are
 * built on, but a trader whose book lives elsewhere still deserves to see
 * their own tape. This adapter reads the SAME public endpoints a browser would
 * — no keys, no account, no order placement — and returns an explicit
 * unavailable envelope when a venue cannot answer. Binance stays the default,
 * so nothing changes for anyone who never picks a venue.
 *
 * The arithmetic lives in `exchangeAdapterCore.ts`; this file owns the HTTP
 * calls, the cache-free timeout, and the user-scoped venue preference.
 */

import type { Kline } from '../../types/message';
import {
    BYBIT_API_BASE,
    HYPERLIQUID_API_BASE,
    OKX_API_BASE,
} from '../../config/exchangeEndpoints';
import {
    fetchFuturesOHLCV,
    fetchMarkIndex,
    fetchOpenInterest,
} from '../analysis/MarketDataService';
import { getActiveUsername } from '../../utils/activeUser';
import {
    normalizeBybitKlines,
    normalizeBybitTicker,
    normalizeHyperliquidCandles,
    normalizeHyperliquidMetaCtx,
    normalizeOkxFundingAndOi,
    normalizeOkxKlines,
    toVenueInterval,
    toVenueSymbol,
    type MarketVenue,
    type VenueSnapshot,
} from './exchangeAdapterCore';

export type { MarketVenue, VenueSnapshot } from './exchangeAdapterCore';

const VENUE_TIMEOUT_MS = 8_000;
const MAX_KLINE_LIMIT = 500;

const venueKey = (username?: string): string => {
    const user = (username || getActiveUsername() || 'default').trim() || 'default';
    return `august_market_venue_v1_${user.toLowerCase()}`;
};

const isVenue = (value: unknown): value is MarketVenue =>
    value === 'binance' || value === 'okx' || value === 'bybit' || value === 'hyperliquid';

/** The trader's chosen public feed. Defaults to Binance — the venue every
 *  existing analysis path already reads. */
export const getSelectedMarketVenue = (username?: string): MarketVenue => {
    try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(venueKey(username)) : null;
        return isVenue(raw) ? raw : 'binance';
    } catch {
        return 'binance';
    }
};

export const setSelectedMarketVenue = (venue: MarketVenue, username?: string): void => {
    if (!isVenue(venue)) return;
    try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(venueKey(username), venue);
    } catch { /* quota / private mode — the caller keeps the in-memory choice */ }
};

export const MARKET_VENUE_OPTIONS: ReadonlyArray<{ value: MarketVenue; label: string }> = [
    { value: 'binance', label: 'Binance USD-M' },
    { value: 'okx', label: 'OKX Perps' },
    { value: 'bybit', label: 'Bybit Linear' },
    { value: 'hyperliquid', label: 'Hyperliquid' },
];

export type VenueKlinesResult =
    | { ok: true; venue: MarketVenue; klines: Kline[] }
    | { ok: false; venue: MarketVenue; klines: []; error: string };

export type VenueSnapshotResult =
    | ({ ok: true } & VenueSnapshot)
    | ({ ok: false } & VenueSnapshot & { error: string });

const unavailableSnapshot = (venue: MarketVenue, error: string): VenueSnapshotResult => ({
    ok: false,
    venue,
    markPrice: null,
    indexPrice: null,
    fundingRate: null,
    openInterestValue: null,
    available: false,
    error,
});

const signal = (): AbortSignal => AbortSignal.timeout(VENUE_TIMEOUT_MS);

const boundedLimit = (limit: number): number =>
    Math.min(MAX_KLINE_LIMIT, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 100)));

const getJson = async (url: string): Promise<unknown> => {
    const response = await fetch(url, { signal: signal() });
    if (!response.ok) throw new Error(`${new URL(url).hostname} answered ${response.status}`);
    return response.json();
};

const postJson = async (url: string, body: unknown): Promise<unknown> => {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal(),
    });
    if (!response.ok) throw new Error(`${new URL(url).hostname} answered ${response.status}`);
    return response.json();
};

const FETCH_FAILED = 'venue fetch failed';

/** Closed candles from the selected venue, oldest first. Throws inside each
 *  venue are an unavailable read, never an empty series pretending to be one. */
export const fetchVenueKlines = async (
    symbol: string,
    interval: string,
    limit: number,
    venue: MarketVenue = getSelectedMarketVenue(),
): Promise<VenueKlinesResult> => {
    const n = boundedLimit(limit);
    const bar = toVenueInterval(interval, venue);
    try {
        if (venue === 'binance') {
            const klines = await fetchFuturesOHLCV(toVenueSymbol(symbol, 'binance'), toVenueInterval(interval, 'binance'), n);
            if (klines.length === 0) return { ok: false, venue, klines: [], error: 'Binance returned no closed candles' };
            return { ok: true, venue, klines };
        }
        if (venue === 'okx') {
            const payload = await getJson(
                `${OKX_API_BASE}/api/v5/market/candles?instId=${encodeURIComponent(toVenueSymbol(symbol, 'okx'))}&bar=${encodeURIComponent(bar)}&limit=${n}`,
            );
            const klines = normalizeOkxKlines(payload);
            if (klines.length === 0) return { ok: false, venue, klines: [], error: 'OKX returned no closed candles' };
            return { ok: true, venue, klines };
        }
        if (venue === 'bybit') {
            const payload = await getJson(
                `${BYBIT_API_BASE}/v5/market/kline?category=linear&symbol=${encodeURIComponent(toVenueSymbol(symbol, 'bybit'))}&interval=${encodeURIComponent(bar)}&limit=${n}`,
            );
            const klines = normalizeBybitKlines(payload);
            if (klines.length === 0) return { ok: false, venue, klines: [], error: 'Bybit returned no closed candles' };
            return { ok: true, venue, klines };
        }
        const now = Date.now();
        const spanMs = intervalSpanMs(bar);
        const payload = await postJson(`${HYPERLIQUID_API_BASE}/info`, {
            type: 'candleSnapshot',
            req: {
                coin: toVenueSymbol(symbol, 'hyperliquid'),
                interval: bar,
                startTime: now - spanMs * n,
                endTime: now,
            },
        });
        const klines = normalizeHyperliquidCandles(payload);
        if (klines.length === 0) return { ok: false, venue, klines: [], error: 'Hyperliquid returned no closed candles' };
        return { ok: true, venue, klines };
    } catch (error) {
        return {
            ok: false,
            venue,
            klines: [],
            error: error instanceof Error ? error.message : FETCH_FAILED,
        };
    }
};

/** Millisecond span of a canonical interval, used to window Hyperliquid's
 *  candle request (its API takes a time range, not a limit). */
const intervalSpanMs = (interval: string): number => {
    const match = /^(\d+)([mhd])$/.exec(interval);
    if (!match) return 15 * 60_000;
    const n = Number(match[1]);
    const unit = match[2] === 'm' ? 60_000 : match[2] === 'h' ? 3_600_000 : 86_400_000;
    return n * unit;
};

/** Mark / index / funding / OI for one symbol on one venue. Every field is an
 *  explicit value or `null`: no last price standing in for a mark, no 0 OI, no
 *  invented funding rate. */
export const fetchVenueFuturesSnapshot = async (
    symbol: string,
    venue: MarketVenue = getSelectedMarketVenue(),
): Promise<VenueSnapshotResult> => {
    try {
        if (venue === 'binance') {
            const [mark, oi] = await Promise.all([
                fetchMarkIndex(toVenueSymbol(symbol, 'binance')).catch(() => null),
                fetchOpenInterest(toVenueSymbol(symbol, 'binance')).catch(() => null),
            ]);
            const markPrice = mark?.available && mark.markPrice > 0 ? mark.markPrice : null;
            const indexPrice = mark?.available && mark.indexPrice > 0 ? mark.indexPrice : null;
            const fundingRate = mark?.available && Number.isFinite(mark.lastFundingRate) ? mark.lastFundingRate : null;
            const openInterestValue = oi && Number.isFinite(oi.oiValue) && oi.oiValue > 0 ? oi.oiValue : null;
            return {
                ok: true,
                venue,
                markPrice,
                indexPrice,
                fundingRate,
                openInterestValue,
                available: markPrice !== null || indexPrice !== null || fundingRate !== null || openInterestValue !== null,
            };
        }
        if (venue === 'okx') {
            const instId = encodeURIComponent(toVenueSymbol(symbol, 'okx'));
            const [funding, oi] = await Promise.all([
                getJson(`${OKX_API_BASE}/api/v5/public/funding-rate?instId=${instId}`).catch(() => null),
                getJson(`${OKX_API_BASE}/api/v5/public/open-interest?instType=SWAP&instId=${instId}`).catch(() => null),
            ]);
            const normalized = normalizeOkxFundingAndOi(funding, oi);
            // OKX's public mark/index quote lives on the ticker endpoint; only
            // its `markPx`/`idxPx` fields are used, and a payload without them
            // leaves those slots null rather than borrowing `last`.
            const ticker = await getJson(`${OKX_API_BASE}/api/v5/market/ticker?instId=${instId}`).catch(() => null);
            const row = (ticker as { data?: Array<Record<string, unknown>> } | null)?.data?.[0];
            const num = (v: unknown): number | null => {
                const x = Number(v);
                return Number.isFinite(x) && x > 0 ? x : null;
            };
            const markPrice = row ? num(row.markPx) ?? num(row.markPrice) : null;
            const indexPrice = row ? num(row.idxPx) ?? num(row.indexPrice) : null;
            return {
                ok: true,
                venue,
                markPrice,
                indexPrice,
                fundingRate: normalized.fundingRate,
                openInterestValue: normalized.openInterestValue,
                available: normalized.available || markPrice !== null || indexPrice !== null,
            };
        }
        if (venue === 'bybit') {
            const payload = await getJson(
                `${BYBIT_API_BASE}/v5/market/tickers?category=linear&symbol=${encodeURIComponent(toVenueSymbol(symbol, 'bybit'))}`,
            );
            const snapshot = normalizeBybitTicker(payload);
            return { ok: true, ...snapshot };
        }
        const payload = await postJson(`${HYPERLIQUID_API_BASE}/info`, { type: 'metaAndAssetCtxs' });
        const snapshot = normalizeHyperliquidMetaCtx(payload, toVenueSymbol(symbol, 'hyperliquid'));
        return { ok: true, ...snapshot };
    } catch (error) {
        return unavailableSnapshot(venue, error instanceof Error ? error.message : FETCH_FAILED);
    }
};
