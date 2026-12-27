/**
 * VWAP with its bands, from any starting point, and whether traders since then are in profit on average. That last part
 * is an estimate, because candles don't say who holds what.
 */

import type { Kline } from '../../types/message';
import { vwapWindowOf } from '../trade/chartIndicators';

export interface VwapRead {
    vwap: number;
    /** Volume-weighted standard deviation of typical price. */
    sd: number;
    bands: { oneUpper: number; oneLower: number; twoUpper: number; twoLower: number };
    totalVolume: number;
    /** First bar time of the anchoring window (echoed for auditability). */
    anchoredFrom: number | null;
}

/** The VWAP of these candles, as the chart computes it. The caller picks where it starts. Null without volume. */
export const computeVwap = (candles: Kline[], anchoredFrom: number | null = null): VwapRead | null => {
    if (candles.length === 0) return null;
    const read = vwapWindowOf(candles);
    if (!read) return null;
    const { vwap, sd, volume: vol } = read;
    return {
        vwap,
        sd,
        bands: {
            oneUpper: vwap + sd,
            oneLower: vwap - sd,
            twoUpper: vwap + 2 * sd,
            twoLower: vwap - 2 * sd,
        },
        totalVolume: vol,
        anchoredFrom: anchoredFrom ?? candles[0].time,
    };
};

export interface VwapPositionRead {
    side: 'above' | 'below';
    /** Signed distance of close from VWAP in price units. */
    distance: number;
    barsSinceCross: number | null;
    /** The average price paid since the start against the current one. An estimate. */
    verdict: 'participants_in_profit' | 'participants_underwater';
    estimate: true;
}

/** `close` must be the last closed candle. */
export const vwapPosition = (
    vwap: VwapRead,
    candles: Kline[],
    close: number,
): VwapPositionRead | null => {
    if (candles.length === 0) return null;
    const side: 'above' | 'below' = close >= vwap.vwap ? 'above' : 'below';
    let barsSinceCross: number | null = null;
    for (let i = candles.length - 1; i >= 0; i--) {
        const c = candles[i];
        const wasAbove = c.close >= vwap.vwap;
        if (wasAbove !== (side === 'above')) {
            barsSinceCross = candles.length - 1 - i;
            break;
        }
    }
    return {
        side,
        distance: close - vwap.vwap,
        barsSinceCross,
        verdict: side === 'above' ? 'participants_in_profit' : 'participants_underwater',
        estimate: true,
    };
};

/** The candles from the starting point on: from `customTime`, or from the highest high or lowest low. */
export const anchoredSlice = (
    candles: Kline[],
    anchor: 'session_open' | 'swing_high' | 'swing_low' | 'custom',
    customTime?: number,
): Kline[] | null => {
    if (candles.length === 0) return null;
    if (anchor === 'custom') {
        if (typeof customTime !== 'number' || !Number.isFinite(customTime)) return null;
        const idx = candles.findIndex(c => c.time >= customTime);
        if (idx < 0) return null;
        return candles.slice(idx);
    }
    if (anchor === 'session_open') {
        // The caller passes candles already sliced to the session open.
        return candles;
    }
    // Any other start gives nothing, instead of being taken as `swing_low`.
    if (anchor !== 'swing_high' && anchor !== 'swing_low') return null;
    let extremeIdx = 0;
    for (let i = 1; i < candles.length; i++) {
        const better = anchor === 'swing_high'
            ? candles[i].high > candles[extremeIdx].high
            : candles[i].low < candles[extremeIdx].low;
        if (better) extremeIdx = i;
    }
    // From the swing candle on, itself included.
    return candles.slice(extremeIdx);
};
