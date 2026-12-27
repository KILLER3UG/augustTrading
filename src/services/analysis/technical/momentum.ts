/** Price change over 5, 10 and 20 bars, and whether RSI and MACD go along with it. */
import { macdSeries, rsiSeries } from '../../trade/chartIndicators';
import type { Kline } from '../MarketDataService';
import type { MomentumIndicators } from './types';

/** Compares the second half of the window with the first: a new price extreme that the indicator doesn't follow. */
const detectGenericDivergence = (klines: Kline[], indicatorValues: number[], period: number = 20): 'bullish' | 'bearish' | 'none' => {
    if (klines.length < period || indicatorValues.length < period) return 'none';

    const recentKlines = klines.slice(-period);
    const recentInd = indicatorValues.slice(-period);

    const half = Math.floor(period / 2);

    const priceFirstHalf = recentKlines.slice(0, half).map(k => k.close);
    const priceSecondHalf = recentKlines.slice(half).map(k => k.close);
    const priceTrend = Math.max(...priceSecondHalf) > Math.max(...priceFirstHalf) ? 'higher_high' :
        Math.min(...priceSecondHalf) < Math.min(...priceFirstHalf) ? 'lower_low' : 'neutral';

    const indFirstHalf = recentInd.slice(0, half);
    const indSecondHalf = recentInd.slice(half);

    if (priceTrend === 'higher_high' && Math.max(...indSecondHalf) < Math.max(...indFirstHalf)) {
        return 'bearish';
    }

    if (priceTrend === 'lower_low' && Math.min(...indSecondHalf) > Math.min(...indFirstHalf)) {
        return 'bullish';
    }

    return 'none';
};

export const calculateMomentum = (klines: Kline[]): MomentumIndicators => {
    const closes = klines.map(k => k.close);
    const len = closes.length;

    const calcROC = (period: number): number => {
        if (len <= period) return 0;
        const currentClose = closes[len - 1];
        const prevClose = closes[len - 1 - period];
        return prevClose !== 0 ? ((currentClose - prevClose) / prevClose) * 100 : 0;
    };

    const roc5 = calcROC(5);
    const roc10 = calcROC(10);
    const roc20 = calcROC(20);

    let momentum: MomentumIndicators['momentum'] = 'neutral';
    const rocTrend = roc5 > roc10 && roc10 > roc20;
    const rocDecel = roc5 < roc10 && roc10 < roc20;

    if (roc5 > 0) {
        momentum = rocTrend ? 'accelerating_up' : rocDecel ? 'decelerating_up' : 'neutral';
    } else if (roc5 < 0) {
        momentum = rocTrend ? 'decelerating_down' : rocDecel ? 'accelerating_down' : 'neutral';
    }

    const momentumScore = Math.max(-100, Math.min(100, (roc5 * 2 + roc10 + roc20 * 0.5) / 3.5 * 10));

    // Only the bars where each one exists. The MACD line starts at bar 25 and its histogram reads 0 until bar 33.
    const rsiValues = rsiSeries(closes, 14).filter((v): v is number => v !== null);
    const macdValues = macdSeries(closes, 12, 26, 9).histogram.slice(25).map(h => h ?? 0);

    const rsiDivergence = detectGenericDivergence(klines, rsiValues);
    const macdDivergence = detectGenericDivergence(klines, macdValues);

    return {
        roc5: Math.round(roc5 * 100) / 100,
        roc10: Math.round(roc10 * 100) / 100,
        roc20: Math.round(roc20 * 100) / 100,
        momentum,
        momentumScore: Math.round(momentumScore),
        rsiDivergence,
        macdDivergence
    };
};
