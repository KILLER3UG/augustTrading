/** Equal highs and lows. Stop orders gather above equal highs and below equal lows. */

import type { Kline } from '../../../types';
import { closedCandles, usd } from './candles';

interface Extreme {
    i: number;
    p: number;
}

interface PriceLevel {
    level: number;
    touches: number;
}

export interface EqualLevels {
    equalHighs: PriceLevel[];
    equalLows: PriceLevel[];
    /** One line of text for each. */
    lines: string[];
}

/**
 * Swing highs or lows that may tie with one neighbour, so two equal wicks in a row count. `findSwings` in
 * `swingStructureCore` is strict and would drop them. A flat shelf of three or more bars is still left out.
 */
export const equalLevelExtremes = (ks: readonly Kline[]): { highs: Extreme[]; lows: Extreme[] } => {
    /** `reach` is higher for a stronger candle. */
    const extremes = (reach: (k: Kline) => number, price: (k: Kline) => number): Extreme[] => ks.flatMap((k, i) => {
        if (i < 2 || i >= ks.length - 2) return [];
        const beats = (...others: number[]): boolean =>
            others.every(o => reach(k) >= reach(ks[o])) && others.some(o => reach(k) > reach(ks[o]));
        return beats(i - 1, i - 2) && beats(i + 1, i + 2) ? [{ i, p: price(k) }] : [];
    });
    return { highs: extremes(k => k.high, k => k.high), lows: extremes(k => -k.low, k => k.low) };
};

/** Groups of two or more. Each is as far out as its furthest price, because a sweep has to pass that one. */
const groupsOf = (extremes: Extreme[], tolerancePct: number, furthest: (...prices: number[]) => number): PriceLevel[] => {
    const groups: PriceLevel[] = [];
    let left = extremes;
    while (left.length > 0) {
        const [first] = left;
        const isNear = (e: Extreme): boolean => Math.abs(e.p - first.p) / first.p <= tolerancePct / 100;
        const near = left.filter(e => e === first || isNear(e));
        left = left.filter(e => !near.includes(e));
        if (near.length >= 2) groups.push({ level: furthest(...near.map(e => e.p)), touches: near.length });
    }
    return groups;
};

/** Two or more extremes within `tolerancePct` of each other. */
export const detectEqualLevels = (klines: Kline[], lookback = 60, tolerancePct = 0.15): EqualLevels => {
    const ks = closedCandles(klines, lookback);
    if (ks.length < 10) return { equalHighs: [], equalLows: [], lines: [] };
    const { highs, lows } = equalLevelExtremes(ks);
    const equalHighs = groupsOf(highs, tolerancePct, Math.max);
    const equalLows = groupsOf(lows, tolerancePct, Math.min);
    return {
        equalHighs,
        equalLows,
        lines: [
            ...equalHighs.map(h => `EQ HIGHS ${usd(h.level)} ×${h.touches} — buy-side liquidity pool above (sweep bait)`),
            ...equalLows.map(l => `EQ LOWS ${usd(l.level)} ×${l.touches} — sell-side liquidity pool below (sweep bait)`),
        ],
    };
};
