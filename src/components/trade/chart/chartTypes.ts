/** What the chart shows, and what its parent can ask of it. */

import type { ChartDrawing } from '../../../services/trade/chartDrawings';
import type { EvalCandle, PriceScaleMode } from '../../../services/trade/chartGeometry';
import type { ChartInterval } from '../../../utils/chartIntervals';

export type ChartScaleMode = 'normal' | 'logarithmic' | 'percentage';
export type CandleDisplayStyle = 'candles' | 'hollow' | 'line';

/** What the parent can ask the chart for, imperatively. */
export interface ChartHandle {
    /** The chart and its drawings as a PNG data URL. */
    capturePng: () => string | null;
    /** What the chart shows, as plain data. */
    getSnapshot: () => ChartSnapshot | null;
    /** Remove the trader's own drawings. The model's belong to the parent. */
    clearUserDrawings: () => void;
}

export interface ChartSnapshot {
    symbol: string;
    interval: ChartInterval;
    /** The last 30 candles, oldest first. Times are in unix seconds. */
    candles: { time: number; open: number; high: number; low: number; close: number }[];
    markPrice: number | null;
    levels: { label: string; price: number }[];
    drawings: ChartDrawing[];
    /** What the model drew. */
    modelDrawings: ChartDrawing[];
    /** The prices and times on screen. Drawings outside it are clipped, so this tells the model whether the
     *  trader can see what it drew. Null when it cannot be read. */
    visibleRange?: {
        priceLow: number;
        priceHigh: number;
        timeLow: number;
        timeHigh: number;
        /** Candles loaded, and how many of them are on screen. */
        barsLoaded: number;
        barsVisible: number;
    } | null;
    priceScaleMode?: PriceScaleMode;
    /** The latest value of each study that is on. */
    activeStudies?: Record<string, number>;
    /** Changes when the visible chart or its drawings change. */
    revision?: string;
    atr14?: number | null;
    /** Up to 200 candles, for judging drawings. */
    evalCandles?: EvalCandle[];
    capturedAt: number;
}

/** A candle with its volumes. The chart library may drop fields it does not know, so the chart keeps its
 *  own copy of the candles for the volume studies. */
export type ChartRow = {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
    takerBuyVolume?: number;
};
