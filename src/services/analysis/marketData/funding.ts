/** Funding: the current rate, how often it is paid, and its history. */
import { devLog } from '../../../utils/devLog';
import { getCached, setCache } from '../marketDataCache';
import { POINT_IN_TIME_FETCH_MS, robustFuturesFetch } from '../marketDataFetch';
import { ensureKnownSymbol, isUnknownSymbol, normalizeSymbol } from '../marketDataSymbols';
import { POINT_IN_TIME_TTL } from './prices';
import type { FundingPoint } from './types';

/** The current rate, or null when it can't be read. Zero is a real rate. */
export const fetchFundingRate = async (symbol: string): Promise<number | null> => {
    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    const cacheKey = `funding_${coin}`;
    const cached = getCached<number>(cacheKey, POINT_IN_TIME_TTL);
    if (cached !== null) return cached;

    const keep = (rate: number): number => {
        setCache(cacheKey, rate);
        return rate;
    };
    try {
        const current = await (await robustFuturesFetch(`/fapi/v1/premiumIndex?symbol=${coin}`)).json();
        const raw = current?.lastFundingRate;
        const rate = typeof raw === 'string' || typeof raw === 'number' ? parseFloat(String(raw)) : NaN;
        if (!Number.isNaN(rate)) return keep(rate);

        devLog(`[MarketDataService] premiumIndex returned no funding rate, trying fundingRate endpoint...`);
        const history = await (await robustFuturesFetch(`/fapi/v1/fundingRate?symbol=${coin}&limit=1`)).json();
        const lastPaid = history.length > 0 ? parseFloat(history[0].fundingRate) : NaN;
        return Number.isNaN(lastPaid) ? null : keep(lastPaid);
    } catch (error) {
        if (isUnknownSymbol(error)) throw error;
        console.warn(`Failed to fetch funding rate for ${coin}:`, error);
        return null;
    }
};

/** Hours between payments for this coin, or null when Binance doesn't list it. One answer covers every coin.
 *  It is kept for only five minutes, because Binance shortens the interval when funding runs high. */
export const fetchFundingInfo = async (symbol: string): Promise<number | null> => {
    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    const cached = getCached<Map<string, number>>('fundinginfo', 5 * 60_000);
    if (cached) return cached.get(coin) ?? null;
    try {
        const response = await robustFuturesFetch('/fapi/v1/fundingInfo', POINT_IN_TIME_FETCH_MS);
        const data = await response.json();
        const hoursByCoin = new Map<string, number>();
        for (const row of Array.isArray(data) ? data : []) {
            const hours = Number(row?.fundingIntervalHours);
            if (hours > 0) hoursByCoin.set(String(row.symbol), hours);
        }
        if (hoursByCoin.size > 0) setCache('fundinginfo', hoursByCoin);
        return hoursByCoin.get(coin) ?? null;
    } catch (error) {
        if (isUnknownSymbol(error)) throw error;
        return null;
    }
};

/** Past payments, newest first. `mark` is the price at each payment. Answers [] when they can't be read. */
export const fetchFundingRateHistory = async (
    symbol: string, limit = 21, maxAgeMs?: number,
): Promise<{ t: number; rate: number; mark: number }[]> => {
    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    const cacheKey = `fundhist_${coin}_${limit}`;
    const cached = getCached<{ t: number; rate: number; mark: number }[]>(cacheKey, maxAgeMs);
    if (cached) return cached;
    try {
        const response = await robustFuturesFetch(`/fapi/v1/fundingRate?symbol=${coin}&limit=${limit}`);
        const data = await response.json();
        const payments = (Array.isArray(data) ? data : [])
            .map((row: { fundingTime: unknown; fundingRate: string; markPrice?: string }) => ({
                t: Number(row.fundingTime), rate: parseFloat(row.fundingRate), mark: parseFloat(row.markPrice ?? ''),
            }))
            .filter(p => Number.isFinite(p.t) && Number.isFinite(p.rate))
            .reverse();
        setCache(cacheKey, payments);
        return payments;
    } catch (error) {
        if (isUnknownSymbol(error)) throw error;
        console.warn(`Failed to fetch funding history for ${coin}:`, error);
        return [];
    }
};

/** How many of the newest payments kept the same sign: positive when longs paid, negative when shorts did.
 *  A long streak means one side is crowded. */
export const fundingStreakOf = (newestFirst: FundingPoint[]): number => {
    const sign = Math.sign(newestFirst[0]?.rate ?? 0);
    if (sign === 0) return 0;
    const end = newestFirst.findIndex(p => Math.sign(p.rate) !== sign);
    return sign * (end === -1 ? newestFirst.length : end);
};
