/**
 * exchangeAdapterCore — pure venue symbol/interval translation and payload
 * normalizers for the public market feeds.
 *
 * No network, DOM or storage. A missing field becomes `null`; an unreadable
 * payload is `available: false`. The adapter never substitutes a last price
 * for a mark, a 0 for an unknown OI, or a neutral 50 for a missing ratio.
 */

import type { Kline } from '../../types/message';
// The venue vocabulary lives in `utils/marketVenue` so the fetch choke points
// (MarketDataService, KlineService) can read the preference without importing
// this adapter — the adapter already calls them for Binance.
import type { MarketVenue } from '../../utils/marketVenue';

export type { MarketVenue } from '../../utils/marketVenue';

export type VenueInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';

export interface VenueSnapshot {
    venue: MarketVenue;
    markPrice: number | null;
    indexPrice: number | null;
    fundingRate: number | null;
    openInterestValue: number | null;
    available: boolean;
}

const blank = (value: unknown): boolean =>
    value === null || value === undefined || (typeof value === 'string' && value.trim() === '');

const positive = (value: unknown): number | null => {
    if (blank(value)) return null;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
};

const finite = (value: unknown): number | null => {
    if (blank(value)) return null;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : null;
};

export const baseCoin = (symbol: string): string => {
    const upper = String(symbol || '').trim().toUpperCase().replace(/[/_]/g, '-');
    return upper.replace(/-?(PERP|SWAP)$/g, '').replace(/-?(USDT|USDC|USD)$/g, '').replace(/-/g, '') || 'BTC';
};

export const toVenueSymbol = (symbol: string, venue: MarketVenue): string => {
    const base = baseCoin(symbol);
    if (venue === 'okx') return `${base}-USDT-SWAP`;
    if (venue === 'hyperliquid') return base;
    return `${base}USDT`;
};

