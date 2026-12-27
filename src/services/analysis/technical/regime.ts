/** Is the market trending, ranging or squeezed? Read from ADX and ATR. */
import { adxRead } from '../../market/regimeCore';
import { atrSeries } from '../../trade/chartIndicators';
import type { Kline } from '../MarketDataService';
import type { MarketRegime, RegimeAnalysis } from './types';

/** Same arithmetic as `get_regime`. Null with too few candles. */
export const calculateADX = (klines: Kline[], period: number = 14): {
    adx: number | null; plusDI: number | null; minusDI: number | null; unavailable?: true
} => {
    if (klines.length < period * 2) {
        return { adx: null, plusDI: null, minusDI: null, unavailable: true };
    }
    const read = adxRead(klines, period);
    if (!read) return { adx: null, plusDI: null, minusDI: null, unavailable: true };
    return {
        adx: Math.round(read.adx * 10) / 10,
        plusDI: Math.round(read.plusDI * 10) / 10,
        minusDI: Math.round(read.minusDI * 10) / 10,
    };
};

export const calculateRegime = (klines: Kline[]): RegimeAnalysis => {
    const { adx, plusDI, minusDI } = calculateADX(klines);
    if (adx === null || plusDI === null || minusDI === null) {
        return {
            regime: 'unavailable', adx: null, plusDI: null, minusDI: null,
            trendDirection: 'neutral', trendStrength: 'unavailable', tradingBias: 'avoid',
            recommendation: 'ADX unavailable - insufficient candle history; do not infer trend direction.',
            unavailable: true,
        };
    }
    const atrValues = atrSeries(klines.map(k => k.high), klines.map(k => k.low), klines.map(k => k.close), 14)
        .filter((v): v is number => v !== null);
    const currentATR = atrValues[atrValues.length - 1] || 0;
    const avgATR = atrValues.length > 0
        ? atrValues.slice(-50).reduce((a, b) => a + b, 0) / Math.min(50, atrValues.length)
        : 0;

    const trendDirection: 'bullish' | 'bearish' | 'neutral' =
        plusDI > minusDI + 5 ? 'bullish' :
            minusDI > plusDI + 5 ? 'bearish' : 'neutral';

    let trendStrength: 'strong' | 'moderate' | 'weak' | 'none';
    if (adx >= 40) trendStrength = 'strong';
    else if (adx >= 25) trendStrength = 'moderate';
    else if (adx >= 15) trendStrength = 'weak';
    else trendStrength = 'none';

    let regime: MarketRegime;
    const isVolatile = currentATR > avgATR * 1.5;
    const isCompressing = currentATR < avgATR * 0.5;

    if (isCompressing && adx < 20) {
        regime = 'compression';
    } else if (isVolatile && adx < 25) {
        regime = 'volatile_chop';
    } else if (adx >= 40) {
        // A strong ADX with no side ahead is still not a trend in either direction.
        regime = trendDirection === 'bullish' ? 'strong_trend_up' :
            trendDirection === 'bearish' ? 'strong_trend_down' : 'ranging';
    } else if (adx >= 25) {
        regime = trendDirection === 'bullish' ? 'weak_trend_up' :
            trendDirection === 'bearish' ? 'weak_trend_down' : 'ranging';
    } else {
        regime = 'ranging';
    }

    let tradingBias: 'trend_following' | 'mean_reversion' | 'avoid';
    let recommendation: string;

    if (regime === 'strong_trend_up' || regime === 'strong_trend_down') {
        tradingBias = 'trend_following';
        recommendation = `Strong ${trendDirection} trend detected (ADX: ${adx}). Look for pullbacks to enter in trend direction.`;
    } else if (regime === 'ranging') {
        tradingBias = 'mean_reversion';
        recommendation = `Range-bound market (ADX: ${adx}). Consider fading extremes or trading range boundaries.`;
    } else if (regime === 'compression') {
        tradingBias = 'avoid';
        recommendation = `Low volatility compression (ADX: ${adx}). Wait for breakout confirmation.`;
    } else if (regime === 'volatile_chop') {
        tradingBias = 'avoid';
        recommendation = `Choppy volatile conditions (ADX: ${adx}). High risk of false signals. Reduce position size or stay flat.`;
    } else {
        tradingBias = 'trend_following';
        recommendation = `Weak trend developing (ADX: ${adx}). Confirm with other indicators before entry.`;
    }

    return {
        regime,
        adx,
        plusDI,
        minusDI,
        trendDirection,
        trendStrength,
        tradingBias,
        recommendation
    };
};
