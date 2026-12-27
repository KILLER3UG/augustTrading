/** What volume says: who is in control, and at which prices most of it traded. */
import { deltaSeries } from '../../market/orderFlowCore';
import { DEFAULT_PROFILE_BINS, gridLevels, profileGrid } from '../../market/volumeProfileCore';
import type { Kline } from '../MarketDataService';
import type { AdvancedVolumeAnalysis } from './types';

const calculateOBVValues = (klines: Kline[]): number[] => {
    const obvValues: number[] = [];
    let obv = 0;

    for (let i = 0; i < klines.length; i++) {
        if (i === 0) {
            obv = klines[i].volume;
        } else {
            if (klines[i].close > klines[i - 1].close) {
                obv += klines[i].volume;
            } else if (klines[i].close < klines[i - 1].close) {
                obv -= klines[i].volume;
            }
        }
        obvValues.push(obv);
    }

    return obvValues;
};

/** Compares the last ten bars with the ten before. */
const detectOBVDivergence = (klines: Kline[], obvValues: number[]): 'bullish' | 'bearish' | 'none' => {
    if (klines.length < 20 || obvValues.length < 20) return 'none';

    const recentKlines = klines.slice(-20);
    const recentOBV = obvValues.slice(-20);

    const firstHalfPriceAvg = recentKlines.slice(0, 10).reduce((a, b) => a + b.close, 0) / 10;
    const secondHalfPriceAvg = recentKlines.slice(-10).reduce((a, b) => a + b.close, 0) / 10;
    const priceTrend = secondHalfPriceAvg > firstHalfPriceAvg ? 'up' : 'down';

    const firstHalfOBVAvg = recentOBV.slice(0, 10).reduce((a, b) => a + b, 0) / 10;
    const secondHalfOBVAvg = recentOBV.slice(-10).reduce((a, b) => a + b, 0) / 10;
    const obvTrend = secondHalfOBVAvg > firstHalfOBVAvg ? 'up' : 'down';

    if (priceTrend === 'down' && obvTrend === 'up') return 'bullish';
    if (priceTrend === 'up' && obvTrend === 'down') return 'bearish';

    return 'none';
};

/** 0 when the candles don't say who bought. Never guessed from their shape. */
const calculateCVD = (klines: Kline[]): number => deltaSeries(klines)?.cvd ?? 0;

/** Same bins and levels as the volume_profile tool and the chart's profile. */
const calculateVolumeProfile = (klines: Kline[]): {
    poc: number;
    valueAreaHigh: number;
    valueAreaLow: number;
    shape: 'single_cluster' | 'bimodal' | 'flat';
    valueAreaSpan: number;
} => {
    if (klines.length === 0) return { poc: 0, valueAreaHigh: 0, valueAreaLow: 0, shape: 'flat', valueAreaSpan: 0 };
    const grid = profileGrid(klines, DEFAULT_PROFILE_BINS);
    if (!grid) {
        // Every candle at one price, or no volume: that price is the only level.
        const only = klines[klines.length - 1].close;
        return { poc: only, valueAreaHigh: only, valueAreaLow: only, shape: 'single_cluster', valueAreaSpan: 0 };
    }
    const { vols, binCount, pocIdx, lo, hi, totalVolume } = grid;

    // The average covers empty bins too. Otherwise two occupied bins would average to their own peak.
    const maxVolume = vols[pocIdx];
    const avgBinVolume = totalVolume / binCount;
    const clusterMinDist = Math.round(binCount * 0.2);
    let secondPeak = 0;
    vols.forEach((vol, bin) => {
        if (Math.abs(bin - pocIdx) >= clusterMinDist && vol > secondPeak) secondPeak = vol;
    });
    const pocRatio = maxVolume / (avgBinVolume || 1);
    // 'flat' is checked first: an even profile repeats its maximum and would pass for two peaks.
    const shape: 'single_cluster' | 'bimodal' | 'flat' =
        pocRatio < 1.8 ? 'flat' :
            secondPeak >= maxVolume * 0.6 ? 'bimodal' : 'single_cluster';

    return {
        ...gridLevels(grid),
        shape,
        valueAreaSpan: (hi - lo + 1) / binCount,
    };
};

