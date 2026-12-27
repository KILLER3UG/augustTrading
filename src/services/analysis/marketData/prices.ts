/** The current price of a coin: 24-hour figures, and the mark and index prices. */
import { getSelectedMarketVenue } from '../../../utils/marketVenue';
import { getCached, setCache } from '../marketDataCache';
import { POINT_IN_TIME_FETCH_MS, robustBinanceFetch, robustFuturesFetch } from '../marketDataFetch';
import { ensureKnownSymbol, isUnknownSymbol, normalizeSymbol } from '../marketDataSymbols';
import type { MarkIndexData, MarketData } from './types';

/** How long a read of the present moment is reused. Older, and the model couldn't tell a quiet market from a
 *  saved answer. */
export const POINT_IN_TIME_TTL = 5000;
/** Shorter still, because the chart shows a new mark every second. */
const LIVE_MARK_TTL = 2000;

const toMarketData = (symbol: string, data: Record<string, string>): MarketData => ({
    symbol,
    currentPrice: parseFloat(data.lastPrice),
    price24hHigh: parseFloat(data.highPrice),
    price24hLow: parseFloat(data.lowPrice),
    priceChange24h: parseFloat(data.priceChange),
    priceChangePercent24h: parseFloat(data.priceChangePercent),
    volume24h: parseFloat(data.quoteVolume),
    available: true,
});

/** The last 24 hours on the futures market. Throws when they can't be read. */
export const fetchFuturesTicker24h = async (symbol: string): Promise<MarketData> => {
    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    const cacheKey = `futmarket_${coin}`;
    const cached = getCached<MarketData>(cacheKey, POINT_IN_TIME_TTL);
    if (cached) return cached;
    try {
        const response = await robustFuturesFetch(`/fapi/v1/ticker/24hr?symbol=${coin}`, POINT_IN_TIME_FETCH_MS);
        const marketData = toMarketData(coin, await response.json());
        setCache(cacheKey, marketData);
        return marketData;
    } catch (error) {
        console.error(`Failed to fetch futures ticker for ${coin}:`, error);
        throw error;
    }
};

/** The last 24 hours on the spot market. Throws when they can't be read. */
export const fetchMarketData = async (symbol: string): Promise<MarketData> => {
    const coin = normalizeSymbol(symbol);
    const cacheKey = `market_${coin}`;
    const cached = getCached<MarketData>(cacheKey);
    if (cached) return cached;
    try {
        const response = await robustBinanceFetch(`/api/v3/ticker/24hr?symbol=${coin}`);
        const marketData = toMarketData(coin, await response.json());
        setCache(cacheKey, marketData);
        return marketData;
    } catch (error) {
        console.error(`Failed to fetch market data for ${coin}:`, error);
        throw error;
    }
};

const toNumber = (value: unknown): number =>
    (typeof value === 'string' || typeof value === 'number' ? parseFloat(String(value)) : NaN);

const finiteOrZero = (value: number): number => (Number.isFinite(value) ? value : 0);

/** Mark and index price, with the current funding rate and when it is next paid. */
export const fetchMarkIndex = async (symbol: string): Promise<MarkIndexData> => {
    const venue = getSelectedMarketVenue();
    if (venue !== 'binance') {
        const { fetchVenueFuturesSnapshot } = await import('../../market/ExchangeAdapterService');
        const snap = await fetchVenueFuturesSnapshot(symbol, venue);
        return {
            markPrice: snap.markPrice ?? 0,
            indexPrice: snap.indexPrice ?? 0,
            lastFundingRate: snap.fundingRate ?? 0,
            nextFundingTime: 0,
            // Only the mark counts here. With funding alone, a mark of 0 would pass for a real price.
            available: snap.markPrice !== null,
        };
    }
    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    const cacheKey = `markindex_${coin}`;
    const cached = getCached<MarkIndexData>(cacheKey, LIVE_MARK_TTL);
    if (cached) return cached;
    try {
        const response = await robustFuturesFetch(`/fapi/v1/premiumIndex?symbol=${coin}`, POINT_IN_TIME_FETCH_MS);
        const data = await response.json();
        const markPrice = toNumber(data?.markPrice);
        const indexPrice = toNumber(data?.indexPrice);
        const result: MarkIndexData = {
            markPrice: finiteOrZero(markPrice),
            indexPrice: finiteOrZero(indexPrice),
            lastFundingRate: finiteOrZero(toNumber(data?.lastFundingRate)),
            nextFundingTime: finiteOrZero(toNumber(data?.nextFundingTime)),
            available: Number.isFinite(markPrice) || Number.isFinite(indexPrice),
        };
        setCache(cacheKey, result);
        return result;
    } catch (error) {
        if (isUnknownSymbol(error)) throw error;
        console.warn(`Failed to fetch mark/index for ${coin}:`, error);
        return { markPrice: 0, indexPrice: 0, lastFundingRate: 0, nextFundingTime: 0, available: false };
    }
};
