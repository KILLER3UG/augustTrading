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

/** The last high or low that the closes turned away from by at least `deviation` percent. `confirmed` is false when
 *  there is none. The first candle never counts, since what came before it is unknown. */
export const zigzag = (bars: readonly Kline[], deviation = 5): { point: { index: number; price: number }; label: 'high' | 'low'; confirmed: boolean } => {
    if (bars.length < 3) return { point: { index: bars.length - 1, price: 0 }, label: 'high', confirmed: false };
    const closes = bars.map(b => b.close);
    let index = 0;
    let label: 'high' | 'low' = 'high';
    let trend: 'up' | 'down' | null = null;
    let top = 0;
    let bottom = 0;
    for (let i = 1; i < closes.length; i++) {
        if (closes[i] >= closes[top]) top = i;
        if (closes[i] <= closes[bottom]) bottom = i;
        if (trend !== 'down' && (1 - closes[i] / closes[top]) * 100 >= deviation) {
            [index, label, trend, bottom] = [top, 'high', 'down', i];
        } else if (trend !== 'up' && (closes[i] / closes[bottom] - 1) * 100 >= deviation) {
            [index, label, trend, top] = [bottom, 'low', 'up', i];
        }
    }
    return { point: { index, price: rounded(closes[index]) }, label, confirmed: index > 0 };
};

/** The nearest bar whose high or low beats the two bars on each side. A high is 'bearish', a low 'bullish'. */
export const williamsFractal = (bars: readonly Kline[], lookback = 60): { type: 'bullish' | 'bearish' | 'none'; index: number } => {
    const side = 2;
    for (let i = bars.length - 1 - side; i >= Math.max(side, bars.length - lookback); i--) {
        const around = [...bars.slice(i - side, i), ...bars.slice(i + 1, i + 1 + side)];
        const isHigh = around.every(b => b.high < bars[i].high);
        const isLow = around.every(b => b.low > bars[i].low);
        if (isHigh && !isLow) return { type: 'bearish', index: i };
        if (isLow && !isHigh) return { type: 'bullish', index: i };
    }
    return { type: 'none', index: bars.length - 1 };
};
