/** Studies that weigh price changes by volume. */
import type { Kline } from '../MarketDataService';
import { emaOf, last, rounded, smaOf, stddevOf, typicalPrice } from './series';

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
        dm.push(bars[i].volume === 0 ? 0 : (move * (bars[i].high - bars[i].low) * scale) / bars[i].volume);
    }
    return rounded(last(smaOf(dm, period), 0), 4);
};

/** Volume counted up on rising bars and down on falling ones: fast EMA minus slow. */
export const klingerOscillator = (bars: readonly Kline[], fast = 34, slow = 55): number => {
    if (bars.length < slow + 1) return 0;
    const tp = typicalPrice(bars);
    const signed = bars.slice(1).map((b, i) => (tp[i + 1] >= tp[i] ? b.volume : -b.volume));
    return rounded(last(emaOf(signed, fast), 0) - last(emaOf(signed, slow), 0), 4);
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

/** Volume Flow Indicator: volume of clear rises minus that of clear falls, in average bars. Tiny moves don't count and
 *  a volume spike is capped. Usually read over 130 bars, but that needs more candles than `get_indicators` loads. */
export const volumeFlowIndicator = (bars: readonly Kline[], period = 100): number => {
    if (bars.length < 2 * period + 1) return 0;
    const tp = typicalPrice(bars);
    const change = stddevOf(tp.map((p, i) => (i === 0 || p <= 0 || tp[i - 1] <= 0 ? 0 : Math.log(p / tp[i - 1]))), 30);
    const average = smaOf(bars.map(b => b.volume), period);
    let sum = 0;
    for (let i = bars.length - period; i < bars.length; i++) {
        const cutoff = 0.2 * change[i] * bars[i].close;
        const volume = Math.min(bars[i].volume, 2.5 * average[i - 1]);
        const move = tp[i] - tp[i - 1];
        if (move > cutoff) sum += volume;
        else if (move < -cutoff) sum -= volume;
    }
    const usual = average[bars.length - 2];
    return rounded(usual === 0 ? 0 : sum / usual, 4);
};

/** Where the newest bar closed in its range: 100 at the high, -100 at the low. */
export const intradayIntensity = (bars: readonly Kline[]): number => {
    const b = bars[bars.length - 1];
    if (!b) return 0;
    const rng = b.high - b.low;
    return rounded(rng === 0 ? 0 : (100 * (2 * b.close - b.high - b.low)) / rng, 3);
};
