import { useCallback, useEffect } from 'react';
import type React from 'react';
import { DRAW_WIDTH_DEFAULT, type ChartDrawing, type DrawTool } from '../../../../services/trade/chartDrawings';
import type { ChartInterval } from '../../../../utils/chartIntervals';
import type { ScreenXY } from '../../drawingHitTest';
import {
    paintBand, paintDraft, paintHoveredCandles, paintMagnetReticle, paintMeasureBox, paintRangeTags, paintSessionLevels,
    paintSessionProfile, paintSwings, paintVisibleRangeProfile, paintVwapAnchor, type PlotView,
} from '../plotPainters';
import type { ChartFeedStatus } from '../PlotFrame';
import type { ChartCoordinates } from './useChartCoordinates';
import type { ChartRefs } from './useChartRefs';
import type { StudyPaint } from './useChartStudies';

/** Paints at most once per frame. Moving the chart asks several times a frame. */
export const useRepaintSchedule = (refs: ChartRefs): (() => void) => useCallback((): void => {
    refs.repaintFrame.current ??= window.requestAnimationFrame(() => {
        refs.repaintFrame.current = null;
        refs.repaint.current();
    });
}, [refs]);

/** Sizes the canvas for the screen and clears it. Null while there is none. */
const clearedCanvas = (refs: ChartRefs): CanvasRenderingContext2D | null => {
    const canvas = refs.overlay.current;
    const host = refs.host.current;
    if (!canvas || !host) return null;
    const dpr = window.devicePixelRatio || 1;
    const { clientWidth: w, clientHeight: h } = host;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx?.clearRect(0, 0, w, h);
    return ctx;
};

interface OverlayInput {
    refs: ChartRefs;
    coordinates: ChartCoordinates;
    studies: StudyPaint;
    hoverAnimsRef: { current: Map<number, number> };
    drawingsHiddenRef: React.RefObject<boolean>;
    draft: { points: ScreenXY[] } | null;
    tool: DrawTool;
    /** The color of new drawings. */
    color: string;
    drawings: ChartDrawing[];
    modelDrawings: ChartDrawing[];
    paperDrawings: ReadonlyArray<ChartDrawing>;
    status: ChartFeedStatus;
    interval: ChartInterval;
    syncLastTag: () => void;
    scheduleRepaint: () => void;
}

/**
 * Paints everything that is no saved drawing on the canvas over the chart. The saved ones are painted by
 * `ChartDrawingsPrimitive`; painted here too they would be doubled in screenshots.
 */
export const useOverlayPaint = ({
    refs, coordinates, studies, hoverAnimsRef, drawingsHiddenRef, draft, tool, color, drawings, modelDrawings,
    paperDrawings, status, interval, syncLastTag, scheduleRepaint,
}: OverlayInput): void => {
    // This runs on every frame of a hover, so don't call `syncPrimitive` here: that draws the whole chart again.
    const repaint = (): void => {
        const ctx = clearedCanvas(refs);
        if (!ctx) return;
        const { plotW, plotH } = coordinates.plotSize();
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, plotW, plotH);
        ctx.clip();

        const plot: PlotView = {
            ctx, plotW, plotH, chart: refs.chart.current, series: refs.candles.current, rows: refs.rows.current,
            toScreen: coordinates.toScreen,
        };
        const visible = studies.visible.current;
        if (studies.band.current) paintBand(plot, studies.band.current);
        if (visible.avwap && refs.avwapAnchor.current !== null) paintVwapAnchor(plot, refs.avwapAnchor.current);
        if (visible.volumeProfile) paintVisibleRangeProfile(plot);
        if (visible.volumeProfileSession) paintSessionProfile(plot);
        paintSessionLevels(plot, studies.sessionLevels.current);
        if (studies.swings.current) paintSwings(plot, studies.swings.current);
        paintHoveredCandles(plot, hoverAnimsRef.current);
        paintRangeTags(plot);
        if (!drawingsHiddenRef.current && draft && draft.points.length > 0 && tool !== 'measure') {
            paintDraft(plot, tool, draft.points, color, DRAW_WIDTH_DEFAULT);
        }
        if (refs.measureDrag.current) paintMeasureBox(ctx, refs.measureDrag.current);
        if (refs.magnetSnap.current?.snapped) paintMagnetReticle(ctx, refs.magnetSnap.current);
        ctx.restore();
    };
    refs.repaint.current = repaint;

    useEffect(() => {
        refs.repaint.current();
        const chart = refs.chart.current;
        if (!chart) return;
        const handler = (): void => { scheduleRepaint(); syncLastTag(); };
        const ts = chart.timeScale();
        ts.subscribeVisibleLogicalRangeChange?.(handler);
        const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(handler) : null;
        if (refs.host.current) resize?.observe(refs.host.current);
        return () => {
            try { ts.unsubscribeVisibleLogicalRangeChange?.(handler); } catch { /* chart removed */ }
            resize?.disconnect();
            if (refs.repaintFrame.current !== null) window.cancelAnimationFrame(refs.repaintFrame.current);
            refs.repaintFrame.current = null;
        };
    }, [refs, drawings, modelDrawings, paperDrawings, status, interval, syncLastTag, scheduleRepaint]);

    useEffect(() => refs.repaint.current(), [refs, coordinates, draft, tool, color]);
};
