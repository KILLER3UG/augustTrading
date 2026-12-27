/** Price levels: daily pivots and the last turning points. */
import type { Kline } from '../MarketDataService';
import { rounded } from './series';

const MS_PER_DAY = 86_400_000;

/** A candle time in milliseconds. Some feeds send seconds. NaN when it can't be used. */
export const toMs = (t: number): number =>
    !Number.isFinite(t) || t <= 0 ? NaN : t < 1e12 ? t * 1000 : t;

/** The UTC day a candle belongs to, as a number of days. NaN when its time can't be used. */
export const utcDayIndex = (k: Kline): number => {
    const ms = toMs(k.time);
    return Number.isNaN(ms) ? NaN : Math.floor(ms / MS_PER_DAY);
};

export const hasUsableTimes = (bars: readonly Kline[]): boolean =>
    bars.length > 0 && bars.every(k => !Number.isNaN(utcDayIndex(k)));

/** 'daily' levels come from the last full UTC day. 'tf-relative' levels come from all closed bars, because the
 *  candles don't reach back a day, and must not be read as daily. */
export type PivotScope = 'daily' | 'tf-relative';

/** The high, low and close that pivot levels are built from. The newest bar is still forming, so its day never
 *  counts. */
export const pivotSession = (bars: readonly Kline[]): { high: number; low: number; close: number; scope: PivotScope } | null => {
    if (bars.length === 0) return null;
    const aggregate = (set: readonly Kline[]) => {
        let high = -Infinity;
        let low = Infinity;
        for (const b of set) { if (b.high > high) high = b.high; if (b.low < low) low = b.low; }
        return { high, low, close: set[set.length - 1].close };
    };
    const lastDay = hasUsableTimes(bars) ? utcDayIndex(bars[bars.length - 1]) : NaN;
    if (!Number.isNaN(lastDay)) {
        let target = -Infinity;
        for (const b of bars) { const d = utcDayIndex(b); if (d < lastDay && d > target) target = d; }
        if (Number.isFinite(target)) return { ...aggregate(bars.filter(k => utcDayIndex(k) === target)), scope: 'daily' };
    }
    const completed = bars.length > 1 ? bars.slice(0, -1) : bars;
    return { ...aggregate(completed), scope: 'tf-relative' };
};

export interface PivotResult { pp: number; r1: number; r2: number; r3: number; s1: number; s2: number; s3: number; scope: PivotScope }

/** Classic floor pivots, not rounded. */
export const classicPivotLevels = (s: { high: number; low: number; close: number }): Omit<PivotResult, 'scope'> => {
    const pp = (s.high + s.low + s.close) / 3;
    const range = s.high - s.low;
    return {
        pp,
        r1: 2 * pp - s.low,
        r2: pp + range,
        r3: s.high + 2 * (pp - s.low),
        s1: 2 * pp - s.high,
        s2: pp - range,
        s3: s.low - 2 * (s.high - pp),
    };
};

/** Classic floor pivots, rounded to four decimals. */
export const pivotPoints = (bars: readonly Kline[]): PivotResult => {
    const session = pivotSession(bars);
    if (!session) return { pp: 0, r1: 0, r2: 0, r3: 0, s1: 0, s2: 0, s3: 0, scope: 'tf-relative' };
    const l = classicPivotLevels(session);
    return {
        pp: rounded(l.pp), r1: rounded(l.r1), r2: rounded(l.r2), r3: rounded(l.r3),
        s1: rounded(l.s1), s2: rounded(l.s2), s3: rounded(l.s3), scope: session.scope,
    };
};

/** The last turn of at least `deviation` percent. `confirmed` is false when the price never turned that far. */
export const zigzag = (bars: readonly Kline[], deviation = 5): { point: { index: number; price: number }; label: 'high' | 'low'; confirmed: boolean } => {
    if (bars.length < 3) return { point: { index: bars.length - 1, price: 0 }, label: 'high', confirmed: false };
    const closes = bars.map(b => b.close);
    let lastIndex = 0;
    let lastPrice = closes[0];
    let label: 'high' | 'low' = 'high';
    for (let i = 1; i < closes.length; i++) {
        const move = ((closes[i] - lastPrice) / lastPrice) * 100;
        if (label === 'high' && move <= -deviation) {
            lastIndex = i - 1;
            lastPrice = closes[lastIndex];
            label = 'low';
        } else if (label === 'low' && move >= deviation) {
            lastIndex = i - 1;
            lastPrice = closes[lastIndex];
            label = 'high';
        }
    }
    return { point: { index: lastIndex, price: rounded(lastPrice) }, label, confirmed: lastIndex > 0 || label === 'low' };
};

/** The nearest bar whose high or low beats the bars on both sides. A high is 'bearish', a low 'bullish'. */
export const williamsFractal = (bars: readonly Kline[], lookback = 60): { type: 'bullish' | 'bearish' | 'none'; index: number } => {
    const n = Math.min(5, Math.floor(bars.length / 2));
    for (let i = bars.length - 2; i >= Math.max(n, bars.length - lookback); i--) {
        if (i + n >= bars.length) continue;
        let isHigh = true;
        let isLow = true;
        for (let j = i - n; j <= i + n; j++) {
            if (bars[j].high >= bars[i].high && j !== i) isHigh = false;
            if (bars[j].low <= bars[i].low && j !== i) isLow = false;
        }
        if (isHigh && !isLow) return { type: 'bearish', index: i };
        if (isLow && !isHigh) return { type: 'bullish', index: i };
    }
    return { type: 'none', index: bars.length - 1 };
};
