/** The chart as a picture and as plain data, for the model. */

import type { IChartApi, ISeriesApi } from 'lightweight-charts';
import type { ChartDrawing, DrawPoint } from '../../../services/trade/chartDrawings';
import {
    computeAtr14, computeChartRevision, ensureStableShortIds, type EvalCandle, type PriceScaleMode,
} from '../../../services/trade/chartGeometry';
import type { Series } from '../../../services/trade/chartIndicators';
import { renderAnnotatedChartSnapshot, type SnapshotBadge } from '../../../services/trade/chartSnapshotAnnotator';
import { intervalSeconds, type ChartInterval } from '../../../utils/chartIntervals';
import { chartColor } from '../../../utils/themeColors';
import type { ScreenXY } from '../drawingHitTest';
import type { ChartRow, ChartSnapshot } from './chartTypes';

/** What is on screen. Null when it cannot be read, such as while the coin is changing: a snapshot must
 *  never fail the chat turn. */
const readVisibleRange = (
    chart: IChartApi | null, series: ISeriesApi<'Candlestick'> | null, host: HTMLElement | null, interval: ChartInterval,
): ChartSnapshot['visibleRange'] => {
    try {
        if (!chart || !series || !host) return null;
        const lr = chart.timeScale().getVisibleLogicalRange();
        if (!lr) return null;
        // 28 px at the bottom is the time axis.
        const plotH = Math.max(0, host.clientHeight - 28);
        if (plotH <= 0) return null;
        const top = series.coordinateToPrice(0);
        const bottom = series.coordinateToPrice(plotH);
        if (top === null || bottom === null || !Number.isFinite(top) || !Number.isFinite(bottom)) return null;
        // The range counts bars, not time. Past either end, continue at the last bar's spacing.
        const data = series.data() ?? [];
        const stepSec = data.length >= 2
            ? Math.max(1, Math.round(Number(data[data.length - 1].time) - Number(data[data.length - 2].time)))
            : intervalSeconds(interval) ?? 60;
        const timeAt = (logical: number): number | null => {
            if (data.length === 0 || !Number.isFinite(logical)) return null;
            const lastIdx = data.length - 1;
            if (logical <= 0) return Math.round(Number(data[0].time) + logical * stepSec);
            if (logical >= lastIdx) return Math.round(Number(data[lastIdx].time) + (logical - lastIdx) * stepSec);
            const lo = Math.floor(logical);
            return Math.round(Number(data[lo].time) + (logical - lo) * stepSec);
        };
        const timeLow = timeAt(Number(lr.from));
        const timeHigh = timeAt(Number(lr.to));
        if (timeLow === null || timeHigh === null) return null;
        return {
            priceLow: Math.min(top, bottom),
            priceHigh: Math.max(top, bottom),
            timeLow: Math.min(timeLow, timeHigh),
            timeHigh: Math.max(timeLow, timeHigh),
            barsLoaded: data.length,
            barsVisible: Math.max(0, Math.round(Number(lr.to) - Number(lr.from))),
        };
    } catch {
        return null;
    }
};

/** Every drawing with its short id (#D1) and its owner filled in. */
const withShortIds = (drawings: readonly ChartDrawing[], origin: 'user' | 'agent', symbol: string): ChartDrawing[] =>
    ensureStableShortIds(drawings.map(d => (d.origin ? d : { ...d, origin })), symbol);

interface CaptureInput {
    chart: IChartApi;
    host: HTMLElement;
    overlay: HTMLCanvasElement | null;
    axisWidth: number;
    symbol: string;
    userDrawings: readonly ChartDrawing[];
    modelDrawings: readonly ChartDrawing[];
    drawingsHidden: boolean;
    toScreen: (p: DrawPoint) => ScreenXY | null;
}

