/** What the parts of the price chart share outside of renders: the chart library's objects and the newest values. */

import { useState } from 'react';
import type React from 'react';
import type { IChartApi, IPriceLine, ISeriesApi, SeriesType } from 'lightweight-charts';
import type { MeasureMetrics } from '../../../../services/trade/chartDeckCore';
import type { Series } from '../../../../services/trade/chartIndicators';
import type { HoverBar } from '../../ChartHoverReadouts';
import type { MagnetSnapResult, ScreenXY } from '../../drawingHitTest';
import type { ChartDrawingsPrimitive } from '../../drawingsPrimitive';
import type { ChartRow } from '../chartTypes';

type Ref<T> = React.RefObject<T>;

/** The candles and study values that the legend reads, the same ones that the lines are drawn from. */
export interface LegendData {
    times: number[];
    bars: { open: number; high: number; low: number; close: number }[];
    volumes: Map<number, number>;
    series: Record<string, Series>;
}

export const legendBarAt = (data: LegendData, idx: number): HoverBar | null => {
    const bar = data.bars[idx];
    if (!bar) return null;
    const values: Record<string, number | null> = {};
    for (const [name, series] of Object.entries(data.series)) values[name] = series[idx] ?? null;
    return { time: data.times[idx], ...bar, values };
};

export interface ChartRefs {
    host: Ref<HTMLDivElement | null>;
    /** The canvas over the chart. */
    overlay: Ref<HTMLCanvasElement | null>;
    chart: Ref<IChartApi | null>;
    candles: Ref<ISeriesApi<'Candlestick'> | null>;
    volume: Ref<ISeriesApi<'Histogram'> | null>;
    /** The candles with their volumes, kept in step with every tick. */
    rows: Ref<ChartRow[]>;
    /** The measured width of the price axis. */
    axisW: Ref<number>;
    /** Paints the saved drawings. */
    primitive: Ref<ChartDrawingsPrimitive | null>;

    studyLines: Ref<ISeriesApi<'Line'>[]>;
    /** Studies that have their own pane. */
    paneSeries: Ref<ISeriesApi<SeriesType>[]>;
    levelLines: Ref<ISeriesApi<'Line'>[]>;
    lastPriceLine: Ref<IPriceLine | null>;
    /** The chat's levels, by id. */
    chatLevelLines: Ref<Map<string, IPriceLine>>;

    legend: Ref<LegendData | null>;
    /** The candle that the legend shows. */
    legendTime: Ref<number | null>;
    /** The candle where the anchored VWAP starts. */
    avwapAnchor: Ref<number | null>;
    /** Recalculate the studies. `full` rewrites every point, otherwise only the last one moves. */
    refreshStudies: Ref<(full: boolean) => void>;

    hoveredDrawingId: Ref<string | null>;
    /** The drawing that the pointer is on in the chat. */
    spotlightId: Ref<string | null>;
    /** The ruler. Never saved. */
    measureDrag: Ref<{ start: ScreenXY; end: ScreenXY; metrics: MeasureMetrics | null } | null>;
    magnetSnap: Ref<MagnetSnapResult | null>;

    repaint: Ref<() => void>;
    repaintFrame: Ref<number | null>;
}

/** The same object for the life of the chart. */
export const useChartRefs = (): ChartRefs => useState<ChartRefs>(() => ({
    host: { current: null },
    overlay: { current: null },
    chart: { current: null },
    candles: { current: null },
    volume: { current: null },
    rows: { current: [] },
    axisW: { current: 58 },
    primitive: { current: null },
    studyLines: { current: [] },
    paneSeries: { current: [] },
    levelLines: { current: [] },
    lastPriceLine: { current: null },
    chatLevelLines: { current: new Map() },
    legend: { current: null },
    legendTime: { current: null },
    avwapAnchor: { current: null },
    refreshStudies: { current: () => {} },
    hoveredDrawingId: { current: null },
    spotlightId: { current: null },
    measureDrag: { current: null },
    magnetSnap: { current: null },
    repaint: { current: () => {} },
    repaintFrame: { current: null },
}))[0];

/**
 * One ref per value, always with the newest one, for listeners that outlive a render. Code that changes a value may
 * write its ref at once, before the next render does.
 */
export const useLatestRefs = <T extends object>(values: T): { [K in keyof T]-?: React.RefObject<T[K]> } => {
    type Refs = { [K in keyof T]-?: React.RefObject<T[K]> };
    const [refs] = useState(() => Object.fromEntries(
        Object.entries(values).map(([key, value]) => [key, { current: value }]),
    ) as Refs);
    for (const key of Object.keys(values) as (keyof T)[]) refs[key].current = values[key];
    return refs;
};
