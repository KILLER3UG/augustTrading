/** One candle described in the terms the pattern and trend checks use. */
import type { Kline } from '../MarketDataService';

type BarDirection = 'bullish' | 'bearish' | 'doji';

export interface ChartBar {
    open: number;
    high: number;
    low: number;
    close: number;
    /** Body as a whole percent of the candle's height. */
    bodySize: number;
    /** Move from open to close, in percent of the open. */
    bodyPercent: number;
    /** A move of 0.05% or less counts as a doji. */
    direction: BarDirection;
    /** Wicks as a share of the candle's height, from 0 to 1. */
    upperWickRatio: number;
    lowerWickRatio: number;
    wickBias: 'upper' | 'lower' | 'balanced';
    volumeTrend: 'rising' | 'flat' | 'falling';
    volumeSpike: boolean;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

const average = (values: number[]): number =>
    values.reduce((a, b) => a + b, 0) / (values.length || 1);

const directionOf = (bodyPercent: number): BarDirection => {
    if (bodyPercent > 0.05) return 'bullish';
    if (bodyPercent < -0.05) return 'bearish';
    return 'doji';
};

const wickBiasOf = (upper: number, lower: number): ChartBar['wickBias'] => {
    if (upper > lower * 1.5) return 'upper';
    if (lower > upper * 1.5) return 'lower';
    return 'balanced';
};

/** Compares the first three volumes with the next three. With fewer than three it answers 'flat'. */
const volumeTrendOf = (volumes: number[]): ChartBar['volumeTrend'] => {
    if (volumes.length < 3) return 'flat';
    const recent = average(volumes.slice(0, 3));
    const older = average(volumes.slice(3, 6));
    if (recent > older * 1.2) return 'rising';
    if (recent < older * 0.8) return 'falling';
    return 'flat';
};

/** @param newerVolumes volumes of the candles after this one, newest first. The newest bar has none, so its
 *  volume trend is always 'flat'. */
export const readBar = (kline: Kline, averageVolume: number, newerVolumes: number[]): ChartBar => {
    const { open, high, low, close } = kline;
    const height = high - low;
    const shareOfHeight = (size: number): number => (height > 0 ? size / height : 0);
    const upperWick = shareOfHeight(high - Math.max(open, close));
    const lowerWick = shareOfHeight(Math.min(open, close) - low);
    const bodyPercent = open > 0 ? ((close - open) / open) * 100 : 0;

    return {
        open, high, low, close,
        bodySize: Math.round(shareOfHeight(Math.abs(close - open)) * 100),
        bodyPercent: round2(bodyPercent),
        direction: directionOf(bodyPercent),
        upperWickRatio: round2(upperWick),
        lowerWickRatio: round2(lowerWick),
        wickBias: wickBiasOf(upperWick, lowerWick),
        volumeTrend: volumeTrendOf(newerVolumes),
        volumeSpike: averageVolume > 0 && kline.volume / averageVolume > 2,
    };
};
