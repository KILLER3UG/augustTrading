/** Channels and stop lines around the price. */
import type { Kline } from '../MarketDataService';
import { type TaSource, atrOfBars, isNum, last, lastFinite, resolveSource, rounded, smaOf } from './series';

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

/** The wider of two high-low channels, plus the larger of their ATRs. */
export const chandeKrollStop = (bars: readonly Kline[], period = 10, multiplier = 1, periodK = 10): { upper: number; lower: number } => {
    const long = donchian(bars, periodK);
    const short = donchian(bars, period);
    if (long.upper === 0 || short.upper === 0) return { upper: 0, lower: 0 };
    const atrLong = lastFinite(atrOfBars(bars, periodK), 0);
    const atrShort = lastFinite(atrOfBars(bars, period), 0);
    return {
        upper: rounded(Math.max(long.upper, short.upper) + Math.max(atrLong, atrShort) * multiplier),
        lower: rounded(Math.min(long.lower, short.lower) - Math.max(atrLong, atrShort) * multiplier),
    };
};

/** Three averages read a few bars back. `jawLeading` is true when they are stacked for an uptrend. */
export const alligator = (bars: readonly Kline[], source: TaSource = 'hlc3'): { jaw: number; teeth: number; lips: number; jawLeading: boolean } => {
    const v = resolveSource(bars, source);
    const sm = (p: number, off: number): number => {
        const slice = v.slice(0, Math.max(0, v.length - off));
        const s = last(smaOf(slice, p), 0);
        return rounded(s);
    };
    const jaw = sm(13, 8);
    const teeth = sm(8, 5);
    const lips = sm(5, 3);
    return { jaw, teeth, lips, jawLeading: lips > teeth && teeth > jaw };
};
