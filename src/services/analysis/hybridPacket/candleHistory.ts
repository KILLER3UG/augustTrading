/** Counts green and red candles, and says what the timeframes agree on. */
import type { HarnessTimeframe } from '../../../constants/harnessDataContract';
import type { Kline } from '../MarketDataService';

export interface CandleHistory {
    /** Oldest first. White closed where it opened and counts for neither side. */
    sequence: ('🟢' | '🔴' | '⚪')[];
    bullishCount: number;
    bearishCount: number;
    summary: string;
    dominantTrend: 'bullish' | 'bearish' | 'neutral';
}

/** One color leads when it has more than this percent of the green and red candles. */
const DOMINANT_PERCENT = 60;

/** The newest candle is still open, so it is left out. */
export const analyzeCandleHistory = (klines: readonly Pick<Kline, 'open' | 'close'>[], candleCount = 30): CandleHistory => {
    if (klines.length < 2) {
        return { sequence: [], bullishCount: 0, bearishCount: 0, summary: 'Insufficient data', dominantTrend: 'neutral' };
    }

    const sequence = klines.slice(0, -1).slice(-candleCount)
        .map(({ open, close }) => close > open ? '🟢' : close < open ? '🔴' : '⚪');
    const count = (color: string): number => sequence.filter(c => c === color).length;
    const [bullishCount, bearishCount, dojiCount] = [count('🟢'), count('🔴'), count('⚪')];
    const colored = bullishCount + bearishCount;
    const bullishPercent = colored > 0 ? (bullishCount / colored) * 100 : 50;

    return {
        sequence,
        bullishCount,
        bearishCount,
        summary: `${bullishCount} Bullish, ${bearishCount} Bearish${dojiCount > 0 ? `, ${dojiCount} Doji` : ''}`,
        dominantTrend: bullishPercent > DOMINANT_PERCENT ? 'bullish'
            : bullishPercent < 100 - DOMINANT_PERCENT ? 'bearish'
                : 'neutral',
    };
};

/** 4h with 1d gives the direction, 1h with 15m the entry. When only one of a pair leans, the text names it. */
export const formatCandleHistoryInsight = (history: Record<HarnessTimeframe, CandleHistory>): string => {
    const lean = (tf: HarnessTimeframe): string => {
        const { dominantTrend, summary } = history[tf];
        return dominantTrend === 'neutral' ? `${tf} neutral` : `${tf} ${dominantTrend}-skewed (${summary})`;
    };
    const pairOf = (first: HarnessTimeframe, second: HarnessTimeframe): string =>
        `${history[first].dominantTrend}/${history[second].dominantTrend}`;

    const direction = ((): string => {
        switch (pairOf('4h', '1d')) {
            case 'bullish/bullish':
                return ' HTF BULLISH: Both 4H and 1D show strong bullish candle dominance. Favor long setups.';
            case 'bearish/bearish':
                return ' HTF BEARISH: Both 4H and 1D show strong bearish candle dominance. Favor short setups.';
            case 'bullish/bearish':
            case 'bearish/bullish':
                return ' HTF DIVERGENCE: 4H vs 1D disagree. Possible reversal or consolidation.';
            case 'neutral/neutral':
                return '↔ HTF NEUTRAL: No clear HTF candle trend dominance.';
            default:
                return ` HTF SKEW: ${lean('4h')}, ${lean('1d')}. Respect the skewed timeframe for macro direction.`;
        }
    })();
    const entry = ((): string => {
        switch (pairOf('1h', '15m')) {
            case 'bullish/bullish':
                return ' LTF ENTRY FAVORABLE: 1H bias and 15m structure both bullish.';
            case 'bearish/bearish':
                return ' LTF ENTRY FAVORABLE: 1H bias and 15m structure both bearish.';
            case 'bullish/bearish':
            case 'bearish/bullish':
                return ' LTF MIXED: 1H and 15m disagree. Wait for alignment before entry.';
            case 'neutral/neutral':
                return '↔ LTF NEUTRAL: No clear LTF trend. Be cautious with entry timing.';
            default:
                return ` LTF SKEW: ${lean('1h')}, ${lean('15m')}. Respect the skewed timeframe for entry timing.`;
        }
    })();
    return `${direction}\n${entry}`;
};
