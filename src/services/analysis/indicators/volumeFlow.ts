/** Studies that weigh price changes by volume. */
import type { Kline } from '../MarketDataService';
import { emaOf, last, rounded, smaOf, typicalPrice, wmaOf } from './series';

/** MACD of the accumulation/distribution line. */
export const chaikinOscillator = (bars: readonly Kline[], fast = 3, slow = 10): number => {
    if (bars.length < slow + 2) return 0;
    let running = 0;
    const ad: number[] = [];
    for (const b of bars) {
        const range = b.high - b.low;
        const mfm = range === 0 ? 0 : ((b.close - b.low) - (b.high - b.close)) / range;
        running += mfm * b.volume;
        ad.push(running);
    }
    return rounded(last(emaOf(ad, fast), 0) - last(emaOf(ad, slow), 0), 4);
};

/** How far the price moves for the volume it takes. */
export const easeOfMovement = (bars: readonly Kline[], period = 14, scale = 1000000): number => {
    if (bars.length < period + 1) return 0;
    const dm: number[] = [];
    for (let i = 1; i < bars.length; i++) {
        const move = (bars[i].high + bars[i].low) / 2 - (bars[i - 1].high + bars[i - 1].low) / 2;
        const boxRatio = bars[i].volume / scale / (bars[i].high - bars[i].low || 1);
        dm.push(boxRatio === 0 ? 0 : move / boxRatio);
    }
    return rounded(last(smaOf(dm, period), 0), 4);
};

/** Volume behind rising bars against volume behind falling bars, fast EMA minus slow. */
export const klingerOscillator = (bars: readonly Kline[], fast = 34, slow = 55): number => {
    if (bars.length < slow + 1) return 0;
    const vf: number[] = [];
    for (let i = 1; i < bars.length; i++) {
        const trend = bars[i].high + bars[i].low + bars[i].close > bars[i - 1].high + bars[i - 1].low + bars[i - 1].close;
        const rng = bars[i].high - bars[i].low;
        const cmf = rng === 0 ? 0 : (((bars[i].close - bars[i].low) - (bars[i].high - bars[i].close)) / rng) * bars[i].volume;
        vf.push(trend ? cmf : -cmf);
    }
    const f = last(emaOf(vf, fast), 0);
    const s = last(emaOf(vf, slow), 0);
    return rounded(f - s, 4);
};

/** Adds up price changes on bars where volume fell. Starts at 1000. */
export const negativeVolumeIndex = (bars: readonly Kline[]): number => {
    if (bars.length < 2) return 0;
    let nvi = 1000;
    for (let i = 1; i < bars.length; i++) {
        if (bars[i].volume < bars[i - 1].volume && bars[i - 1].close !== 0) {
            nvi += ((bars[i].close - bars[i - 1].close) / bars[i - 1].close) * nvi;
        }
    }
    return rounded(nvi, 2);
};

/** Adds up price changes on bars where volume rose. Starts at 1000. */
export const positiveVolumeIndex = (bars: readonly Kline[]): number => {
    if (bars.length < 2) return 0;
    let pvi = 1000;
    for (let i = 1; i < bars.length; i++) {
        if (bars[i].volume > bars[i - 1].volume && bars[i - 1].close !== 0) {
            pvi += ((bars[i].close - bars[i - 1].close) / bars[i - 1].close) * pvi;
        }
    }
    return rounded(pvi, 2);
};

/** Running sum of volume times percent price change. */
export const priceVolumeTrend = (bars: readonly Kline[]): number => {
    if (bars.length < 2) return 0;
    let pvt = 0;
    for (let i = 1; i < bars.length; i++) {
        if (bars[i - 1].close === 0) continue;
        pvt += ((bars[i].close - bars[i - 1].close) / bars[i - 1].close) * bars[i].volume;
    }
    return rounded(pvt, 2);
};

/** Fast and slow average volume. */
export const volumeOscillator = (bars: readonly Kline[], fast = 5, slow = 20): { short: number; long: number } => {
    const v = bars.map(b => b.volume);
    return { short: rounded(last(smaOf(v, fast), 0)), long: rounded(last(smaOf(v, slow), 0)) };
};

/** Gap between fast and slow average volume, in percent. */
export const percentageVolumeOscillator = (bars: readonly Kline[], fast = 5, slow = 20): number => {
    const f = last(smaOf(bars.map(b => b.volume), fast), 0);
    const s = last(smaOf(bars.map(b => b.volume), slow), 0);
    return rounded(s === 0 ? 0 : ((f - s) / s) * 100, 3);
};

/** The newest price and volume, each against its two-bar average. */
export const volumeFlowIndicator = (bars: readonly Kline[]): number => {
    if (bars.length < 3) return 0;
    const tp = typicalPrice(bars);
    const v = bars.map(b => b.volume);
    const smaTp = wmaOf(tp, 2);
    const smaV = wmaOf(v, 2);
    if (smaTp === 0 || smaV === 0) return 0;
    return rounded(((tp[tp.length - 1] - smaTp) / smaTp) * ((v[v.length - 1] - smaV) / smaV), 4);
};

/** Where the newest bar closed in its range: 100 at the high, -100 at the low. */
export const intradayIntensity = (bars: readonly Kline[]): number => {
    const b = bars[bars.length - 1];
    if (!b) return 0;
    const rng = b.high - b.low;
    return rounded(rng === 0 ? 0 : (100 * (2 * b.close - b.high - b.low)) / rng, 3);
};
