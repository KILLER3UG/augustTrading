/** How futures traders are positioned: open interest, long/short ratios, funding and the gap to spot. */
import { getSelectedMarketVenue, type MarketVenue } from '../../../utils/marketVenue';
import { getCached, setCache } from '../marketDataCache';
import { robustFuturesFetch } from '../marketDataFetch';
import { fetchLongShortRatio, fetchTakerBuySellRatio, fetchTopTraderRatio } from '../marketDataRatios';
import { ensureKnownSymbol, isUnknownSymbol, normalizeSymbol } from '../marketDataSymbols';
import { fetchFundingRateHistory, fundingStreakOf } from './funding';
import { fetchFuturesTicker24h, fetchMarkIndex, fetchMarketData } from './prices';
import type { BasisPoint, DerivativesData, OpenInterestPoint } from './types';

/** Open contracts are futures contracts, so the futures mark values them. Spot is the last resort. */
const priceForContracts = async (coin: string): Promise<number> => {
    const mark = await fetchMarkIndex(coin);
    if (mark.available && mark.markPrice > 0) return mark.markPrice;
    const futures = await fetchFuturesTicker24h(coin).catch(() => null);
    if (futures?.currentPrice) return futures.currentPrice;
    const spot = await fetchMarketData(coin).catch(() => null);
    return spot?.currentPrice || 0;
};

/** `oi` is in contracts and `oiValue` in USDT. Other exchanges publish only the value, so both hold it there. */
export const fetchOpenInterest = async (symbol: string): Promise<{ oi: number; oiValue: number } | null> => {
    const venue = getSelectedMarketVenue();
    if (venue !== 'binance') {
        const { fetchVenueFuturesSnapshot } = await import('../../market/ExchangeAdapterService');
        const { openInterestValue } = await fetchVenueFuturesSnapshot(symbol, venue);
        return openInterestValue === null ? null : { oi: openInterestValue, oiValue: openInterestValue };
    }
    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    const cacheKey = `oi_${coin}`;
    const cached = getCached<{ oi: number; oiValue: number }>(cacheKey);
    if (cached) return cached;
    try {
        const response = await robustFuturesFetch(`/fapi/v1/openInterest?symbol=${coin}`);
        const oi = parseFloat((await response.json()).openInterest);
        if (!Number.isFinite(oi)) return null;
        const result = { oi, oiValue: (oi * await priceForContracts(coin)) || 0 };
        setCache(cacheKey, result);
        return result;
    } catch (error) {
        if (isUnknownSymbol(error)) throw error;
        console.warn(`Failed to fetch OI for ${coin}:`, error);
        return null;
    }
};

/** One of Binance's history lists, oldest first. Answers [] when it can't be read. */
const fetchHistory = async <T extends { t: number }>(
    symbol: string, list: string, cachePrefix: string, period: string, limit: number, label: string,
    toPoint: (row: Record<string, string>) => T, mainValue: (point: T) => number,
): Promise<T[]> => {
    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    const cacheKey = `${cachePrefix}_${coin}_${period}_${limit}`;
    const cached = getCached<T[]>(cacheKey);
    if (cached) return cached;
    try {
        const response = await robustFuturesFetch(`/futures/data/${list}?symbol=${coin}&period=${period}&limit=${limit}`);
        const data = await response.json();
        const points = (Array.isArray(data) ? data : []).map(toPoint)
            .filter(p => Number.isFinite(p.t) && Number.isFinite(mainValue(p)));
        setCache(cacheKey, points);
        return points;
    } catch (error) {
        if (isUnknownSymbol(error)) throw error;
        console.warn(`Failed to fetch ${label} for ${coin}:`, error);
        return [];
    }
};

/** Rising open interest means new money behind a move. Falling means traders are closing. The default is 25
 *  hourly points, which span 24 hours. */
export const fetchOpenInterestHistory = (symbol: string, period = '1h', limit = 25): Promise<OpenInterestPoint[]> =>
    fetchHistory(symbol, 'openInterestHist', 'oihist', period, limit, 'OI history',
        row => ({ t: Number(row.timestamp), oi: parseFloat(row.sumOpenInterest), value: parseFloat(row.sumOpenInterestValue) }),
        point => point.oi);

/** How far futures trade above spot. A very large gap is a sign of too much leverage. */
const fetchBasisHistory = (symbol: string): Promise<BasisPoint[]> =>
    fetchHistory(symbol, 'basis', 'basis', '1h', 24, 'basis',
        row => ({ t: Number(row.timestamp), basis: parseFloat(row.basis), basisRate: parseFloat(row.basisRate) }),
        point => point.basis);

