/**
 * Candles for the chart and the analysis tools, from the exchange the trader chose. Times are in milliseconds.
 *
 * On Binance they come from the futures market, the one being traded. If it can't be reached, spot candles
 * stand in, and the answer says so, because the two prices can differ.
 */
import type { Kline } from '../../types';
import { getSelectedMarketVenue, type MarketVenue } from '../../utils/marketVenue';
import { fetchFuturesKlines, fetchSpotKlines } from './klines/binanceKlines';
import { freshKlines, saveKlines, shareRequest } from './klines/klineCache';

export { candleAlignedTtlMs } from '../../utils/candleTtl';
export { mapBinanceInterval } from './klines/binanceKlines';

/** Which market answered: Binance futures, Binance spot standing in for it, another exchange, or none. */
export type KlineFeedSource = 'futures' | 'spot-mirror' | 'venue' | 'unavailable';

export interface TaggedKlines {
    candles: Kline[];
    source: KlineFeedSource;
}

interface KlineOptions {
    /** Skips the saved candles, for live refreshes. The new ones are still saved for other callers. */
    noCache?: boolean;
}

/** The line that tells the model its candles are spot candles, or null when they aren't. */
export const spotMirrorSourceNote = (source: KlineFeedSource): string | null => {
    if (source === 'spot-mirror') {
        return 'CANDLE SOURCE: SPOT MIRROR — the futures kline feed was unreachable, so these candles are the SPOT market and can deviate from the perp mark (basis, wicks, volume). Treat levels and wick reads from them as approximate; prefer the packet, the live mark and the order book for exact prices.';
    }
    return null;
};

const fetchVenueKlinesTagged = async (
    symbol: string, venue: MarketVenue, interval: string, limit: number, opts?: KlineOptions,
): Promise<TaggedKlines> => {
    const key = `${venue}_${symbol}_${interval}_${limit}`;
    const saved = opts?.noCache ? null : freshKlines(key);
    if (saved) return { candles: saved, source: 'venue' };

    return shareRequest(key, async () => {
        const { fetchVenueKlines } = await import('../market/ExchangeAdapterService');
        const read = await fetchVenueKlines(symbol, interval, limit, venue);
        // A failed read isn't saved, so the next call tries again.
        if (!read.ok || read.klines.length === 0) return { candles: [], source: 'unavailable' };
        saveKlines(key, interval, read.klines);
        return { candles: read.klines, source: 'venue' };
    });
};

const fetchBinanceKlinesTagged = async (
    symbol: string, interval: string, limit: number, opts?: KlineOptions,
): Promise<TaggedKlines> => {
    // Futures and spot candles are saved apart, so one market's candles are never served as the other's.
    const request = `${symbol}_${interval}_${limit}`;
    const futuresKey = `futures_${request}`;
    const spotKey = `spot_${request}`;
    const failedKey = `failed_${request}`;

    if (!opts?.noCache) {
        const futures = freshKlines(futuresKey);
        if (futures) return { candles: futures, source: 'futures' };
        const spot = freshKlines(spotKey);
        if (spot) return { candles: spot, source: 'spot-mirror' };
        const failed = freshKlines(failedKey);
        if (failed) return { candles: failed, source: 'unavailable' };
    }

    return shareRequest(`binance_${request}`, async () => {
        const futures = await fetchFuturesKlines(symbol, interval, limit);
        if (futures.length > 0) {
            saveKlines(futuresKey, interval, futures);
            return { candles: futures, source: 'futures' };
        }
        console.warn(
            `[KlineService] futures klines unavailable for ${symbol} ${interval} — DEGRADED to the SPOT mirror chain; candles may deviate from the perp feed`,
        );
        const spot = await fetchSpotKlines(symbol, interval, limit);
        const answered = spot.length > 0;
        // A failure is saved too, for as long as candles would be, so callers don't all retry a dead connection.
        saveKlines(answered ? spotKey : failedKey, interval, spot);
        return { candles: spot, source: answered ? 'spot-mirror' : 'unavailable' };
    });
};

/** Candles and the market they came from. Anything that hands candles to the model uses this and passes the
 *  source on. */
export const fetchKlinesTagged = async (
    symbol: string, interval: string, limit: number = 300, opts?: KlineOptions,
): Promise<TaggedKlines> => {
    const venue = getSelectedMarketVenue();
    return venue === 'binance'
        ? fetchBinanceKlinesTagged(symbol, interval, limit, opts)
        : fetchVenueKlinesTagged(symbol, venue, interval, limit, opts);
};

/** Candles alone, for screens that draw them. */
export const fetchKlines = async (
    symbol: string, interval: string, limit: number = 300, opts?: KlineOptions,
): Promise<Kline[]> => (await fetchKlinesTagged(symbol, interval, limit, opts)).candles;