export const toVenueInterval = (interval: string, venue: MarketVenue): string => {
    const key = String(interval || '15m').trim();
    const maps: Record<MarketVenue, Record<string, string>> = {
        binance: { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h', '1d': '1d' },
        okx: { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4H', '1d': '1D' },
        bybit: { '1m': '1', '5m': '5', '15m': '15', '1h': '60', '4h': '240', '1d': 'D' },
        hyperliquid: { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h', '1d': '1d' },
    };
    return maps[venue][key] ?? key;
};

const rowKline = (time: unknown, open: unknown, high: unknown, low: unknown, close: unknown, volume: unknown): Kline | null => {
    const t = finite(time);
    const o = positive(open);
    const h = positive(high);
    const l = positive(low);
    const c = positive(close);
    const v = finite(volume);
    if (t === null || o === null || h === null || l === null || c === null) return null;
    // A row without a readable volume is incomplete, not a zero-volume bar —
    // dropping it keeps "no fabricated fallback" true for the candle too.
    if (v === null || v < 0) return null;
    return { time: t, open: o, high: h, low: l, close: c, volume: v };
};

const byTime = (a: Kline, b: Kline): number => a.time - b.time;

/** Bybit v5 `/v5/market/kline` → canonical closed candles, oldest first. */
export const normalizeBybitKlines = (payload: unknown): Kline[] => {
    const list = (payload as { result?: { list?: unknown } } | null)?.result?.list;
    if (!Array.isArray(list)) return [];
    return list
        .map(row => Array.isArray(row) ? rowKline(row[0], row[1], row[2], row[3], row[4], row[5]) : null)
        .filter((row): row is Kline => row !== null)
        .sort(byTime);
};

/** Bybit v5 `/v5/market/tickers` → one snapshot; absent fields stay null. */
export const normalizeBybitTicker = (payload: unknown): VenueSnapshot => {
    const list = (payload as { result?: { list?: unknown } } | null)?.result?.list;
    const row = Array.isArray(list) && list[0] && typeof list[0] === 'object'
        ? list[0] as Record<string, unknown>
        : null;
    const markPrice = row ? positive(row.markPrice) : null;
    const indexPrice = row ? positive(row.indexPrice) : null;
    const fundingRate = row ? finite(row.fundingRate) : null;
    const openInterestValue = row ? positive(row.openInterestValue) : null;
    return {
        venue: 'bybit', markPrice, indexPrice, fundingRate, openInterestValue,
        available: markPrice !== null || indexPrice !== null || fundingRate !== null || openInterestValue !== null,
    };
};

/** Hyperliquid `candleSnapshot` → canonical closed candles, oldest first. */
export const normalizeHyperliquidCandles = (payload: unknown): Kline[] => {
    const rows = Array.isArray(payload)
        ? payload
        : (payload as { data?: unknown } | null)?.data;
    if (!Array.isArray(rows)) return [];
    return rows
        .map(row => {
            const r = row && typeof row === 'object' ? row as Record<string, unknown> : null;
            return r ? rowKline(r.t, r.o, r.h, r.l, r.c, r.v) : null;
        })
        .filter((row): row is Kline => row !== null)
        .sort(byTime);
};

/** Hyperliquid `metaAndAssetCtxs` → one snapshot. `openInterest` is base units,
 *  so it is NOT relabelled as a USD value. */
export const normalizeHyperliquidMetaCtx = (payload: unknown, coin?: string): VenueSnapshot => {
    const tuple = Array.isArray(payload) ? payload : null;
    const meta = tuple?.[0] as { universe?: Array<{ name?: string }> } | undefined;
    const ctxs = tuple?.[1] as Array<Record<string, unknown>> | undefined;
    const wanted = coin ? baseCoin(coin) : null;
    const names = Array.isArray(meta?.universe) ? meta!.universe! : [];
    const index = wanted
        ? names.findIndex(entry => String(entry?.name ?? '').toUpperCase() === wanted)
        : 0;
    const row = index >= 0 && Array.isArray(ctxs) ? ctxs[index] : undefined;
    const markPrice = row ? positive(row.markPx) : null;
    const indexPrice = row ? positive(row.oraclePx) : null;
    const fundingRate = row ? finite(row.funding) : null;
    const openInterestValue = row ? positive(row.openInterestValue) : null;
    return {
        venue: 'hyperliquid', markPrice, indexPrice, fundingRate, openInterestValue,
        available: markPrice !== null || indexPrice !== null || fundingRate !== null || openInterestValue !== null,
    };
};

/** OKX `/api/v5/market/candles` → canonical closed candles, oldest first. */
export const normalizeOkxKlines = (payload: unknown): Kline[] => {
    const data = (payload as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) return [];
    return data
        .map(row => Array.isArray(row) ? rowKline(row[0], row[1], row[2], row[3], row[4], row[5]) : null)
        .filter((row): row is Kline => row !== null)
        .sort(byTime);
};

export interface OkxFundingOi {
    venue: 'okx';
    fundingRate: number | null;
    openInterestValue: number | null;
    available: boolean;
}

/** OKX funding + open-interest payloads → explicit values or nulls. */
export const normalizeOkxFundingAndOi = (fundingPayload: unknown, oiPayload?: unknown): OkxFundingOi => {
    const funding = (fundingPayload as { data?: unknown } | null)?.data;
    const fundingRow = Array.isArray(funding) && funding[0] && typeof funding[0] === 'object'
        ? funding[0] as Record<string, unknown>
        : null;
    const oi = (oiPayload as { data?: unknown } | null)?.data;
    const oiRow = Array.isArray(oi) && oi[0] && typeof oi[0] === 'object'
        ? oi[0] as Record<string, unknown>
        : null;
    const fundingRate = fundingRow ? finite(fundingRow.fundingRate) : null;
    // `oiUsd` is a USD notional; `oiCcy` is base-coin contracts. Reading the
    // latter as USD would misprice open interest by the coin's price.
    const openInterestValue = oiRow ? positive(oiRow.oiUsd) : null;
    return {
        venue: 'okx',
        fundingRate,
        openInterestValue,
        available: fundingRate !== null || openInterestValue !== null,
    };
};
