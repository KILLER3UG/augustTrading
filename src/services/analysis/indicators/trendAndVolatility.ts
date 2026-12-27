/** Trend strength and how much the price moves. */
import type { Kline } from '../MarketDataService';
import { emaOf, isNum, last, rounded, trueRange } from './series';

/** How recent the highest high and lowest low are. 100 means the newest bar, 0 means a full period ago. */
export const aroon = (bars: readonly Kline[], period = 25): { up: number; down: number; trend: 'up' | 'down' | 'flat' } => {
    if (bars.length < period + 1) return { up: 0, down: 0, trend: 'flat' };
    const win = bars.slice(-(period + 1));
    const highs = win.map(b => b.high);
    const lows = win.map(b => b.low);
    const maxH = Math.max(...highs);
    const minL = Math.min(...lows);
    const sinceHigh = highs.lastIndexOf(maxH);
    const sinceLow = lows.lastIndexOf(minL);
    const up = ((period - (highs.length - 1 - sinceHigh)) / period) * 100;
    const down = ((period - (lows.length - 1 - sinceLow)) / period) * 100;
    const trend = Math.abs(up - down) < 5 ? 'flat' : up > down ? 'up' : 'down';
    return { up: rounded(up, 2), down: rounded(down, 2), trend };
};

/** Upward movement against downward movement, each as a share of the true range. */
export const vortex = (bars: readonly Kline[], period = 14): { viPlus: number; viMinus: number; trend: 'up' | 'down' } => {
    if (bars.length < period + 1) return { viPlus: 0, viMinus: 0, trend: 'up' };
    const tr = trueRange(bars);
    let sumP = 0;
    let sumM = 0;
    let sumTr = 0;
    for (let i = bars.length - period; i < bars.length; i++) {
        sumP += Math.abs(bars[i].high - bars[i - 1].low);
        sumM += Math.abs(bars[i].low - bars[i - 1].high);
        sumTr += tr[i];
    }
    const vp = sumTr === 0 ? 0 : sumP / sumTr;
    const vm = sumTr === 0 ? 0 : sumM / sumTr;
    return { viPlus: rounded(vp, 4), viMinus: rounded(vm, 4), trend: vp >= vm ? 'up' : 'down' };
};

/** How widely the returns spread, in percent, scaled to a year unless `annualize` is false. */
export const historicalVolatility = (bars: readonly Kline[], period = 20, annualize = true, periodsPerYear = 365): number => {
    if (bars.length < period + 1) return 0;
    const rets: number[] = [];
    for (let i = bars.length - period; i < bars.length; i++) {
        if (bars[i - 1].close > 0) rets.push(Math.log(bars[i].close / bars[i - 1].close));
    }
    if (rets.length < 2) return 0;
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
    return rounded((annualize ? sd * Math.sqrt(periodsPerYear) : sd) * 100, 3);
};

/** Percent change in the average bar height. */
export const chaikinVolatility = (bars: readonly Kline[], period = 10, rocPeriod = 10): number => {
    if (bars.length < period + rocPeriod + 1) return 0;
    const range = bars.map(b => b.high - b.low);
    const ema = emaOf(range, period);
    const now = last(ema, 0);
    const then = ema[ema.length - rocPeriod - 1];
    if (!isNum(then) || then === 0) return 0;
    return rounded(((now - then) / then) * 100, 3);
};

/** Widening and narrowing of the bars, summed over `sumPeriod`. It sits near 25 and rises when they widen. */
export const massIndex = (bars: readonly Kline[], period = 9, sumPeriod = 25): number => {
    if (bars.length < 2 * (period - 1) + sumPeriod) return 0;
    const once = emaOf(bars.map(b => b.high - b.low), period);
    const twice = emaOf(once, period);
    const ratios = once.map((x, i) => (twice[i] === 0 ? 1 : x / twice[i]));
    return rounded(ratios.slice(-sumPeriod).reduce((a, b) => a + b, 0), 4);
};

/** How deep and how long the closes stayed below the highest close of the last `period` bars. */
export const ulcerIndex = (bars: readonly Kline[], period = 14): number => {
    if (bars.length < period + 1) return 0;
    const closes = bars.map(b => b.close);
    let sum = 0;
    for (let i = closes.length - period; i < closes.length; i++) {
        const high = Math.max(...closes.slice(Math.max(0, i - period + 1), i + 1));
        if (high > 0) sum += (((closes[i] - high) / high) * 100) ** 2;
    }
    return rounded(Math.sqrt(sum / period), 4);
};

/** Above 61.8 the market goes sideways, below 38.2 it trends. */
export const choppinessIndex = (bars: readonly Kline[], period = 14): { value: number; regime: 'trending' | 'choppy' | 'neutral' } => {
    if (bars.length < period + 1) return { value: 0, regime: 'neutral' };
    const tr = trueRange(bars);
    const sumTR = tr.slice(-period).reduce((a, b) => a + b, 0);
    const hh = Math.max(...bars.slice(-period).map(b => b.high));
    const ll = Math.min(...bars.slice(-period).map(b => b.low));
    const range = hh - ll;
    if (sumTR === 0 || range === 0) return { value: 0, regime: 'neutral' };
    const value = 100 * Math.log10(sumTR / range) / Math.log10(period);
    const regime = value > 61.8 ? 'choppy' : value < 38.2 ? 'trending' : 'neutral';
    return { value: rounded(value, 2), regime };
};
