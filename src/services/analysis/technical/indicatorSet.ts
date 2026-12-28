/** The standard indicators for one timeframe, worked out once per set of candles. */
import { Stochastic } from 'technicalindicators';
import { atrSeries, bollingerSeries, emaSeries, lastOf, macdSeries, rsiSeries, smaSeries } from '../../trade/chartIndicators';
import type { Kline } from '../MarketDataService';
import { roundPrice } from './roundPrice';
import type { TechnicalIndicators } from './types';

/** The app stays open for days across many symbols, so the oldest sets are dropped. */
const INDICATOR_CACHE_MAX = 24;

const indicatorCache = new Map<string, TechnicalIndicators>();

/** Covers every candle, because an exchange can correct an older one. */
const indicatorFingerprint = (klines: Kline[]): string => {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (const k of klines) {
        h1 = Math.imul(h1 ^ (k.close * 1000 | 0), 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (k.high * 1000 | 0) ^ Math.imul(k.low * 1000 | 0, 31) ^ (k.volume * 10 | 0), 0x85ebca6b) >>> 0;
    }
    return `${klines.length}:${klines[0]?.time ?? 0}:${klines[klines.length - 1]?.time ?? 0}:${h1.toString(36)}:${h2.toString(36)}`;
};

export const clearIndicatorCache = (): void => {
    indicatorCache.clear();
};

/** Uses the chart's own indicator code, so the AI reads the numbers the trader sees. Only the stochastic comes from
 *  the library, because the chart has none. */
const computeIndicators = (klines: Kline[]): TechnicalIndicators => {
    const closes = klines.map(k => k.close);
    const highs = klines.map(k => k.high);
    const lows = klines.map(k => k.low);
    const volumes = klines.map(k => k.volume);
    const currentPrice = closes[closes.length - 1];
    const currentVolume = volumes[volumes.length - 1];

    const n = closes.length;
    const lastOr = (series: (number | null)[], fallback: number): number => {
        const v = lastOf(series);
        return v !== null && Number.isFinite(v) ? v : fallback;
    };
    const rsi6 = lastOr(rsiSeries(closes, 6), 50);
    const rsi12 = lastOr(rsiSeries(closes, 12), 50);
    const rsi14 = lastOr(rsiSeries(closes, 14), 50);
    const rsi24 = lastOr(rsiSeries(closes, 24), 50);
    const rsiTrend = rsi14 > 70 ? 'overbought' : rsi14 < 30 ? 'oversold' : 'neutral';

    const macdSet = macdSeries(closes, 12, 26, 9);
    const lastMacd = {
        MACD: macdSet.macd[n - 1] ?? 0,
        signal: macdSet.signal[n - 1] ?? 0,
        histogram: macdSet.histogram[n - 1] ?? 0,
    };
    const prevMacd = { histogram: (n >= 2 ? macdSet.histogram[n - 2] : null) ?? 0 };
    const macdTrend = (lastMacd.histogram || 0) > 0
        ? ((lastMacd.histogram || 0) > (prevMacd.histogram || 0) ? 'bullish' : 'neutral')
        : ((lastMacd.histogram || 0) < (prevMacd.histogram || 0) ? 'bearish' : 'neutral');

    const ema5: number = lastOr(emaSeries(closes, 5), currentPrice);
    const ema9: number = lastOr(emaSeries(closes, 9), currentPrice);
    const ema13: number = lastOr(emaSeries(closes, 13), currentPrice);
    const ema20: number = lastOr(emaSeries(closes, 20), currentPrice);
    const ema21: number = lastOr(emaSeries(closes, 21), currentPrice);
    const ema50: number = lastOr(emaSeries(closes, 50), currentPrice);
    const ema200: number = lastOr(emaSeries(closes, 200), currentPrice);

    const ma5: number = lastOr(smaSeries(closes, 5), currentPrice);
    const ma10: number = lastOr(smaSeries(closes, 10), currentPrice);
    const ma20: number = lastOr(smaSeries(closes, 20), currentPrice);
    const ma30: number = lastOr(smaSeries(closes, 30), currentPrice);
    const ma50: number = lastOr(smaSeries(closes, 50), currentPrice);
    const ma60: number = lastOr(smaSeries(closes, 60), currentPrice);
    const ma200: number = lastOr(smaSeries(closes, 200), currentPrice);

    const bands = bollingerSeries(closes, 20, 2);
    const lastBB = bands.mid[n - 1] !== null && bands.mid[n - 1] !== undefined
        ? { upper: bands.upper[n - 1] as number, middle: bands.mid[n - 1] as number, lower: bands.lower[n - 1] as number }
        : { upper: currentPrice, middle: currentPrice, lower: currentPrice };
    const bandwidth = lastBB.middle > 0 ? ((lastBB.upper - lastBB.lower) / lastBB.middle) * 100 : 0;
    const percentB = lastBB.upper !== lastBB.lower
        ? ((currentPrice - lastBB.lower) / (lastBB.upper - lastBB.lower)) * 100
        : 50;

    const stochValues = Stochastic.calculate({
        high: highs,
        low: lows,
        close: closes,
        period: 14,
        signalPeriod: 3
    });
    const lastStoch = stochValues[stochValues.length - 1] || { k: 50, d: 50 };
    // 0 is a real reading (fully oversold), so only a missing value falls back to 50.
    const stochK = lastStoch.k ?? 50;
    const stochD = lastStoch.d ?? 50;
    const stochJ = 3 * stochK - 2 * stochD;

    // With no candles this must be 0, not NaN, which would reach the AI.
    const avgVolume = volumes.length === 0 ? 0 : volumes.slice(-20).reduce((a, b) => a + b, 0) / Math.min(20, volumes.length);
    const volumeTrend = currentVolume > avgVolume * 1.5 ? 'high'
        : currentVolume < avgVolume * 0.5 ? 'low'
            : 'normal';

    const atr = lastOr(atrSeries(highs, lows, closes, 14), 0);
    const atrPercent = currentPrice > 0 ? (atr / currentPrice) * 100 : 0;

    const positions: string[] = [];
    if (currentPrice > ema21) positions.push('Above EMA21');
    else positions.push('Below EMA21');
    if (currentPrice > ema50) positions.push('Above EMA50');
    else positions.push('Below EMA50');
    if (currentPrice > ema200) positions.push('Above EMA200');
    else positions.push('Below EMA200');

    let trendStrength: TechnicalIndicators['trendStrength'] = 'neutral';
    const bullishSignals = [
        currentPrice > ema21,
        currentPrice > ema50,
        currentPrice > ema200,
        ema9 > ema21,
        (lastMacd.histogram || 0) > 0,
        rsi14 > 50
    ].filter(Boolean).length;

    if (bullishSignals >= 5) trendStrength = 'strong_bullish';
    else if (bullishSignals >= 4) trendStrength = 'bullish';
    else if (bullishSignals <= 1) trendStrength = 'strong_bearish';
    else if (bullishSignals <= 2) trendStrength = 'bearish';

    const round = (v: number, decimals = 2) => Math.round(v * Math.pow(10, decimals)) / Math.pow(10, decimals);

    return {
        rsi: {
            rsi6: round(rsi6, 1),
            rsi12: round(rsi12, 1),
            rsi14: round(rsi14, 1),
            rsi24: round(rsi24, 1)
        },
        rsiTrend,
        macd: {
            // MACD is in dollars. With two decimals it would read 0 on a coin at 0.012 and never count for the score.
            dif: roundPrice(lastMacd.MACD),
            dea: roundPrice(lastMacd.signal),
            histogram: roundPrice(lastMacd.histogram),
            trend: macdTrend
        },
        ema: {
            ema5: roundPrice(ema5),
            ema9: roundPrice(ema9),
            ema13: roundPrice(ema13),
            ema20: roundPrice(ema20),
            ema21: roundPrice(ema21),
            ema50: roundPrice(ema50),
            ema200: roundPrice(ema200)
        },
        sma: {
            ma5: roundPrice(ma5),
            ma10: roundPrice(ma10),
            ma20: roundPrice(ma20),
            ma30: roundPrice(ma30),
            ma50: roundPrice(ma50),
            ma60: roundPrice(ma60),
            ma200: roundPrice(ma200)
        },
        bollingerBands: {
            upper: roundPrice(lastBB.upper),
            middle: roundPrice(lastBB.middle),
            lower: roundPrice(lastBB.lower),
            bandwidth: round(bandwidth),
            percentB: round(percentB)
        },
        stochastic: {
            k: round(stochK, 1),
            d: round(stochD, 1),
            j: round(stochJ, 1)
        },
        volume: {
            current: round(currentVolume, 4),
            average: round(avgVolume, 4),
            trend: volumeTrend
        },
        atr: roundPrice(atr),
        atrPercent: round(atrPercent),
        currentPrice: roundPrice(currentPrice),
        pricePosition: positions.join(', '),
        trendStrength
    };
};

