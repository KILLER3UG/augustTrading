/**
 * Where a sloped line is at a candle. Lines are worked out by candle number, as the chart does, and on a logarithmic
 * scale with logarithms, so they match the picture.
 */

import type { DrawPoint } from './types';

export type PriceScaleMode = 'normal' | 'logarithmic';

export interface EvalCandle {
    /** Opening time in unix seconds. */
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
}

/**
 * The candle number of a time. Between two candles it is a fraction, before the first one it is negative, and after the
 * last one it goes on in steps of one candle.
 */
export const timeToLogicalIndex = (
    t: number,
    candles: ReadonlyArray<Pick<EvalCandle, 'time'>>,
    barSeconds: number,
): number | null => {
    const step = Number.isFinite(barSeconds) && barSeconds > 0 ? barSeconds : 60;
    const n = candles.length;
    if (n === 0) return t / step;
    const first = candles[0].time;
    const last = candles[n - 1].time;
    if (t < first) return (t - first) / step;
    if (t > last) return (n - 1) + (t - last) / step;
    if (n === 1) return 0;
    // The last candle that opened at or before `t`.
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (candles[mid].time <= t) lo = mid;
        else hi = mid - 1;
    }
    if (candles[lo].time === t || lo === n - 1) return lo;
    const t0 = candles[lo].time;
    const t1 = candles[lo + 1].time;
    const span = t1 - t0;
    return span > 0 ? lo + (t - t0) / span : lo;
};

/** The price at the part `u` of the way from `p1` to `p2`. */
export const interpolateScalePrice = (
    p1: number,
    p2: number,
    u: number,
    scaleMode: PriceScaleMode,
): number | null => {
    if (!Number.isFinite(p1) || !Number.isFinite(p2) || !Number.isFinite(u)) return null;
    const out = scaleMode === 'logarithmic' && p1 > 0 && p2 > 0
        ? Math.exp(Math.log(p1) + (Math.log(p2) - Math.log(p1)) * u)
        : p1 + (p2 - p1) * u;
    return Number.isFinite(out) ? out : null;
};

/** The price of the line through `a` and `b` at a candle number. Null when both points are on one candle. */
export const projectDiagonalPrice = (
    a: DrawPoint,
    b: DrawPoint,
    targetLogicalIndex: number,
    candles: ReadonlyArray<Pick<EvalCandle, 'time'>>,
    barSeconds: number,
    scaleMode: PriceScaleMode = 'normal',
): number | null => {
    const idxA = timeToLogicalIndex(a.t, candles, barSeconds);
    const idxB = timeToLogicalIndex(b.t, candles, barSeconds);
    if (idxA === null || idxB === null) return null;
    const dx = idxB - idxA;
    if (Math.abs(dx) < 1e-9) return null;
    const u = (targetLogicalIndex - idxA) / dx;
    return interpolateScalePrice(a.p, b.p, u, scaleMode);
};
