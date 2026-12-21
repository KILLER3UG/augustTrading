/**
 * The one-row /futures/data ratio reads: global long/short accounts, top
 * trader accounts and taker buy/sell volume. Split out of MarketDataService as
 * a pure move; the public functions are re-exported there unchanged.
 */

import { getCached, setCache } from './marketDataCache';
import { robustFuturesFetch } from './marketDataFetch';
import { ensureKnownSymbol, normalizeSymbol } from './marketDataSymbols';

type AccountRatioSentiment = 'extreme_long' | 'long_bias' | 'neutral' | 'short_bias' | 'extreme_short';

const accountRatioSentiment = (ratio: number): AccountRatioSentiment => {
    if (ratio > 2) return 'extreme_long';
    if (ratio > 1.2) return 'long_bias';
    if (ratio < 0.5) return 'extreme_short';
    if (ratio < 0.8) return 'short_bias';
    return 'neutral';
};

/** The one-row account-ratio payload shared by LSR and TTR (same fields,
 *  same sentiment ladder). */
const parseAccountRatio = (latest: Record<string, unknown>): {
    longAccount: number;
    shortAccount: number;
    ratio: number;
    sentiment: AccountRatioSentiment;
} => {
    const longAccount = parseFloat(String(latest.longAccount)) * 100;
    const shortAccount = parseFloat(String(latest.shortAccount)) * 100;
    const ratio = parseFloat(String(latest.longShortRatio));
    return { longAccount, shortAccount, ratio, sentiment: accountRatioSentiment(ratio) };
};

/** Shared skeleton for the one-row /futures/data ratio reads: cache lookup,
 *  fetch, empty-row null, parse, store and the unknown-symbol rethrow. Each
 *  caller supplies its cache key, endpoint, parser and log label. */
const fetchFuturesDataRatio = async <T>(
    normalizedSymbol: string,
    cacheKey: string,
    apiPath: string,
    parse: (latest: Record<string, unknown>) => T,
    label: string,
): Promise<T | null> => {
    const cached = getCached<T>(cacheKey);
    if (cached) return cached;

    try {
        const response = await robustFuturesFetch(apiPath);
        // robustFuturesFetch throws on non-ok responses

        const data = await response.json();
        if (!data || data.length === 0) {
            return null;
        }

        const result = parse(data[0]);
        setCache(cacheKey, result);
        return result;
    } catch (error) {
        if (error instanceof Error && error.message.startsWith('unknown symbol')) throw error;
        console.warn(`Failed to fetch ${label} for ${normalizedSymbol}:`, error);
        return null;
    }
};

/**
 * Fetch Global Long/Short Account Ratio (PUBLIC - No API Key Required)
 * Shows the ratio of accounts with net long vs short positions
 */
export const fetchLongShortRatio = async (symbol: string): Promise<{
    longAccount: number;
    shortAccount: number;
    ratio: number;
    sentiment: 'extreme_long' | 'long_bias' | 'neutral' | 'short_bias' | 'extreme_short';
} | null> => {
    const normalizedSymbol = normalizeSymbol(symbol);
    await ensureKnownSymbol(normalizedSymbol);

    return fetchFuturesDataRatio(
        normalizedSymbol,
        `lsr_${normalizedSymbol}`,
        `/futures/data/globalLongShortAccountRatio?symbol=${normalizedSymbol}&period=5m&limit=1`,
        parseAccountRatio,
        'Long/Short ratio',
    );
};

/**
 * Fetch Top Trader Long/Short Ratio (PUBLIC - No API Key Required)
 * Shows positioning of top traders by accounts
 */
export const fetchTopTraderRatio = async (symbol: string): Promise<{
    longAccount: number;
    shortAccount: number;
    ratio: number;
    sentiment: 'extreme_long' | 'long_bias' | 'neutral' | 'short_bias' | 'extreme_short';
} | null> => {
    const normalizedSymbol = normalizeSymbol(symbol);
    await ensureKnownSymbol(normalizedSymbol);

    return fetchFuturesDataRatio(
        normalizedSymbol,
        `ttr_${normalizedSymbol}`,
        `/futures/data/topLongShortAccountRatio?symbol=${normalizedSymbol}&period=5m&limit=1`,
        parseAccountRatio,
        'Top Trader ratio',
    );
};

/**
 * Fetch Taker Buy/Sell Volume Ratio (PUBLIC - No API Key Required)
 * Shows aggressive buying vs selling pressure
 */
export const fetchTakerBuySellRatio = async (symbol: string): Promise<{
    buyVolume: number;
    sellVolume: number;
    ratio: number;
    pressure: 'strong_buying' | 'buying' | 'neutral' | 'selling' | 'strong_selling';
} | null> => {
    const normalizedSymbol = normalizeSymbol(symbol);
    await ensureKnownSymbol(normalizedSymbol);

    return fetchFuturesDataRatio(
        normalizedSymbol,
        `tbs_${normalizedSymbol}`,
        `/futures/data/takerlongshortRatio?symbol=${normalizedSymbol}&period=5m&limit=1`,
        (latest) => {
            const buyVolume = parseFloat(String(latest.buyVol)) || 0;
            const sellVolume = parseFloat(String(latest.sellVol)) || 0;
            const ratio = parseFloat(String(latest.buySellRatio)) || 1;

            let pressure: 'strong_buying' | 'buying' | 'neutral' | 'selling' | 'strong_selling';
            if (ratio > 1.5) pressure = 'strong_buying';
            else if (ratio > 1.1) pressure = 'buying';
            else if (ratio < 0.67) pressure = 'strong_selling';
            else if (ratio < 0.9) pressure = 'selling';
            else pressure = 'neutral';

            return { buyVolume, sellVolume, ratio, pressure };
        },
        'Taker Buy/Sell',
    );
};
