import type { Kline } from '../../../types';
import { atr14, awayFrom, closedCandles, highest, lowest, usd } from './candles';

export interface MeasuredMove {
    /** The price target. */
    projection: number;
    /** Length of the move in ATR. */
    rangeAtr: number;
    method: 'ab=cd';
}

/** The newest candle that reaches further than the two before it and no less far than the two after it, or -1. */
const newestSwing = (ks: Kline[], reach: (k: Kline) => number): number => {
    for (let i = ks.length - 3; i >= 3; i--) {
        const own = reach(ks[i]);
        const isSwing = [i - 1, i - 2].every(o => own > reach(ks[o])) && [i + 1, i + 2].every(o => own >= reach(ks[o]));
        if (isSwing) return i;
    }
    return -1;
};

/** Takes the last clear move between two swings and adds the same distance to the end of the pullback. */
export const projectMeasuredMove = (klines: Kline[]): MeasuredMove | null => {
    const ks = closedCandles(klines);
    const atr = atr14(klines);
    if (ks.length < 12 || atr <= 0) return null;
    const high = newestSwing(ks, k => k.high);
    const low = newestSwing(ks, k => -k.low);
    if (high < 0 || low < 0 || high === low) return null;
    const length = ks[high].high - ks[low].low;
    if (length <= 0) return null;
    const isUp = low < high;
    const pullback = ks.slice(Math.max(high, low) + 1);
    return {
        projection: isUp ? lowest(pullback) + length : highest(pullback) - length,
        rangeAtr: length / atr,
        method: 'ab=cd',
    };
};

export const describeMeasuredMove = (move: MeasuredMove, currentPrice: number): string =>
    `AB=CD measured-move target ${usd(move.projection)} (${awayFrom(currentPrice, move.projection)} from spot) · leg width ${move.rangeAtr.toFixed(1)}×ATR`;
