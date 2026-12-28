/** Checks on past candles whether a plan's entry, stop and targets were reached. */

import type { Kline, TradeAnalysis } from '../../types';
import { parsePrice } from '../../utils/analysisUtils';
import { devLog } from '../../utils/devLog';
import { settleBenchmarkAlpha, type BenchmarkAlpha } from '../analysis/benchmarkAlpha';
import { fetchCandlesSince } from './candlesSince';
import {
    computeTradeExcursions, formatDurationMs, realizedRFromPrices, resolveOutcomeFromScan, scanTradeOutcome,
} from './outcomeEngine';

export interface PastOutcome {
    /** NO_DATA: the candles or the plan's own prices are missing. */
    outcome: 'TP_HIT' | 'SL_HIT' | 'STILL_OPEN' | 'ENTRY_NOT_TRIGGERED' | 'NO_DATA';
    /** The furthest target reached, or the stop. */
    hitTarget?: 'TP1' | 'TP2' | 'TP3' | 'SL';
    /** When the candle of the exit started. */
    hitCandleTime?: string;
    /** The exit. The average when the trade closed in parts. */
    priceAtHit?: number;
    /** From the analysis to the exit, such as "2h 15m". */
    timeToOutcome?: string;
    /** In the order they were reached. */
    tpHits?: Array<{ level: 'TP1' | 'TP2' | 'TP3'; price: number }>;
    /** Also set on a win, when the stop was touched before the target or the rest closed at the entry after TP1. */
    slHit?: { price: number };
    /** Against holding BTC or ETH over the same time. Holds a reason instead of a number when that isn't known. */
    benchmark?: BenchmarkAlpha;
    /** The worst and best move while the trade was open, in percent without leverage. Missing means not measured. */
    excursions?: { maePercent: number; mfePercent: number };
    /** The result as a multiple of the risk. */
    realizedR?: number;
}

interface CheckOptions {
    /** The entries the trader took, counted from 0. Without them, every entry counts. */
    entryIndices?: number[];
    /** False also uses the newest candle, which is still open. */
    excludeFormingCandle?: boolean;
}

/** Fewer candles than this say nothing yet. */
const MIN_CANDLES = 10;

/** The first candle that reached one of the entries. A long waits for the price to fall to it, a short to rise. */
const findEntry = (candles: Kline[], entries: number[], isLong: boolean): { index: number; price: number } | null => {
    for (const [index, { low, high }] of candles.entries()) {
        const price = entries.find(entry => (isLong ? low <= entry : high >= entry));
        if (price !== undefined) return { index, price };
    }
    return null;
};

type Scan = ReturnType<typeof scanTradeOutcome>;

/** The price of the stop that was hit last: the hard stop, the plan's stop, or the entry after TP1. */
const stopPriceHit = (scan: Scan, entry: number, stop: number): number | undefined => {
    if (scan.extendedSlExceeded) return scan.extendedSlPrice;
    if (scan.slTouched) return stop;
    return scan.breakevenHit ? entry : undefined;
};

const checkCandles = async (
    { analysis, symbol, since }: { analysis: TradeAnalysis; symbol: string; since: number },
    { entryIndices, excludeFormingCandle = true }: CheckOptions,
): Promise<PastOutcome> => {
    const candles = await fetchCandlesSince(symbol, since);
    if (candles.length < MIN_CANDLES) return { outcome: 'NO_DATA' };

    const isLong = analysis.direction === 'Long';
    const stop = parsePrice(analysis.stopLoss || '0');
    const targets = [0, 1, 2].map(i => parsePrice(analysis.takeProfit?.[i]?.price || '0'));
    const entries = (analysis.entryPoints || [])
        .map(entry => parsePrice(entry.price || '0'))
        .filter((price, index) => price > 0 && (!entryIndices?.length || entryIndices.includes(index)));
    // Without a stop (0, or NaN from words like "market"), a lost trade would look open or won.
    if (entries.length === 0 || !stop) return { outcome: 'NO_DATA' };

    const entry = findEntry(candles, entries, isLong);
    if (!entry) return { outcome: 'ENTRY_NOT_TRIGGERED' };

    const scan = scanTradeOutcome(candles, entry.price, stop, targets, isLong, { startIndex: entry.index, excludeFormingCandle });
    const result = resolveOutcomeFromScan(scan);
    const slPrice = stopPriceHit(scan, entry.price, stop);
    const hits: Pick<PastOutcome, 'tpHits' | 'slHit'> = {
        tpHits: scan.tpHits.length > 0 ? scan.tpHits.map(({ level, price }) => ({ level, price })) : undefined,
        slHit: slPrice === undefined ? undefined : { price: slPrice },
    };
    if (result.outcome === 'INVALID') devLog(`[PastOutcome] ${symbol}: the plan's prices are the wrong way round: ${result.invalidReason}`);
    const { exitCandleIndex: exitIndex, exitPrice, exitTime, hitTarget } = result;
    if (exitIndex === undefined || exitPrice === undefined || !exitTime || hitTarget === 'NONE') {
        return { outcome: 'STILL_OPEN', ...hits };
    }

    const move = isLong ? exitPrice - entry.price : entry.price - exitPrice;
    return {
        outcome: result.outcome === 'WIN' ? 'TP_HIT' : 'SL_HIT',
        hitTarget,
        hitCandleTime: exitTime,
        priceAtHit: exitPrice,
        timeToOutcome: formatDurationMs(candles[exitIndex].time - since),
        ...hits,
        benchmark: await settleBenchmarkAlpha({
            symbol, entryTimeMs: since, exitTimeMs: new Date(exitTime).getTime(), tradePct: (move / entry.price) * 100,
        }),
        excursions: computeTradeExcursions(candles, entry.index, exitIndex, entry.price, isLong) ?? undefined,
        realizedR: realizedRFromPrices(entry.price, stop, exitPrice, isLong) ?? undefined,
    };
};

/** What happened to a plan since it was made. Never throws: a failed check is NO_DATA. */
export const checkPastOutcome = async (
    analysis: TradeAnalysis, symbol: string, madeAt: string, options: CheckOptions = {},
): Promise<PastOutcome> => {
    try {
        return await checkCandles({ analysis, symbol, since: new Date(madeAt).getTime() }, options);
    } catch (error) {
        console.error(`[PastOutcome] Could not check ${symbol}:`, error);
        return { outcome: 'NO_DATA' };
    }
};
