/**
 * Gaps in the price (fair value gaps) with their size in ATR, the strength of the candle that made them, their age, and
 * how far they were filled. `utils/smcStructure.detectFvg` finds them. Order blocks aren't included.
 */

import type { Kline } from '../../types/message';
import { detectFvg, type Fvg } from '../../utils/smcStructure';

interface ImbalanceRead {
    direction: 'bullish' | 'bearish';
    top: number;
    bottom: number;
    midpoint: number;
    /** Gap height in ATR units. */
    sizeAtr: number;
    /** The creating candle's body in ATR units (the displacement check). */
    displacementAtr: number;
    /** Bars since the gap opened. */
    ageBars: number;
    fill: 'untouched' | 'partial' | 'through_midpoint' | 'filled';
    /** How much of the gap's height later price has consumed (0–1). */
    fillPct: number;
}

interface ImbalancesOptions {
    lookback?: number;
    /** Minimum gap size in ATR units (declared threshold). */
    minSizeAtr?: number;
    /** Minimum creating-candle body in ATR units (displacement requirement). */
    minDisplacementAtr?: number;
    maxGaps?: number;
}

export const readImbalances = (
    candles: Kline[],
    atr: number,
    options: ImbalancesOptions = {},
): ImbalanceRead[] | null => {
    if (!(atr > 0) || candles.length < 10) return null;
    const lookback = options.lookback ?? 60;
    const minSizeAtr = options.minSizeAtr ?? 0.3;
    const minDisplacementAtr = options.minDisplacementAtr ?? 0.8;
    const maxGaps = options.maxGaps ?? 8;
    // `openedAt` counts within the same last candles that detectFvg uses.
    const gaps: Fvg[] = detectFvg(candles, lookback, maxGaps);
    if (gaps.length === 0) return [];

    const completed = candles.slice(0, -1).slice(-lookback);
    const reads: ImbalanceRead[] = [];
    for (const g of gaps) {
        const size = g.top - g.bottom;
        const sizeAtr = size / atr;
        if (sizeAtr < minSizeAtr) continue;
        // The displacement candle is the middle of the 3-candle pattern.
        const b = completed[g.openedAt + 1];
        const displacementAtr = b ? Math.abs(b.close - b.open) / atr : 0;
        if (displacementAtr < minDisplacementAtr) continue;

        // Fill depth: how far the deepest later candle reached into the gap.
        let deepest = 0; // 0 = not touched, 1 = through the far edge
        for (let i = g.openedAt + 3; i < completed.length; i++) {
            const c = completed[i];
            const reach = g.direction === 'bullish'
                ? (g.top - c.low) / size
                : (c.high - g.bottom) / size;
            deepest = Math.max(deepest, Math.min(1.5, reach));
        }
        const fillPct = Math.max(0, Math.min(1, deepest));
        const fill: ImbalanceRead['fill'] =
            deepest <= 0 ? 'untouched'
                : deepest >= 1 ? 'filled'
                    : deepest >= 0.5 ? 'through_midpoint'
                        : 'partial';
        reads.push({
            direction: g.direction,
            top: g.top,
            bottom: g.bottom,
            midpoint: g.midpoint,
            sizeAtr: Math.round(sizeAtr * 100) / 100,
            displacementAtr: Math.round(displacementAtr * 100) / 100,
            ageBars: completed.length - 1 - g.openedAt - 2,
            fill,
            fillPct: Math.round(fillPct * 100) / 100,
        });
    }
    return reads;
};

// Micro measuring gaps (Al Brooks)

interface MicroMeasuringGap {
    direction: 'bull' | 'bear';
    /** Index of the surge bar (the middle of the 3-bar pattern). */
    index: number;
    time: number;
    /** The gap midpoint — the deterministic measured-move projection. */
    midpoint: number;
    /** True when later price already traded to the midpoint. */
    tested: boolean;
}

/**
 * In a strong rise, the candle after it stays above the candle before it. The middle of that gap is used to project the
 * target; in a fall it is the reverse. `tested`: the price has come back to the middle. The newest first.
 */
export const microMeasuringGaps = (candles: Kline[], max = 3): MicroMeasuringGap[] => {
    const out: MicroMeasuringGap[] = [];
    for (let i = candles.length - 2; i >= 1 && out.length < max; i--) {
        const prev = candles[i - 1];
        const next = candles[i + 1];
        const bullSurge = candles[i].close > candles[i].open;
        const bearSurge = candles[i].close < candles[i].open;
        const bull = bullSurge && next.low >= prev.high;
        const bear = bearSurge && next.high <= prev.low;
        if (!bull && !bear) continue;
        const midpoint = bull
            ? (prev.high + next.low) / 2
            : (prev.low + next.high) / 2;
        const later = candles.slice(i + 2);
        const tested = bull
            ? later.some(c => c.low <= midpoint)
            : later.some(c => c.high >= midpoint);
        out.push({
            direction: bull ? 'bull' : 'bear',
            index: i,
            time: candles[i].time,
            midpoint: Number(midpoint.toFixed(8)),
            tested,
        });
    }
    return out;
};