export const calculateAdvancedVolume = (klines: Kline[]): AdvancedVolumeAnalysis => {
    const volumes = klines.map(k => k.volume);
    const currentVolume = volumes[volumes.length - 1] || 0;
    const avgVolume = volumes.length === 0 ? 0 : volumes.slice(-20).reduce((a, b) => a + b, 0) / Math.min(20, volumes.length);
    const currentPrice = klines[klines.length - 1]?.close || 0;

    const relativeVolume = avgVolume > 0 ? currentVolume / avgVolume : 1;
    const trend: 'high' | 'low' | 'normal' = relativeVolume > 1.5 ? 'high' : relativeVolume < 0.5 ? 'low' : 'normal';

    const obvValues = calculateOBVValues(klines);
    const obv = obvValues[obvValues.length - 1] || 0;
    const obvRecent = obvValues.slice(-10);
    // The sum can be negative, where "5% above the first value" would point the wrong way. So compare the change.
    const obvFirst = obvRecent[0] ?? 0;
    const obvLast = obvRecent[obvRecent.length - 1] ?? 0;
    const obvDelta = obvLast - obvFirst;
    const obvDeadband = Math.max(Math.abs(obvFirst), Math.abs(obvLast)) * 0.05;
    const obvTrend: 'rising' | 'falling' | 'flat' =
        obvDeadband > 0 && obvDelta > obvDeadband ? 'rising' :
            obvDeadband > 0 && obvDelta < -obvDeadband ? 'falling' : 'flat';
    const obvDivergence = detectOBVDivergence(klines, obvValues);

    const cvd = calculateCVD(klines);
    const recentCVD = calculateCVD(klines.slice(-20));
    const cvdTrend: 'buyers_control' | 'sellers_control' | 'balanced' =
        recentCVD > 0 ? 'buyers_control' : recentCVD < 0 ? 'sellers_control' : 'balanced';

    const vp = calculateVolumeProfile(klines);
    const priceVsPOC: 'above' | 'at' | 'below' =
        currentPrice > vp.poc * 1.005 ? 'above' :
            currentPrice < vp.poc * 0.995 ? 'below' : 'at';

    let biasScore = 0;
    if (obvTrend === 'rising') biasScore += 1;
    if (obvTrend === 'falling') biasScore -= 1;
    if (cvdTrend === 'buyers_control') biasScore += 1;
    if (cvdTrend === 'sellers_control') biasScore -= 1;
    if (priceVsPOC === 'above') biasScore += 0.5;
    if (priceVsPOC === 'below') biasScore -= 0.5;

    const volumeWeightedBias: 'bullish' | 'bearish' | 'neutral' =
        biasScore >= 1.5 ? 'bullish' : biasScore <= -1.5 ? 'bearish' : 'neutral';

    return {
        current: Math.round(currentVolume * 100) / 100,
        average: Math.round(avgVolume * 100) / 100,
        trend,
        relativeVolume: Math.round(relativeVolume * 100) / 100,
        obv: Math.round(obv),
        obvTrend,
        obvDivergence,
        cvd: Math.round(cvd),
        cvdTrend,
        volumeProfile: {
            poc: vp.poc,
            valueAreaHigh: vp.valueAreaHigh,
            valueAreaLow: vp.valueAreaLow,
            priceVsPOC,
            shape: vp.shape,
            valueAreaSpan: Math.round(vp.valueAreaSpan * 100) / 100,
            valueAreaPosition: currentPrice > vp.valueAreaHigh ? 'above' :
                currentPrice < vp.valueAreaLow ? 'below' : 'inside'
        },
        volumeWeightedBias
    };
};
