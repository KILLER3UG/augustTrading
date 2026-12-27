/** Converts between a drawing's time and price and its place on screen. */

import type { IChartApi, ISeriesApi } from 'lightweight-charts';
import type { DrawPoint } from '../../../services/trade/chartDrawings';
import type { EvalCandle } from '../../../services/trade/chartGeometry';
import { intervalSeconds, type ChartInterval } from '../../../utils/chartIntervals';
import {
    projectTimestampToX, screenXToTimestamp, snapToOhlcMagnet, type MagnetSnapResult, type ScreenXY,
} from '../drawingHitTest';
import type { ChartRow } from './chartTypes';

interface ChartSpace {
    chart: IChartApi | null;
    series: ISeriesApi<'Candlestick'> | null;
    rows: readonly ChartRow[];
    interval: ChartInterval;
}

const numberOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** The chart's scales as plain functions. Null while it has no candles or is closing.
 *
 *  Positions count loaded bars, not visible ones, so a drawing stays on its bar when the trader pans. */
const scalesOf = ({ chart, series, rows }: ChartSpace) => {
    if (!chart || !series) return null;
    const ts = chart.timeScale();
    if (typeof ts.logicalToCoordinate !== 'function' || typeof ts.coordinateToLogical !== 'function') return null;
    const bars = rows.length > 0 ? rows : ((series.data?.() ?? []) as readonly EvalCandle[]);
    if (bars.length === 0) return null;
    return {
        series,
        bars,
        time: {
            logicalToCoordinate: (l: number) => numberOrNull(ts.logicalToCoordinate(l as never)),
            coordinateToLogical: (x: number) => numberOrNull(ts.coordinateToLogical(x)),
        },
    };
};

export const dataToScreen = (space: ChartSpace, p: DrawPoint): ScreenXY | null => {
    const scales = scalesOf(space);
    if (!scales || typeof scales.series.priceToCoordinate !== 'function') return null;
    const x = projectTimestampToX(p.t, scales.bars, intervalSeconds(space.interval), scales.time);
    if (x === null) return null;
    const y = numberOrNull(scales.series.priceToCoordinate(p.p as never));
    return y === null || !Number.isFinite(y) ? null : { x, y };
};

export const screenToData = (space: ChartSpace, x: number, y: number): DrawPoint | null => {
    const scales = scalesOf(space);
    if (!scales || typeof scales.series.coordinateToPrice !== 'function') return null;
    const p = numberOrNull(scales.series.coordinateToPrice(y));
    if (p === null || !Number.isFinite(p)) return null;
    const t = screenXToTimestamp(x, scales.bars, intervalSeconds(space.interval), scales.time);
    return t === null ? null : { t, p };
};

/** Pull a point onto the nearest open, high, low or close within `thresholdPx`. */
export const snapToCandle = (space: ChartSpace, pt: ScreenXY, thresholdPx: number): MagnetSnapResult => {
    const scales = thresholdPx > 0 ? scalesOf(space) : null;
    if (!scales || typeof scales.series.priceToCoordinate !== 'function') return { snapped: false, x: pt.x, y: pt.y };
    const step = intervalSeconds(space.interval);
    return snapToOhlcMagnet(
        pt,
        scales.bars,
        time => projectTimestampToX(time, scales.bars, step, scales.time),
        price => numberOrNull(scales.series.priceToCoordinate(price as never)),
        thresholdPx,
    );
};
