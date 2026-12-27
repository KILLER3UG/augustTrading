/**
 * crossExchangeDerivatives — compares live perpetual funding rate, mark price,
 * and basis across Binance, OKX, Bybit, and Bitget so the trader can spot
 * single-venue crowding or price dispersion before entering.
 *
 * Reuses `fetchVenueFuturesSnapshot` from `ExchangeAdapterService` for Binance,
 * OKX, and Bybit, and reads Bitget's public USDT-M ticker endpoint with no keys.
 * Every missing or failed venue is named explicitly in `unavailableVenues`.
 */

import { fetchVenueFuturesSnapshot } from './ExchangeAdapterService';
import { toVenueSymbol } from './exchangeAdapterCore';
import { BITGET_API_BASE } from '../../config/exchangeEndpoints';

export type CrossVenueId = 'binance' | 'okx' | 'bybit' | 'bitget';

export interface CrossVenueQuote {
    venue: CrossVenueId;
    markPrice: number | null;
    indexPrice: number | null;
    fundingRate: number | null;
    basisBps: number | null;
    available: boolean;
    error?: string;
}

export interface CrossExchangeSpreadReport {
    symbol: string;
    venues: CrossVenueQuote[];
    availableVenues: CrossVenueId[];
    unavailableVenues: CrossVenueId[];
    /** Max funding minus min funding across venues, in basis points (e.g. 4.5 bps). */
    fundingSpreadBps: number | null;
    highestFundingVenue: { venue: CrossVenueId; rate: number } | null;
    lowestFundingVenue: { venue: CrossVenueId; rate: number } | null;
    /** Max mark price minus min mark price divided by mid, in basis points. */
    markDispersionBps: number | null;
    summary: string;
}

const BITGET_TIMEOUT_MS = 6_000;

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const finitePos = (n: unknown): n is number => finite(n) && n > 0;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;

export const computeBasisBps = (markPrice: number | null, indexPrice: number | null): number | null => {
    if (!finitePos(markPrice) || !finitePos(indexPrice)) return null;
    return round2(((markPrice - indexPrice) / indexPrice) * 10_000);
};

/** Pure cross-exchange spread analyzer (deterministic, zero network). */
export const analyzeCrossExchangeSpread = (
    symbol: string,
    venues: readonly CrossVenueQuote[],
): CrossExchangeSpreadReport => {
    const clean = symbol.trim().toUpperCase();
    const availableVenues = venues.filter(v => v.available).map(v => v.venue);
    const unavailableVenues = venues.filter(v => !v.available).map(v => v.venue);

    const withFunding = venues
        .filter(v => v.available && finite(v.fundingRate))
        .map(v => ({ venue: v.venue, rate: v.fundingRate as number }))
        .sort((a, b) => b.rate - a.rate);

    const highestFundingVenue = withFunding[0] ?? null;
    const lowestFundingVenue = withFunding.length >= 2 ? withFunding[withFunding.length - 1] : null;
    const fundingSpreadBps = highestFundingVenue && lowestFundingVenue
        ? round2((highestFundingVenue.rate - lowestFundingVenue.rate) * 10_000)
        : null;

    const marks = venues
        .filter(v => v.available && finitePos(v.markPrice))
        .map(v => v.markPrice as number);
    let markDispersionBps: number | null = null;
    if (marks.length >= 2) {
        const hi = Math.max(...marks);
        const lo = Math.min(...marks);
        const mid = (hi + lo) / 2;
        if (mid > 0) markDispersionBps = round2(((hi - lo) / mid) * 10_000);
    }

    const parts: string[] = [];
    if (availableVenues.length < 2) {
        parts.push(`Only ${availableVenues.length} venue(s) answered (${availableVenues.join(', ') || 'none'}) — cross-exchange spread unavailable.`);
    } else {
        if (fundingSpreadBps !== null && highestFundingVenue && lowestFundingVenue) {
            parts.push(
                `Funding spread ${fundingSpreadBps.toFixed(2)} bps (${highestFundingVenue.venue} ${(highestFundingVenue.rate * 100).toFixed(4)}% vs ${lowestFundingVenue.venue} ${(lowestFundingVenue.rate * 100).toFixed(4)}%).`,
            );
        }
        if (markDispersionBps !== null) {
            parts.push(`Mark dispersion ${markDispersionBps.toFixed(2)} bps across ${marks.length} venues.`);
        }
    }
    if (unavailableVenues.length > 0) {
        parts.push(`Unavailable: ${unavailableVenues.join(', ')}.`);
    }

    return {
        symbol: clean,
        venues: [...venues],
        availableVenues,
        unavailableVenues,
        fundingSpreadBps,
        highestFundingVenue,
        lowestFundingVenue,
        markDispersionBps,
        summary: parts.join(' '),
    };
};

