/**
 * Candles for the market tools, all from Binance USDT futures. Only closed ones, up to a given time, so that no tool
 * reads a candle that can still change.
 */
import { fetchFuturesOHLCV, fetchFuturesOHLCVFromTime, verifySymbolAgainstUniverse } from '../MarketDataService';
import { intervalMsOf } from '../../../utils/chartIntervals';
import { UTC_DAY_MS } from '../../market/sessionConvention';
import type { Kline } from '../../../types/message';

/** The candles that had closed by `asofMs`. With an unknown timeframe, those that had opened. */
export const closedCandles = (candles: Kline[], tf: string, asofMs: number): Kline[] => {
    const span = intervalMsOf(tf) ?? 0;
    return candles.filter(c => c.time + span <= asofMs);
};

/** Throws for a coin that is not traded. When the list of coins can't be read, every coin passes. */
export const ensureTradableSymbol = async (symbol: string): Promise<void> => {
    if (await verifySymbolAgainstUniverse(symbol) === 'unknown-symbol') {
        throw new Error(`unknown symbol "${symbol}" — not a TRADING USDT perpetual in the live universe; call run_screener or find_best_setups for real symbols`);
    }
};

/** The newest `limit` candles, less the ones still open. */
export const fetchRecentCandles = async (
    symbol: string, tf: string, limit: number, asofMs: number = Date.now(),
): Promise<Kline[]> => {
    await ensureTradableSymbol(symbol);
    return closedCandles(await fetchFuturesOHLCV(symbol, tf, limit), tf, asofMs);
};

/** Binance gives at most 1,500 candles per call, and the oldest ones of the range, so a long range is split. */
const BARS_PER_CALL = 1_400;
const MAX_CALLS = 31;

interface RangeFetchResult {
    candles: Kline[];
    /** The range was too long: the candles cover only the newest part of it. */
    truncated: boolean;
    requestedSpanDays: number;
    deliveredSpanDays: number;
}

export const fetchRangeDetailed = async (
    symbol: string, tf: string, startMs: number, endMs: number,
): Promise<RangeFetchResult> => {
    await ensureTradableSymbol(symbol);
    const perCallMs = BARS_PER_CALL * (intervalMsOf(tf) ?? Infinity);
    const byTime = new Map<number, Kline>();
    // From the newest part back, because the newest candles matter most when the range is too long.
    let partEnd = endMs;
    for (let calls = 0; partEnd > startMs && calls < MAX_CALLS; calls++) {
        const partStart = Math.max(startMs, partEnd - perCallMs);
        const part = await fetchFuturesOHLCVFromTime(symbol, tf, partStart, partEnd);
        for (const candle of closedCandles(part, tf, endMs)) {
            if (!byTime.has(candle.time)) byTime.set(candle.time, candle);
        }
        partEnd = partStart;
    }
    const candles = [...byTime.values()].sort((a, b) => a.time - b.time);
    return {
        candles,
        truncated: partEnd > startMs,
        requestedSpanDays: (endMs - startMs) / UTC_DAY_MS,
        deliveredSpanDays: candles.length > 0 ? (candles[candles.length - 1].time - candles[0].time) / UTC_DAY_MS : 0,
    };
};

export const fetchRange = async (symbol: string, tf: string, startMs: number, endMs: number): Promise<Kline[]> =>
    (await fetchRangeDetailed(symbol, tf, startMs, endMs)).candles;
