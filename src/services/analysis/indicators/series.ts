/** Averages, deviation, ATR and RSI in the shape the indicators read: one value per bar, NaN while there are too few. */
import type { Kline } from '../MarketDataService';
import { atrSeries, emaFromSeries, nanSeries, rsiSeries, smaSeries, stdevSeries, trueRangeSeries } from '../../trade/chartIndicators';

export type TaSource = 'close' | 'open' | 'high' | 'low' | 'hl2' | 'hlc3' | 'ohlc4' | 'hlcc4';

/** One price per bar. */
export const resolveSource = (bars: readonly Kline[], source: TaSource = 'close'): number[] => {
    switch (source) {
        case 'open': return bars.map(b => b.open);
        case 'high': return bars.map(b => b.high);
        case 'low': return bars.map(b => b.low);
        case 'hl2': return bars.map(b => (b.high + b.low) / 2);
        case 'hlc3': return bars.map(b => (b.high + b.low + b.close) / 3);
        case 'ohlc4': return bars.map(b => (b.open + b.high + b.low + b.close) / 4);
        case 'hlcc4': return bars.map(b => (b.high + b.low + b.close + b.close) / 4);
        case 'close':
        default: return bars.map(b => b.close);
    }
};

export const isNum = (n: number): boolean => Number.isFinite(n);
export const last = <T>(arr: T[], fallback: T): T => (arr.length > 0 ? arr[arr.length - 1] : fallback);

/** The last real number, or `fallback` when there is none yet. */
export const lastFinite = (arr: readonly number[], fallback: number): number => {
    for (let i = arr.length - 1; i >= 0; i -= 1) if (Number.isFinite(arr[i])) return arr[i];
    return fallback;
};

/** 0 for anything that isn't a real number, so no study hands out NaN. */
export const rounded = (n: number, dp = 4): number => (isNum(n) ? Math.round(n * 10 ** dp) / 10 ** dp : 0);

/** Same numbers as the chart's average, NaN until there are enough bars. */
export const smaOf = (values: number[], period: number): number[] =>
    nanSeries(smaSeries(values, period));

/** Same numbers as the chart's EMA, NaN until there are enough bars. */
export const emaOf = (values: number[], period: number): number[] =>
    emaFromSeries(values.map(v => (Number.isFinite(v) ? v : null)), period).map(v => (v === null ? NaN : v));

/** Wilder's slow average: each value counts for one part in `period`. NaN until there are enough values. */
export const smoothedOf = (values: number[], period: number): number[] => {
    const out: number[] = values.map(() => NaN);
    if (values.length < period) return out;
    let avg = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
    out[period - 1] = avg;
    for (let i = period; i < values.length; i++) {
        avg += (values[i] - avg) / period;
        out[i] = avg;
    }
    return out;
};

/** Average of the last `period` values, the newest counting most. 0 when it can't be worked out. */
export const wmaOf = (values: number[], period: number): number => {
    if (values.length < period || period < 1) return 0;
    let s = 0;
    for (let i = 0; i < period; i++) {
        const v = values[values.length - period + i];
        if (!isNum(v)) return 0;
        s += v * (i + 1);
    }
    return s / ((period * (period + 1)) / 2);
};

/** The deviation the chart's Bollinger bands use, NaN until there are enough bars. */
export const stddevOf = (values: number[], period: number): number[] =>
    nanSeries(stdevSeries(values, period));

/** The chart's ATR, NaN until there are enough bars. */
export const atrOfBars = (bars: readonly Kline[], period: number): number[] =>
    nanSeries(atrSeries(bars.map(b => b.high), bars.map(b => b.low), bars.map(b => b.close), period));

export const rsiOf = (values: number[], period: number): number[] =>
    nanSeries(rsiSeries(values, period));

export const typicalPrice = (bars: readonly Kline[]): number[] => bars.map(b => (b.high + b.low + b.close) / 3);

export const trueRange = (bars: readonly Kline[]): number[] =>
    trueRangeSeries(bars.map(b => b.high), bars.map(b => b.low), bars.map(b => b.close));
