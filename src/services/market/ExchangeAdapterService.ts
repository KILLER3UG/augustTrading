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
import {
    MARKET_VENUE_OPTIONS,
    getSelectedMarketVenue,
    isMarketVenue,
    setSelectedMarketVenue,
} from '../../utils/marketVenue';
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
// Same preference, same single home; re-exported so callers that already
// import the adapter keep one path.
export { MARKET_VENUE_OPTIONS, getSelectedMarketVenue, setSelectedMarketVenue, isMarketVenue };

const VENUE_TIMEOUT_MS = 8_000;
const MAX_KLINE_LIMIT = 500;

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
            // The index ticker is keyed by the SPOT instrument (`BTC-USDT`), not
            // the swap; the base coin comes from the same translator, so the two
            // ids can never disagree about which coin this is.
            const indexId = encodeURIComponent(`${toVenueSymbol(symbol, 'hyperliquid')}-USDT`);
            const [funding, oi, mark, index] = await Promise.all([
                getJson(`${OKX_API_BASE}/api/v5/public/funding-rate?instId=${instId}`).catch(() => null),
                getJson(`${OKX_API_BASE}/api/v5/public/open-interest?instType=SWAP&instId=${instId}`).catch(() => null),
                // `/market/ticker` has no markPx/idxPx at all; the dedicated
                // per-instrument endpoints are the only honest source.
                getJson(`${OKX_API_BASE}/api/v5/public/mark-price?instType=SWAP&instId=${instId}`).catch(() => null),
                getJson(`${OKX_API_BASE}/api/v5/market/index-tickers?instId=${indexId}`).catch(() => null),
            ]);
            const normalized = normalizeOkxFundingAndOi(funding, oi);
            const firstRow = (payload: unknown): Record<string, unknown> | null => {
                const row = (payload as { data?: Array<Record<string, unknown>> } | null)?.data?.[0];
                return row && typeof row === 'object' ? row : null;
            };
            const num = (v: unknown): number | null => {
                if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return null;
                const n = Number(v);
                return Number.isFinite(n) && n > 0 ? n : null;
            };
            const markRow = firstRow(mark);
            const indexRow = firstRow(index);
            const markPrice = markRow ? num(markRow.markPx) : null;
            const indexPrice = indexRow ? num(indexRow.idxPx) : null;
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
