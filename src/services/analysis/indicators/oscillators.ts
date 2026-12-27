/** Momentum gauges. Each answers 0 when there are too few bars. */
import type { Kline } from '../MarketDataService';
import { clamp } from '../../../utils/math';
import { macdSeries, nanSeries } from '../../trade/chartIndicators';
import { type TaSource, atrOfBars, emaOf, isNum, last, lastFinite, resolveSource, rounded, rsiOf, smaOf, stddevOf, wmaOf } from './series';

/** Gap between a fast and a slow EMA, as a percent of the slow one. */
export const ppo = (bars: readonly Kline[], fast = 12, slow = 26, source: TaSource = 'close'): number => {
    const v = resolveSource(bars, source);
    const f = lastFinite(emaOf(v, fast), 0);
    const s = lastFinite(emaOf(v, slow), 0);
    return rounded(s === 0 ? 0 : ((f - s) / s) * 100, 3);
};

/** Chande Momentum: gains against losses, from -100 to 100. */
export const cmo = (bars: readonly Kline[], period = 14, source: TaSource = 'close'): number => {
    const v = resolveSource(bars, source);
    if (v.length < period + 1) return 0;
    let up = 0;
    let down = 0;
    for (let i = v.length - period; i < v.length; i++) {
        const d = v[i] - v[i - 1];
        if (d > 0) up += d; else down -= d;
    }
    const sum = up + down;
    return rounded(sum === 0 ? 0 : ((up - down) / sum) * 100, 3);
};

/** Mean of a short RSI, a gain share over the last bars and the rank of the newest change. */
export const connorsRsi = (bars: readonly Kline[], rsiPeriod = 3, streakPeriod = 2, rankPeriod = 100): number => {
    const v = resolveSource(bars);
    if (v.length < rsiPeriod + streakPeriod + rankPeriod) return 0;
    const changes = v.slice(1).map((x, i) => x - v[i]);
    const win = changes.slice(-rankPeriod);
    const today = changes[changes.length - 1];
    const pctRank = win.filter(c => c < today).length / rankPeriod;
    let up = 0;
    let dn = 0;
    for (let i = v.length - streakPeriod; i < v.length; i++) {
        const d = v[i] - v[i - 1];
        if (d > 0) up += d; else dn += d;
    }
    const streak = up + dn === 0 ? 50 : (up / (up + dn)) * 100;
    const rsiVals = rsiOf(v, rsiPeriod);
    const rsi = last(rsiVals, 50);
    return rounded((pctRank + streak + rsi) / 3, 2);
};

/** Where the price sits in its recent range, smoothed. From -1 to 1. `trigger` is the value one bar earlier. */
export const fisherTransform = (bars: readonly Kline[], period = 9): { value: number; trigger: number } => {
    const v = resolveSource(bars, 'hl2');
    if (v.length < period + 1) return { value: 0, trigger: 0 };
    const fish: number[] = [];
    for (let i = 0; i < v.length; i++) {
        const start = Math.max(0, i - period + 1);
        const win = v.slice(start, i + 1);
        const hh = Math.max(...win);
        const ll = Math.min(...win);
        const range = hh - ll;
        const raw = range === 0 ? 0 : 0.66 * 2 * (((v[i] - ll) / range) - 0.5);
        const clamped = clamp(raw, -0.999, 0.999);
        const prev = fish.length ? fish[fish.length - 1] : 0;
        fish.push(0.5 * prev + 0.5 * clamped);
    }
    const f = last(fish, 0);
    const t = fish.length > 1 ? fish[fish.length - 2] : 0;
    return { value: rounded(f, 4), trigger: rounded(t, 4) };
};

