/** Moving averages that react faster than a plain one. Each answers 0 when there are too few bars. */
import type { Kline } from '../MarketDataService';
import { type TaSource, emaOf, isNum, lastFinite, resolveSource, rounded } from './series';

/** EMA with its delay taken out: twice the price minus the EMA from half a period ago. It runs ahead of a steady
 *  trend by design. */
export const zlema = (bars: readonly Kline[], period = 20, source: TaSource = 'close'): number => {
    const v = resolveSource(bars, source);
    if (v.length < period) return 0;
    const ema = emaOf(v, period);
    const lag = Math.max(1, Math.round((period - 1) / 2));
    const i = v.length - 1;
    const lagged = Number.isFinite(ema[i - lag]) ? ema[i - lag] : lastFinite(ema, NaN);
    return Number.isFinite(lagged) ? rounded(2 * v[i] - lagged) : 0;
};

/** Follows the price faster when it moves mostly one way. */
export const vidya = (bars: readonly Kline[], period = 20, scalerLength = 9, source: TaSource = 'close'): number => {
    const v = resolveSource(bars, source);
    if (v.length < period + scalerLength + 1) return 0;
    const cmo = (i: number): number => {
        let up = 0;
        let down = 0;
        for (let j = i - scalerLength; j <= i; j++) {
            const d = v[j] - v[j - 1];
            if (d > 0) up += d; else down -= d;
        }
        return up + down === 0 ? 0 : Math.abs((up - down) / (up + down));
    };
    let prev = v[period];
    for (let i = period + 1; i < v.length; i++) {
        const alpha = cmo(i);
        prev = v[i] * alpha + prev * (1 - alpha);
    }
    return rounded(prev);
};

/** Arnaud Legoux average: a bell curve of weights set near the newest bars. */
export const alma = (bars: readonly Kline[], period = 9, offset = 0.85, sigma = 6): number => {
    const v = resolveSource(bars);
    if (v.length < period) return 0;
    const m = offset * (period - 1);
    const s = period / sigma;
    let sum = 0;
    let wsum = 0;
    for (let i = 0; i < period; i++) {
        const w = Math.exp(-(((i - m) ** 2) / (2 * s * s)));
        sum += v[v.length - period + i] * w;
        wsum += w;
    }
    return rounded(wsum === 0 ? 0 : sum / wsum);
};

/** Where a straight line fitted through the last bars ends. */
export const lsma = (bars: readonly Kline[], period = 20, source: TaSource = 'close'): number => {
    const v = resolveSource(bars, source);
    if (v.length < period) return 0;
    const win = v.slice(-period);
    const n = period;
    let sx = 0;
    let sy = 0;
    let sxy = 0;
    let sxx = 0;
    for (let i = 0; i < n; i++) {
        sx += i;
        sy += win[i];
        sxy += i * win[i];
        sxx += i * i;
    }
    const denom = n * sxx - sx * sx;
    if (denom === 0) return rounded(sy / n);
    const slope = (n * sxy - sx * sy) / denom;
    const intercept = (sy - slope * sx) / n;
    return rounded(intercept + slope * (n - 1));
};

/** Hull average: smooth, with little delay. */
export const hma = (bars: readonly Kline[], period = 21, source: TaSource = 'close'): number => {
    const v = resolveSource(bars, source);
    const half = Math.max(1, Math.round(period / 2));
    const sqrtP = Math.max(1, Math.round(Math.sqrt(period)));
    if (v.length < period + sqrtP) return 0;
    const wmaLast = (arr: number[], p: number): number => {
        let s = 0;
        for (let i = 0; i < p; i++) {
            const value = arr[arr.length - p + i];
            if (!isNum(value)) return NaN;
            s += value * (i + 1);
        }
        return s / ((p * (p + 1)) / 2);
    };
    const raw: number[] = [];
    for (let i = v.length - sqrtP; i <= v.length; i++) {
        const slice = v.slice(0, i);
        if (slice.length < period) continue;
        raw.push(2 * wmaLast(slice, half) - wmaLast(slice, period));
    }
    const usable = raw.filter(isNum);
    return usable.length >= sqrtP ? rounded(wmaLast(usable, sqrtP)) : 0;
};

/** Double EMA, for less delay. */
export const dema = (bars: readonly Kline[], period = 20, source: TaSource = 'close'): number => {
    const v = resolveSource(bars, source);
    const e1 = lastFinite(emaOf(v, period), NaN);
    const e2 = lastFinite(emaOf(emaOf(v, period), period), NaN);
    return Number.isFinite(e1) && Number.isFinite(e2) ? rounded(2 * e1 - e2) : 0;
};

/** Triple EMA, for less delay still. */
export const tema = (bars: readonly Kline[], period = 20, source: TaSource = 'close'): number => {
    const v = resolveSource(bars, source);
    const s1 = emaOf(v, period);
    const s2 = emaOf(s1, period);
    const [e1, e2, e3] = [s1, s2, emaOf(s2, period)].map(s => lastFinite(s, NaN));
    return [e1, e2, e3].every(Number.isFinite) ? rounded(3 * e1 - 3 * e2 + e3) : 0;
};

/** Kaufman's average: fast in a clean trend, slow in noise. */
export const kama = (bars: readonly Kline[], period = 10, fast = 2, slow = 30, source: TaSource = 'close'): number => {
    const v = resolveSource(bars, source);
    if (v.length < period + 1) return 0;
    const scFast = 2 / (fast + 1);
    const scSlow = 2 / (slow + 1);
    let prev = v[period];
    for (let i = period + 1; i < v.length; i++) {
        const change = Math.abs(v[i] - v[i - period]);
        let volatility = 0;
        for (let j = i - period + 1; j <= i; j++) volatility += Math.abs(v[j] - v[j - 1]);
        const er = change === 0 ? 0 : volatility === 0 ? 1 : change / volatility;
        const sc = (er * (scFast - scSlow) + scSlow) ** 2;
        prev = prev + sc * (v[i] - prev);
    }
    return rounded(prev);
};

/** Average price weighted by volume. */
export const vwma = (bars: readonly Kline[], period = 20): number => {
    if (bars.length < period) return 0;
    let pv = 0;
    let vol = 0;
    for (let i = bars.length - period; i < bars.length; i++) {
        pv += bars[i].close * bars[i].volume;
        vol += bars[i].volume;
    }
    return rounded(vol === 0 ? 0 : pv / vol);
};
