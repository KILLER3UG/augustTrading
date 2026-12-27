/** What every cursor gesture on the chart shares. */

import type React from 'react';
import type { IChartApi, ISeriesApi } from 'lightweight-charts';
import type { PaperAccount } from '../../../services/paper/paperCore';
import { filterInteractiveDrawings, type DrawingVisibilityScope, type MeasureMetrics } from '../../../services/trade/chartDeckCore';
import type { ChartDrawing, DrawPoint, DrawTool } from '../../../services/trade/chartDrawings';
import type { ChartIndicatorSettings } from '../../../services/trade/chartIndicatorSettings';
import { parsePaperHandleId, type PaperHandlePreview, type PositionBoxSizing } from '../../../services/trade/positionHandleCore';
import type { ChartInterval } from '../../../utils/chartIntervals';
import type { ChartRow } from '../chart/chartTypes';
import { hitTestDrawings, type MagnetSnapResult, type ScreenXY } from '../drawingHitTest';

/** The chart's refs and setters. Refs, because the listeners outlive many renders. */
export interface CursorContext {
    hostRef: React.RefObject<HTMLDivElement | null>;
    chartRef: React.RefObject<IChartApi | null>;
    candlesRef: React.RefObject<ISeriesApi<'Candlestick'> | null>;
    chartRowsRef: React.RefObject<ChartRow[]>;
    axisWRef: React.RefObject<number>;
    toolRef: React.RefObject<DrawTool>;
    intervalRef: React.RefObject<ChartInterval>;
    drawingsRef: React.RefObject<ChartDrawing[]>;
    modelDrawingsRef: React.RefObject<ChartDrawing[]>;
    paperDrawingsRef: React.RefObject<ReadonlyArray<ChartDrawing>>;
    paperAccountRef: React.RefObject<PaperAccount | null>;
    selectedDrawingIdRef: React.RefObject<string | null>;
    hoveredDrawingIdRef: React.RefObject<string | null>;
    measureDragRef: React.RefObject<{ start: ScreenXY; end: ScreenXY; metrics: MeasureMetrics | null } | null>;
    magnetSnapRef: React.RefObject<MagnetSnapResult | null>;
    drawingsHiddenRef: React.RefObject<boolean>;
    visibilityScopeRef: React.RefObject<DrawingVisibilityScope>;
    avwapAnchorRef: React.RefObject<number | null>;
    refreshIndicatorsRef: React.RefObject<(full: boolean) => void>;
    planModeRef: React.RefObject<boolean>;
    harnessSizingRef: React.RefObject<PositionBoxSizing>;
    setSelectedDrawingId: React.Dispatch<React.SetStateAction<string | null>>;
    setMeasureReadout: React.Dispatch<React.SetStateAction<{ x: number; y: number; metrics: MeasureMetrics } | null>>;
    setInspector: React.Dispatch<React.SetStateAction<{ drawingId: string; x: number; y: number } | null>>;
    setPaperDragPreview: React.Dispatch<React.SetStateAction<{ x: number; y: number; preview: PaperHandlePreview } | null>>;
    setAvwapAnchor: React.Dispatch<React.SetStateAction<number | null>>;
    syncPrimitive: (overrides?: {
        userDrawings?: ReadonlyArray<ChartDrawing>;
        modelDrawings?: ReadonlyArray<ChartDrawing>;
        paperDrawings?: ReadonlyArray<ChartDrawing>;
        selectedId?: string | null;
        hoveredId?: string | null;
    }) => void;
    toScreen: (p: DrawPoint) => { x: number; y: number } | null;
    toData: (x: number, y: number) => DrawPoint | null;
    magnetPoint: (pt: ScreenXY, ctrlPressed?: boolean) => MagnetSnapResult;
    commitDrawingChange: (nextUser: ChartDrawing[], nextModel?: ChartDrawing[]) => void;
    scheduleRepaint: () => void;
    showChartNotice: (msg: string) => void;
    indicatorSettings: ChartIndicatorSettings;
    symbol: string;
    sessionId: string;
}

/** One gesture that can own the pointer from press to release. */
export interface PointerGesture {
    active: () => boolean;
    move: (ev: PointerEvent, pt: ScreenXY) => void;
    /** `commit` is false when the gesture was canceled. */
    finish: (commit: boolean) => void;
}

type Hit = ReturnType<typeof hitTestDrawings>;

export interface CursorSurface {
    host: HTMLDivElement;
    pointOf: (ev: MouseEvent) => ScreenXY;
    onPlot: (pt: ScreenXY) => boolean;
    drawingAt: (pt: ScreenXY) => Hit;
    hasDrawings: () => boolean;
    /** The paper stop or target line under the pointer. */
    paperLineAt: (pt: ScreenXY) => Hit;
    /** Take the pointer from the chart, which stops panning until `release`. */
    grab: (ev: PointerEvent, cursor: string) => void;
    lockChart: () => void;
    unlockChart: () => void;
    release: () => void;
}

/** Keep the chart's own handlers from seeing the event. */
export const claimEvent = (ev: Event): void => {
    ev.stopPropagation();
    ev.preventDefault();
};

export const createCursorSurface = (ctx: CursorContext, host: HTMLDivElement): CursorSurface => {
    const { chartRef, axisWRef } = ctx;
    let chartLocked = false;
    const setChartGestures = (on: boolean): void => {
        chartLocked = !on;
        try {
            chartRef.current?.applyOptions({ handleScroll: on, handleScale: on });
        } catch { /* the chart is closing */ }
    };
    const lockChart = (): void => { if (!chartLocked) setChartGestures(false); };
    const unlockChart = (): void => { if (chartLocked) setChartGestures(true); };

    // Without the price axis and the 28 px time axis.
    const plotSize = (): { plotW: number; plotH: number } => ({
        plotW: Math.max(0, host.clientWidth - axisWRef.current),
        plotH: Math.max(0, host.clientHeight - 28),
    });
    const hitTest = (pt: ScreenXY, drawings: ChartDrawing[], selectedId: string | null): Hit => {
        const { plotW, plotH } = plotSize();
        return hitTestDrawings(pt.x, pt.y, drawings, selectedId, ctx.toScreen, plotW, plotH);
    };
    const visibleDrawings = (): ChartDrawing[] =>
        ctx.drawingsHiddenRef.current
            ? []
            : filterInteractiveDrawings({
                userDrawings: ctx.drawingsRef.current,
                modelDrawings: ctx.modelDrawingsRef.current,
                visibilityScope: ctx.visibilityScopeRef.current,
                activeTf: ctx.intervalRef.current,
            });

    return {
        host,
        pointOf: ev => {
            const rect = host.getBoundingClientRect();
            return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
        },
        onPlot: pt => {
            const { plotW, plotH } = plotSize();
            return pt.x <= plotW && pt.y <= plotH;
        },
        drawingAt: pt => hitTest(pt, visibleDrawings(), ctx.selectedDrawingIdRef.current),
        hasDrawings: () => visibleDrawings().length > 0,
        paperLineAt: pt => {
            if (ctx.drawingsHiddenRef.current) return null;
            const lines = ctx.paperDrawingsRef.current.filter(d => parsePaperHandleId(d.id) !== null);
            return lines.length > 0 ? hitTest(pt, lines, null) : null;
        },
        grab: (ev, cursor) => {
            lockChart();
            host.style.cursor = cursor;
            try { host.setPointerCapture?.(ev.pointerId); } catch { /* a made-up event in a test */ }
        },
        lockChart,
        unlockChart,
        release: () => {
            unlockChart();
            host.style.cursor = '';
        },
    };
};
