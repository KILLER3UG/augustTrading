/** Channels and stop lines around the price. */
import type { Kline } from '../MarketDataService';
import { type TaSource, atrOfBars, isNum, last, resolveSource, rounded, smoothedOf } from './series';

export interface ChannelResult { upper: number; lower: number; middle: number }

/** The highest high and lowest low of the last bars. */
export const donchian = (bars: readonly Kline[], period = 20): ChannelResult => {
    if (bars.length < period) return { upper: 0, lower: 0, middle: 0 };
    const win = bars.slice(-period);
    const upper = Math.max(...win.map(b => b.high));
    const lower = Math.min(...win.map(b => b.low));
    return { upper: rounded(upper), lower: rounded(lower), middle: rounded((upper + lower) / 2) };
};

/** A stop line that follows the trend at a distance of a few ATR and flips when the close crosses it. */
export const superTrend = (bars: readonly Kline[], period = 10, multiplier = 3): { line: number; direction: 'up' | 'down' } => {
    if (bars.length < period + 1) return { line: 0, direction: 'up' };
    const atr = atrOfBars(bars, period);
    const hl2 = bars.map(b => (b.high + b.low) / 2);
    let upper = Infinity;
    let lower = -Infinity;
    let dir: 'up' | 'down' = 'up';
    let line = hl2[0];
    for (let i = 0; i < bars.length; i++) {
        const a = atr[i];
        if (!isNum(a)) { line = hl2[i]; continue; }
        const basicUpper = hl2[i] + multiplier * a;
        const basicLower = hl2[i] - multiplier * a;
        // While its trend holds, a band only moves closer to the price.
        upper = dir === 'down' ? Math.min(upper, basicUpper) : basicUpper;
        lower = dir === 'up' ? Math.max(lower, basicLower) : basicLower;
        const close = bars[i].close;
        if (close > upper) dir = 'up';
        else if (close < lower) dir = 'down';
        line = dir === 'up' ? lower : upper;
    }
    return { line: rounded(line), direction: dir };
};

/** Exit prices a distance of ATR inside the recent range: `shortStop` for a short, `longStop` for a long. */
export const chandeKrollStop = (bars: readonly Kline[], period = 10, multiplier = 1, stopPeriod = 9): { shortStop: number; longStop: number } => {
    const atr = atrOfBars(bars, period);
    const first = bars.length - stopPeriod;
    if (first < 0 || !isNum(atr[first])) return { shortStop: 0, longStop: 0 };
    let shortStop = -Infinity;
    let longStop = Infinity;
    for (let i = first; i < bars.length; i++) {
        const win = bars.slice(Math.max(0, i - period + 1), i + 1);
        shortStop = Math.max(shortStop, Math.max(...win.map(b => b.high)) - multiplier * atr[i]);
        longStop = Math.min(longStop, Math.min(...win.map(b => b.low)) + multiplier * atr[i]);
    }
    return { shortStop: rounded(shortStop), longStop: rounded(longStop) };
};

/** Three smoothed averages read a few bars back. `jawLeading` is true when they are stacked for an uptrend. */
export const alligator = (bars: readonly Kline[], source: TaSource = 'hl2'): { jaw: number; teeth: number; lips: number; jawLeading: boolean } => {
    const v = resolveSource(bars, source);
    const line = (period: number, back: number): number =>
        rounded(last(smoothedOf(v.slice(0, Math.max(0, v.length - back)), period), 0));
    const jaw = line(13, 8);
    const teeth = line(8, 5);
    const lips = line(5, 3);
    return { jaw, teeth, lips, jawLeading: lips > teeth && teeth > jaw };
};