/** Parse Bitget public USDT-M ticker payload into a CrossVenueQuote. */
export const parseBitgetPublicTicker = (payload: unknown): CrossVenueQuote => {
    const row = payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data)
        ? (payload as { data: Array<Record<string, unknown>> }).data[0]
        : null;
    if (!row) {
        return { venue: 'bitget', markPrice: null, indexPrice: null, fundingRate: null, basisBps: null, available: false, error: 'Bitget ticker empty' };
    }
    const num = (v: unknown): number | null => {
        if (v === undefined || v === null) return null;
        if (typeof v === 'string' && v.trim() === '') return null;
        const n = typeof v === 'number' ? v : Number(v);
        return Number.isFinite(n) ? n : null;
    };
    const markPrice = num(row.markPrice) ?? num(row.lastPr);
    const indexPrice = num(row.indexPrice);
    const rawFunding = num(row.fundingRate);
    const fundingRate = rawFunding !== null ? round6(rawFunding) : null;
    const available = finitePos(markPrice) || fundingRate !== null;
    return {
        venue: 'bitget',
        markPrice: finitePos(markPrice) ? markPrice : null,
        indexPrice: finitePos(indexPrice) ? indexPrice : null,
        fundingRate,
        basisBps: computeBasisBps(markPrice, indexPrice),
        available,
        ...(available ? {} : { error: 'Bitget ticker missing mark and funding' }),
    };
};

const fetchBitgetPublicQuote = async (symbol: string): Promise<CrossVenueQuote> => {
    const clean = toVenueSymbol(symbol, 'binance');
    try {
        const res = await fetch(
            `${BITGET_API_BASE}/api/v2/mix/market/ticker?productType=USDT-FUTURES&symbol=${encodeURIComponent(clean)}`,
            { signal: AbortSignal.timeout(BITGET_TIMEOUT_MS) },
        );
        if (!res.ok) {
            return { venue: 'bitget', markPrice: null, indexPrice: null, fundingRate: null, basisBps: null, available: false, error: `Bitget answered ${res.status}` };
        }
        return parseBitgetPublicTicker(await res.json());
    } catch (err) {
        return {
            venue: 'bitget',
            markPrice: null,
            indexPrice: null,
            fundingRate: null,
            basisBps: null,
            available: false,
            error: err instanceof Error ? err.message : 'Bitget fetch failed',
        };
    }
};

/** Fetch live funding/mark/basis across Binance, OKX, Bybit, and Bitget in parallel. */
export const fetchCrossExchangeDerivatives = async (
    symbol: string,
): Promise<CrossExchangeSpreadReport> => {
    const clean = symbol.trim().toUpperCase();
    const [binance, okx, bybit, bitget] = await Promise.all([
        fetchVenueFuturesSnapshot(clean, 'binance').catch(() => null),
        fetchVenueFuturesSnapshot(clean, 'okx').catch(() => null),
        fetchVenueFuturesSnapshot(clean, 'bybit').catch(() => null),
        fetchBitgetPublicQuote(clean),
    ]);

    const wrap = (
        venue: 'binance' | 'okx' | 'bybit',
        snap: Awaited<ReturnType<typeof fetchVenueFuturesSnapshot>> | null,
    ): CrossVenueQuote => {
        if (!snap || !snap.ok || !snap.available) {
            return {
                venue,
                markPrice: null,
                indexPrice: null,
                fundingRate: null,
                basisBps: null,
                available: false,
                error: snap && !snap.ok ? snap.error : `${venue} unavailable`,
            };
        }
        return {
            venue,
            markPrice: snap.markPrice,
            indexPrice: snap.indexPrice,
            fundingRate: snap.fundingRate !== null ? round6(snap.fundingRate) : null,
            basisBps: computeBasisBps(snap.markPrice, snap.indexPrice),
            available: true,
        };
    };

    return analyzeCrossExchangeSpread(clean, [
        wrap('binance', binance),
        wrap('okx', okx),
        wrap('bybit', bybit),
        bitget,
    ]);
};