/** The chart and its drawings as a PNG, with each drawing's short id printed beside it. */
export const captureChart = (input: CaptureInput): string | null => {
    const { chart, host, overlay, axisWidth, symbol, drawingsHidden, toScreen } = input;
    try {
        // Leaves out the crosshair and the selection handles.
        const base = chart.takeScreenshot(false, false);
        const plotW = Math.max(0, host.clientWidth - axisWidth);
        const plotH = Math.max(0, host.clientHeight - 28);
        const userShapes = withShortIds(input.userDrawings, 'user', symbol);
        const aiShapes = withShortIds(input.modelDrawings, 'agent', symbol);
        const badges: SnapshotBadge[] = [];
        if (!drawingsHidden && plotW > 30 && plotH > 24) {
            for (const d of [...userShapes, ...aiShapes]) {
                const anchor = d.points[0];
                if (!anchor || !d.shortId) continue;
                const pt = toScreen(anchor);
                if (!pt) continue;
                // Skip drawings off screen, and keep the labels off the axes.
                if (pt.x < -8 || pt.x > plotW + 8 || pt.y < -8 || pt.y > plotH + 8) continue;
                badges.push({
                    shortId: d.shortId,
                    origin: d.origin === 'agent' ? 'agent' : 'user',
                    x: Math.max(10, Math.min(plotW - 36, pt.x)),
                    y: Math.max(10, Math.min(plotH - 18, pt.y)),
                    color: d.color,
                });
            }
        }
        return renderAnnotatedChartSnapshot({
            baseCanvas: base,
            overlayCanvas: overlay,
            overlayCssWidth: host.clientWidth,
            overlayCssHeight: host.clientHeight,
            backgroundColor: chartColor('--color-zinc-950', '#191919'),
            badges,
        });
    } catch {
        return null;
    }
};

interface SnapshotInput {
    chart: IChartApi | null;
    series: ISeriesApi<'Candlestick'>;
    host: HTMLElement | null;
    rows: readonly ChartRow[];
    symbol: string;
    interval: ChartInterval;
    priceScaleMode: PriceScaleMode;
    /** The study values on screen, by legend key. */
    studies: Record<string, Series>;
    userDrawings: readonly ChartDrawing[];
    modelDrawings: readonly ChartDrawing[];
    markPrice: number | null;
    levels: readonly { label: string; price: number }[];
}

export const readChartSnapshot = (input: SnapshotInput): ChartSnapshot => {
    const { chart, series, host, rows, symbol, interval, priceScaleMode, studies, markPrice, levels } = input;
    const data = (series.data() ?? []) as readonly { time: number; open: number; high: number; low: number; close: number }[];
    const tail = data.slice(-30).map(c => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close }));
    const fullRows = rows.length > 0 ? rows : data;
    const evalCandles: EvalCandle[] = fullRows.slice(-200).map(c => ({
        time: c.time, open: c.open, high: c.high, low: c.low, close: c.close,
    }));
    const scaleModeOpt = (chart?.priceScale('right')?.options?.() as { mode?: number } | undefined)?.mode;
    const activeScaleMode: PriceScaleMode = scaleModeOpt === 1 || priceScaleMode === 'logarithmic'
        ? 'logarithmic'
        : 'normal';
    const activeStudies: Record<string, number> = {};
    for (const [key, values] of Object.entries(studies)) {
        for (let i = values.length - 1; i >= 0; i -= 1) {
            const v = values[i];
            if (typeof v === 'number' && Number.isFinite(v)) {
                activeStudies[key] = v;
                break;
            }
        }
    }
    const atr14 = typeof activeStudies.atr === 'number' && Number.isFinite(activeStudies.atr)
        ? activeStudies.atr
        : computeAtr14(evalCandles);
    const userDrawings = withShortIds(input.userDrawings, 'user', symbol);
    const aiDrawings = withShortIds(input.modelDrawings, 'agent', symbol);
    const visibleRange = readVisibleRange(chart, series, host, interval);
    const revision = computeChartRevision({
        symbol,
        interval,
        priceScaleMode: activeScaleMode,
        lastClosedBarTime: tail.length >= 2 ? tail[tail.length - 2].time : (tail[0]?.time ?? null),
        visibleRange,
        activeStudies,
        drawings: [...userDrawings, ...aiDrawings],
    });
    return {
        symbol,
        interval,
        candles: tail,
        markPrice,
        levels: levels.map(l => ({ label: l.label, price: l.price })),
        drawings: userDrawings,
        modelDrawings: aiDrawings,
        visibleRange,
        priceScaleMode: activeScaleMode,
        activeStudies,
        revision,
        atr14,
        evalCandles,
        capturedAt: Date.now(),
    };
};