const unavailableDerivatives = (): DerivativesData => ({
    openInterest: null,
    openInterestValue: null,
    oiChange24h: null,
    longShortRatio: { longAccount: null, shortAccount: null, ratio: null, sentiment: 'unavailable' },
    topTraderRatio: { longAccount: null, shortAccount: null, ratio: null, sentiment: 'unavailable' },
    takerBuySell: { buyVolume: null, sellVolume: null, ratio: null, pressure: 'unavailable' },
    overallSentiment: 'unavailable',
    sentimentScore: null,
    dataTimestamp: new Date().toISOString(),
    available: false,
    unavailableReason: 'fetch_failed',
});

/** Only Binance publishes the ratios and histories. Elsewhere they stay unavailable. */
const fetchVenueDerivatives = async (symbol: string, venue: MarketVenue): Promise<DerivativesData> => {
    const { fetchVenueFuturesSnapshot } = await import('../../market/ExchangeAdapterService');
    const { fundingRate, openInterestValue, markPrice } = await fetchVenueFuturesSnapshot(symbol, venue);
    const available = openInterestValue !== null || fundingRate !== null || markPrice !== null;
    return {
        ...unavailableDerivatives(),
        openInterestValue,
        fundingHistory: fundingRate === null ? undefined : [{ t: Date.now(), rate: fundingRate }],
        fundingStreak: fundingRate === null ? 0 : Math.sign(fundingRate),
        available,
        unavailableReason: available
            ? `long/short ratios, taker-buy volume and OI history are Binance-only; absent on ${venue}`
            : `no derivatives fields published by ${venue} for this symbol`,
    };
};

/** From -100 to 100. A ratio of 1 is neutral, and the largest accounts count a little more. */
const sentimentScoreOf = (accounts: number, topTraders: number, takers: number): number => {
    const points = (ratio: number): number => (ratio - 1) * 50;
    const score = points(accounts) * 0.3 + points(topTraders) * 0.4 + points(takers) * 0.3;
    return Math.max(-100, Math.min(100, score));
};

const sentimentOf = (score: number): DerivativesData['overallSentiment'] => {
    if (score > 40) return 'very_bullish';
    if (score > 15) return 'bullish';
    if (score < -40) return 'very_bearish';
    if (score < -15) return 'bearish';
    return 'neutral';
};

const percentChange = (history: OpenInterestPoint[]): number => {
    if (history.length < 2 || !(history[0].oi > 0)) return 0;
    const change = ((history[history.length - 1].oi - history[0].oi) / history[0].oi) * 100;
    return Math.round(change * 100) / 100;
};

/** All positioning data in one read. A failure answers `available: false`, never a neutral reading. */
export const fetchDerivativesData = async (symbol: string): Promise<DerivativesData> => {
    const venue = getSelectedMarketVenue();
    if (venue !== 'binance') return fetchVenueDerivatives(symbol, venue);

    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    const cacheKey = `derivatives_${coin}`;
    const cached = getCached<DerivativesData>(cacheKey);
    if (cached) return cached;
    try {
        const [openInterest, accounts, topTraders, takers, fundingHistory, oiHistory, basis] = await Promise.all([
            fetchOpenInterest(coin),
            fetchLongShortRatio(coin),
            fetchTopTraderRatio(coin),
            fetchTakerBuySellRatio(coin),
            fetchFundingRateHistory(coin).catch(() => []),
            fetchOpenInterestHistory(coin).catch(() => []),
            fetchBasisHistory(coin).catch(() => []),
        ]);
        if (!openInterest || !accounts || !topTraders || !takers) return unavailableDerivatives();

        const oiChangePct = percentChange(oiHistory);
        const score = sentimentScoreOf(accounts.ratio, topTraders.ratio, takers.ratio);
        const result: DerivativesData = {
            openInterest: openInterest.oi,
            openInterestValue: openInterest.oiValue,
            oiChange24h: oiChangePct,
            longShortRatio: accounts,
            topTraderRatio: topTraders,
            takerBuySell: takers,
            fundingHistory,
            fundingStreak: fundingStreakOf(fundingHistory),
            oiHistory,
            oiChangePct,
            basis,
            basisRateNow: basis[basis.length - 1]?.basisRate,
            overallSentiment: sentimentOf(score),
            sentimentScore: Math.round(score),
            dataTimestamp: new Date().toISOString(),
            available: true,
        };
        setCache(cacheKey, result);
        return result;
    } catch (error) {
        if (isUnknownSymbol(error)) throw error;
        console.error(`Failed to fetch derivatives data for ${coin}:`, error);
        return unavailableDerivatives();
    }
};
