import type { Kline } from '../../../types';
import { closedCandles, usd } from './candles';

/** Three candles whose outer two don't overlap. */
export interface Fvg {
    direction: 'bullish' | 'bearish';
    top: number;
    bottom: number;
    midpoint: number;
    /** Index of the first of the three, among the last `lookback` closed candles. */
    openedAt: number;
    /** Whether a later candle traded back into the gap. */
    mitigated: boolean;
}

/** Newest first. */
export const detectFvg = (klines: Kline[], lookback = 40, maxGaps = 3): Fvg[] => {
    const ks = closedCandles(klines, lookback);
    const gaps: Fvg[] = [];
    for (let i = ks.length - 3; i >= 0 && gaps.length < maxGaps; i--) {
        const first = ks[i];
        const third = ks[i + 2];
        const isBullish = first.high < third.low;
        const isBearish = first.low > third.high;
        if (!isBullish && !isBearish) continue;
        const top = isBullish ? third.low : first.low;
        const bottom = isBullish ? first.high : third.high;
        const mitigated = ks.slice(i + 3).some(k => (isBullish ? k.low <= top : k.high >= bottom));
        gaps.push({
            direction: isBullish ? 'bullish' : 'bearish', top, bottom, midpoint: (top + bottom) / 2, openedAt: i, mitigated,
        });
    }
    return gaps;
};

export const describeGap = (g: Fvg): string =>
    `${g.direction === 'bullish' ? 'BISI' : 'SIBI'} FVG ${usd(g.bottom)}–${usd(g.top)} (CE ${usd(g.midpoint)}) — ${g.mitigated ? 'mitigated' : 'unmitigated'}`;