/** True Strength Index: momentum smoothed twice, from -100 to 100. */
export const tsi = (bars: readonly Kline[], long = 25, short = 13, source: TaSource = 'close'): number => {
    const v = resolveSource(bars, source);
    if (v.length < long + short + 1) return 0;
    const momentum = v.map((x, i) => (i === 0 ? 0 : x - v[i - 1]));
    const d1 = emaOf(emaOf(momentum, long), short);
    const abs = emaOf(emaOf(momentum.map(Math.abs), long), short);
    const num = lastFinite(d1, 0);
    const den = lastFinite(abs, 0);
    return rounded(den === 0 ? 0 : (num / den) * 100, 3);
};

/** The close between the average low and the average high, smoothed. From -100 to 100. */
export const smi = (bars: readonly Kline[], period = 14, signalPeriod = 3): number => {
    if (bars.length < period + 1) return 0;
    const close = bars.map(b => b.close);
    const hh = smaOf(bars.map(b => b.high), period);
    const ll = smaOf(bars.map(b => b.low), period);
    const raw: number[] = [];
    for (let i = 0; i < bars.length; i++) {
        const den = hh[i] - ll[i];
        raw.push(den === 0 || !isNum(hh[i]) ? 0 : (100 * (close[i] - ll[i])) / den);
    }
    const signal = emaOf(raw, signalPeriod);
    return rounded(clamp(last(signal, 0), -100, 100), 3);
};

/** Schaff Trend Cycle: where the MACD line sits in its own recent range, from 0 to 100. */
export const schaffTrendCycle = (bars: readonly Kline[], length = 10, fast = 23, slow = 50): number => {
    const v = resolveSource(bars);
    const macdLine = nanSeries(macdSeries(v, fast, slow, 9).macd);
    const smooth = (arr: number[], p: number): number[] => {
        const hh = arr.map((_, i) => i + 1 < p ? NaN : Math.max(...arr.slice(i - p + 1, i + 1)));
        const ll = arr.map((_, i) => i + 1 < p ? NaN : Math.min(...arr.slice(i - p + 1, i + 1)));
        return arr.map((x, i) => {
            if (!isNum(hh[i]) || !isNum(ll[i])) return 0;
            const range = hh[i] - ll[i];
            return range === 0 ? 0 : clamp(100 * (x - ll[i]) / range, 0, 100);
        });
    };
    const first = smooth(smooth(macdLine, length), length);
    const second = smooth(first, length);
    return rounded(last(second, 0), 3);
};

/** Coppock Curve: two rates of change added and smoothed. */
export const coppock = (bars: readonly Kline[], roc1 = 14, roc2 = 11, wmaPeriod = 10): number => {
    const v = resolveSource(bars);
    if (v.length < roc1 + roc2 + 1) return 0;
    const roc = (p: number): number[] => v.map((x, i) => (i < p || v[i - p] === 0 ? 0 : ((x - v[i - p]) / v[i - p]) * 100));
    const sum = roc(roc1).map((x, i) => x + roc(roc2)[i]);
    return rounded(wmaOf(sum, wmaPeriod), 3);
};

/** An earlier price against the average, which takes the trend out. */
export const dpo = (bars: readonly Kline[], period = 21, source: TaSource = 'close'): number => {
    const v = resolveSource(bars, source);
    if (v.length < period + 1) return 0;
    const sma = last(smaOf(v, period), 0);
    const displaced = v[v.length - 1 - (Math.floor(period / 2) + 1)];
    if (!isNum(displaced)) return 0;
    return rounded(displaced - sma, 4);
};

/** Buying pressure over three periods, from 0 to 100. */
export const ultimateOscillator = (bars: readonly Kline[], p1 = 7, p2 = 14, p3 = 28): number => {
    if (bars.length < p3 + 1) return 0;
    const bp: number[] = [];
    const tr: number[] = [];
    for (let i = 1; i < bars.length; i++) {
        const pc = bars[i - 1].close;
        const tl = Math.min(bars[i].low, pc);
        bp.push(bars[i].close - tl);
        tr.push(Math.max(bars[i].high - tl, bars[i].high - pc, pc - tl) || 1);
    }
    const avg = (p: number): number => {
        const n = Math.min(p, bp.length);
        let b = 0;
        let t = 0;
        for (let i = bp.length - n; i < bp.length; i++) { b += bp[i]; t += tr[i]; }
        return t === 0 ? 0 : b / t;
    };
    return rounded(100 * ((4 * avg(p1)) + (2 * avg(p2)) + avg(p3)) / 7, 3);
};

