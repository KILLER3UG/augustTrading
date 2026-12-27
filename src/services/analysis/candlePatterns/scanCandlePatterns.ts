/** Finds the classic chart patterns in the last candles and names them for the model, with the candle where each one is. */

import type { Kline } from '../MarketDataService';
import { candleRunPatterns, threeCandlePatterns } from './moreCandles';
import { oneCandlePatterns, trendBefore } from './oneCandle';
import { isBearish, isBullish, type DetectedCandlePattern, type PatternDirection } from './patternRules';
import { countSwingSteps, findSwings, swingPatterns } from './swingPatterns';
import { twoCandlePatterns } from './twoCandles';

export interface CandlePatternScan {
    windowSize: number;
    patterns: DetectedCandlePattern[];
    /** The finished candles that were read, oldest first. */
    candles: Kline[];
    /** The colour of each candle, oldest first. White means that it closed where it opened. */
    sequence: ('🟢' | '🔴' | '⚪')[];
    bullishCount: number;
    bearishCount: number;
    dominantTrend: PatternDirection;
    recentSwingHigh?: number;
    recentSwingLow?: number;
    higherHighs: number;
    higherLows: number;
    lowerHighs: number;
    lowerLows: number;
}

const DEFAULT_WINDOW = 30;
const MIN_CANDLES = 3;
/** Above this share of coloured candles, in percent, one side leads. */
const LEADING_PERCENT = 60;

const emptyScan = (): CandlePatternScan => ({
    windowSize: 0,
    patterns: [],
    candles: [],
    sequence: [],
    bullishCount: 0,
    bearishCount: 0,
    dominantTrend: 'neutral',
    higherHighs: 0,
    higherLows: 0,
    lowerHighs: 0,
    lowerLows: 0,
});

/** Runs `find` on each group of `size` neighbours. */
const eachGroup = (
    newestFirst: readonly Kline[], size: number, find: (group: readonly Kline[], index: number) => DetectedCandlePattern[],
): DetectedCandlePattern[] =>
    newestFirst.slice(0, Math.max(0, newestFirst.length - size + 1)).flatMap((_, i) => find(newestFirst.slice(i, i + size), i));

const leadingSide = (bullish: number, bearish: number): PatternDirection => {
    const total = bullish + bearish;
    const bullishPercent = total > 0 ? (bullish / total) * 100 : 50;
    if (bullishPercent > LEADING_PERCENT) return 'bullish';
    return bullishPercent < 100 - LEADING_PERCENT ? 'bearish' : 'neutral';
};

/** `klines` is oldest first. Its last candle is still open, so it is left out. */
export const scanCandlePatterns = (klines: Kline[], window: number = DEFAULT_WINDOW): CandlePatternScan => {
    if (!klines || klines.length < MIN_CANDLES) return emptyScan();
    const candles = klines.slice(Math.max(0, klines.length - 1 - window), klines.length - 1);
    if (candles.length < MIN_CANDLES) return emptyScan();

    const newestFirst = [...candles].reverse();
    const swings = findSwings(newestFirst);
    const bullishCount = candles.filter(isBullish).length;
    const bearishCount = candles.filter(isBearish).length;
    return {
        windowSize: candles.length,
        patterns: [
            ...newestFirst.flatMap((candle, i) => oneCandlePatterns(candle, trendBefore(newestFirst, i), i)),
            ...eachGroup(newestFirst, 2, ([curr, prev], i) => twoCandlePatterns(curr, prev, i)),
            ...eachGroup(newestFirst, 3, ([curr, mid, prev], i) => threeCandlePatterns(curr, mid, prev, i)),
            ...eachGroup(newestFirst, 4, candleRunPatterns),
            ...eachGroup(newestFirst, 5, candleRunPatterns),
            ...swingPatterns(newestFirst[0], swings),
        ],
        candles,
        sequence: candles.map(k => isBullish(k) ? '🟢' : isBearish(k) ? '🔴' : '⚪'),
        bullishCount,
        bearishCount,
        dominantTrend: leadingSide(bullishCount, bearishCount),
        recentSwingHigh: swings.highs[0]?.price,
        recentSwingLow: swings.lows[0]?.price,
        ...countSwingSteps(swings),
    };
};
