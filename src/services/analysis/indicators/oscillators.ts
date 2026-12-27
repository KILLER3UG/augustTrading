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

/** Mean of three readings, each 0 to 100: a short RSI, the RSI of the run of rising or falling closes, and how many
 *  of the last changes were smaller than the newest. */
export const connorsRsi = (bars: readonly Kline[], rsiPeriod = 3, streakPeriod = 2, rankPeriod = 100): number => {
    const v = resolveSource(bars);
    if (v.length < rankPeriod + 2) return 0;
    const streaks = [0];
    for (let i = 1; i < v.length; i++) {
        const run = streaks[i - 1];
        streaks.push(v[i] > v[i - 1] ? Math.max(run, 0) + 1 : v[i] < v[i - 1] ? Math.min(run, 0) - 1 : 0);
    }
    const changes = v.slice(1).map((x, i) => (v[i] === 0 ? 0 : (x - v[i]) / v[i]));
    const newest = changes[changes.length - 1];
    const earlier = changes.slice(-rankPeriod - 1, -1);
    const rank = (earlier.filter(c => c < newest).length / rankPeriod) * 100;
    return rounded((last(rsiOf(v, rsiPeriod), 50) + last(rsiOf(streaks, streakPeriod), 50) + rank) / 3, 2);
};

/** Where the price sits in its recent range, stretched so that extremes stand out. `trigger` is the value one bar
 *  earlier. */
export const fisherTransform = (bars: readonly Kline[], period = 9): { value: number; trigger: number } => {
    const v = resolveSource(bars, 'hl2');
    if (v.length < period + 1) return { value: 0, trigger: 0 };
    let place = 0;
    let fish = 0;
    let trigger = 0;
    for (let i = period - 1; i < v.length; i++) {
        const win = v.slice(i - period + 1, i + 1);
        const hh = Math.max(...win);
        const ll = Math.min(...win);
        const inRange = hh === ll ? 0 : (v[i] - ll) / (hh - ll) - 0.5;
        // At exactly 1 the logarithm is infinite.
        place = clamp(0.66 * inRange + 0.67 * place, -0.999, 0.999);
        trigger = fish;
        fish = 0.5 * Math.log((1 + place) / (1 - place)) + 0.5 * fish;
    }
    return { value: rounded(fish, 4), trigger: rounded(trigger, 4) };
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

/** Stochastic Momentum Index: how far the close is from the middle of its range, smoothed twice. From -100 to 100. */
export const smi = (bars: readonly Kline[], period = 10, smooth = 3): number => {
    if (bars.length < period + 2 * (smooth - 1)) return 0;
    const fromMiddle: number[] = [];
    const range: number[] = [];
    for (let i = period - 1; i < bars.length; i++) {
        const win = bars.slice(i - period + 1, i + 1);
        const hh = Math.max(...win.map(b => b.high));
        const ll = Math.min(...win.map(b => b.low));
        fromMiddle.push(bars[i].close - (hh + ll) / 2);
        range.push(hh - ll);
    }
    const twice = (values: number[]): number => last(emaOf(emaOf(values, smooth), smooth), NaN);
    const den = twice(range);
    return rounded(den === 0 ? 0 : clamp((200 * twice(fromMiddle)) / den, -100, 100), 3);
};

/** Schaff Trend Cycle: where the MACD line sits in its own range, smoothed, and the same again. From 0 to 100. */
export const schaffTrendCycle = (bars: readonly Kline[], length = 10, fast = 23, slow = 50): number => {
    const macdLine = nanSeries(macdSeries(resolveSource(bars), fast, slow, 9).macd);
    const placeInRange = (arr: number[]): number[] => {
        let place = 0;
        return emaOf(arr.map((x, i) => {
            const win = arr.slice(Math.max(0, i - length + 1), i + 1);
            if (win.length < length || !win.every(isNum)) return NaN;
            const ll = Math.min(...win);
            const range = Math.max(...win) - ll;
            // A flat stretch keeps the last reading.
            if (range > 0) place = clamp((100 * (x - ll)) / range, 0, 100);
            return place;
        }), 3);
    };
    return rounded(last(placeInRange(placeInRange(macdLine)), 0), 3);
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
        tr.push(Math.max(bars[i].high, pc) - tl);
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

/** Relative Vigor Index: how much of each bar's height its body covers, averaged. Above 0 closes beat opens. */
export const relativeVigor = (bars: readonly Kline[], period = 10): number => {
    if (bars.length < period + 3) return 0;
    let body = 0;
    let height = 0;
    for (let i = bars.length - period; i < bars.length; i++) {
        [1, 2, 2, 1].forEach((weight, back) => {
            const b = bars[i - back];
            body += weight * (b.close - b.open);
            height += weight * (b.high - b.low);
        });
    }
    return rounded(height === 0 ? 0 : body / height, 4);
};

/** Relative Volatility Index: how much of the volatility comes with rising closes, from 0 to 100. */
export const relativeVolatilityIndex = (bars: readonly Kline[], period = 10, length = 14): number => {
    if (bars.length < period + length) return 0;
    const v = resolveSource(bars);
    const sd = stddevOf(v, period);
    const up = last(emaOf(sd.map((s, i) => (isNum(s) && !(v[i] > v[i - 1]) ? 0 : s)), length), 0);
    const all = last(emaOf(sd, length), 0);
    return rounded(all === 0 ? 50 : (100 * up) / all, 2);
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