export const calculateIndicators = (klines: Kline[]): TechnicalIndicators => {
    const key = indicatorFingerprint(klines);
    const hit = indicatorCache.get(key);
    if (hit) {
        // Taken out and put back, so the first key is always the one unused for longest.
        indicatorCache.delete(key);
        indicatorCache.set(key, hit);
        return hit;
    }

    const computed = computeIndicators(klines);
    if (indicatorCache.size >= INDICATOR_CACHE_MAX) {
        const oldest = indicatorCache.keys().next();
        if (!oldest.done) indicatorCache.delete(oldest.value);
    }
    indicatorCache.set(key, computed);
    return computed;
};

/** The set as tables for the AI. */
export const generateTASummary = (
    indicators: TechnicalIndicators,
    timeframe: string
): string => {
    const trend = indicators.trendStrength.replace(/_/g, ' ');
    return [
        `**${timeframe}** — price $${indicators.currentPrice} · ${indicators.pricePosition} · ${trend}`,
        '| RSI6 | RSI12 | RSI14 | RSI24 | RSI | MACD DIF | DEA | Hist | MACD | Stoch K/D/J | ATR | ATR% | Vol |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        `| ${indicators.rsi.rsi6} | ${indicators.rsi.rsi12} | ${indicators.rsi.rsi14} | ${indicators.rsi.rsi24} | ${indicators.rsiTrend} | ${indicators.macd.dif} | ${indicators.macd.dea} | ${indicators.macd.histogram} | ${indicators.macd.trend} | ${indicators.stochastic.k}/${indicators.stochastic.d}/${indicators.stochastic.j} | ${indicators.atr} | ${indicators.atrPercent}% | ${indicators.volume.trend} |`,
        '| EMA5 | EMA9 | EMA20 | EMA50 | EMA200 | SMA20 | SMA50 | SMA200 | BB U/M/L | BW | %B |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        `| ${indicators.ema.ema5} | ${indicators.ema.ema9} | ${indicators.ema.ema20} | ${indicators.ema.ema50} | ${indicators.ema.ema200} | ${indicators.sma.ma20} | ${indicators.sma.ma50} | ${indicators.sma.ma200} | ${indicators.bollingerBands.upper}/${indicators.bollingerBands.middle}/${indicators.bollingerBands.lower} | ${indicators.bollingerBands.bandwidth}% | ${indicators.bollingerBands.percentB}% |`,
    ].join('\n');
};