/** Average change in price against average movement. */
export const relativeVigor = (bars: readonly Kline[], period = 10): number => {
    if (bars.length < period + 1) return 0;
    const num: number[] = [];
    const den: number[] = [];
    for (let i = 1; i < bars.length; i++) {
        const hlc = bars[i].high + bars[i].low + bars[i].close;
        const pc = bars[i - 1].high + bars[i - 1].low + bars[i - 1].close;
        const hl2 = (bars[i].high + bars[i].low) / 2;
        const pch = (pc + bars[i - 1].close) / 2;
        num.push(hlc - pch);
        den.push(Math.abs(hl2 - pch) || 1);
    }
    const n = last(smaOf(num, period), 0);
    const d = last(smaOf(den, period), 0);
    return rounded(d === 0 ? 0 : n / d, 4);
};

/** RSI of the volatility instead of the price. */
export const relativeVolatilityIndex = (bars: readonly Kline[], period = 10, length = 14): number => {
    if (bars.length < period + length + 1) return 0;
    const sd = stddevOf(bars.map(b => b.close), period);
    const usable = sd.filter(isNum);
    const changes = usable.slice(1).map((x, i) => x - usable[i]);
    return rounded(last(rsiOf(changes, length), 50), 2);
};

/** The newest bar's body as a share of its height, from -1 to 1. */
export const balanceOfPower = (bars: readonly Kline[]): number => {
    if (bars.length < 1) return 0;
    const lastBar = bars[bars.length - 1];
    const rng = lastBar.high - lastBar.low;
    return rounded(rng === 0 ? 0 : (lastBar.close - lastBar.open) / rng, 4);
};

export interface ElderRayResult { bullPower: number; bearPower: number }

/** How far the newest high and low reach beyond the EMA. */
export const elderRay = (bars: readonly Kline[], period = 13): ElderRayResult => {
    const b = bars[bars.length - 1];
    if (!b) return { bullPower: 0, bearPower: 0 };
    const v = resolveSource(bars);
    const basis = last(emaOf(v, period), 0);
    return { bullPower: rounded(b.high - basis), bearPower: rounded(b.low - basis) };
};

/** `squeeze` is true when the Bollinger bands fit inside the Keltner channel, which marks a quiet market. */
export const ttmSqueeze = (bars: readonly Kline[], bbPeriod = 20, bbMult = 2, kcPeriod = 20, kcMult = 1.5): { squeeze: boolean; bbUpper: number; bbLower: number; kcUpper: number; kcLower: number } => {
    const v = resolveSource(bars);
    if (v.length < Math.max(bbPeriod, kcPeriod) + 1) return { squeeze: false, bbUpper: 0, bbLower: 0, kcUpper: 0, kcLower: 0 };
    const sd = last(stddevOf(v, bbPeriod), 0);
    const basis = last(smaOf(v, bbPeriod), 0);
    const bbUpper = basis + bbMult * sd;
    const bbLower = basis - bbMult * sd;
    const atr = lastFinite(atrOfBars(bars, kcPeriod), 0);
    const kcBasis = last(emaOf(v, kcPeriod), 0);
    const kcUpper = kcBasis + kcMult * atr;
    const kcLower = kcBasis - kcMult * atr;
    return { squeeze: bbUpper < kcUpper && bbLower > kcLower, bbUpper: rounded(bbUpper), bbLower: rounded(bbLower), kcUpper: rounded(kcUpper), kcLower: rounded(kcLower) };
};
