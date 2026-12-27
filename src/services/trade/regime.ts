/**
 * The small labels for the market's direction above the chat: Bullish or Bearish when EMA9/21 and RSI(14) agree, else
 * Neutral. Another one shows the price against today's VWAP.
 */

import type { Kline } from '../analysis/MarketDataService';
import { emaSeries, rsiSeries, vwapWindowOf } from './chartIndicators';

export type BiasTone = 'bull' | 'bear' | 'neutral';

export interface BiasChip {
    /** e.g. "1D Bullish", "15m Neutral", "Above VWAP". */
    text: string;
    tone: BiasTone | 'vwap';
}

/** The moving average (EMA), as the chart computes it. */
export const ema = (values: number[], period: number): number | null => {
    const series = emaSeries(values, period);
    return series.length ? series[series.length - 1] : null;
};

/** Wilder-smoothed RSI over all provided closes (needs ≥ period+1). */
export const rsi = (closes: number[], period = 14): number | null => {
    const series = rsiSeries(closes, period);
    return series.length ? series[series.length - 1] : null;
};

/**
 * Needs EMA9 over EMA21 and RSI of 55 or more, or the reverse with 45 or less. Else, or with fewer than 30 candles,
 * Neutral.
 */
export const trendBias = (closes: number[]): BiasTone => {
    if (closes.length < 30) return 'neutral';
    const fast = ema(closes, 9);
    const slow = ema(closes, 21);
    const r = rsi(closes, 14);
    if (fast === null || slow === null || r === null) return 'neutral';
    if (fast > slow && r >= 55) return 'bull';
    if (fast < slow && r <= 45) return 'bear';
    return 'neutral';
};

/** The VWAP of one day's candles, as the chart computes it. Null without volume. */
export const sessionVwap = (dayCandles: Kline[]): number | null =>
    vwapWindowOf(dayCandles.filter(k => Number.isFinite(k.close)))?.vwap ?? null;

/**
 * The labels, the longest timeframe first. `daily` are day candles; the last one is today and says where the VWAP
 * starts. Without enough candles a label is left out.
 */
export const biasChips = (
    current: Kline[],
    currentLabel: string,
    daily: Kline[],
): BiasChip[] => {
    const word = (t: BiasTone): string => (t === 'bull' ? 'Bullish' : t === 'bear' ? 'Bearish' : 'Neutral');
    const chips: BiasChip[] = [];
    if (daily.length >= 30) {
        const t = trendBias(daily.map(k => k.close));
        chips.push({ text: `1D ${word(t)}`, tone: t });
    }
    // On the day chart both lists are the same, and the label would show twice.
    if (current.length >= 30 && currentLabel !== '1D') {
        const t = trendBias(current.map(k => k.close));
        chips.push({ text: `${currentLabel} ${word(t)}`, tone: t });
    }
    if (current.length >= 2 && daily.length > 0) {
        const today = daily[daily.length - 1];
        const todayCandles = current.filter(k => k.time >= today.time);
        const vwap = sessionVwap(todayCandles.length > 0 ? todayCandles : [today]);
        const mark = current[current.length - 1].close;
        if (vwap !== null && Number.isFinite(mark)) {
            chips.push({ text: mark >= vwap ? 'Above VWAP' : 'Below VWAP', tone: 'vwap' });
        }
    }
    return chips;
};
