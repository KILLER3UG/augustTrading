/**
 * What the mouse does on the chart with the plain cursor. In order of preference: Shift+drag measures,
 * Alt+click names a drawing in the chat or anchors the VWAP, then a paper line, then a drawing.
 */

import { createCursorHover } from './cursor/cursorHover';
import { claimEvent, createCursorSurface, type CursorContext } from './cursor/cursorSurface';
import { createDrawingDrag } from './cursor/drawingDrag';
import { createMeasureDrag } from './cursor/measureDrag';
import { createPaperLineDrag } from './cursor/paperLineDrag';

export function installCursorArbitration(ctx: CursorContext): (() => void) | undefined {
    const {
        hostRef, chartRef, chartRowsRef, toolRef, selectedDrawingIdRef, avwapAnchorRef, refreshIndicatorsRef,
        setSelectedDrawingId, setInspector, setAvwapAnchor, indicatorSettings,
    } = ctx;
    const host = hostRef.current;
    if (!host) return;
    const surface = createCursorSurface(ctx, host);
    const { pointOf, onPlot, drawingAt, unlockChart } = surface;
    const measure = createMeasureDrag(ctx, surface);
    const paperLine = createPaperLineDrag(ctx, surface);
    const drawing = createDrawingDrag(ctx, surface);
    const hover = createCursorHover(ctx, surface, drawing.active);
    /** The gesture that has the pointer. */
    const current = () => [paperLine, measure, drawing].find(g => g.active());

    /** Put the drawing's #D number in the message box. */
    const mentionDrawing = (ev: PointerEvent): boolean => {
        const pt = pointOf(ev);
        const hit = onPlot(pt) ? drawingAt(pt) : null;
        if (!hit?.drawing.shortId) return false;
        claimEvent(ev);
        setSelectedDrawingId(hit.drawing.id);
        window.dispatchEvent(new CustomEvent('august:composer-inject', {
            detail: { text: hit.drawing.shortId, focus: true },
        }));
        return true;
    };

    /** Start the anchored VWAP at this candle, or remove it when it already starts there. */
    const anchorVwap = (ev: PointerEvent): void => {
        const ts = chartRef.current?.timeScale();
        const logical = typeof ts?.coordinateToLogical === 'function' ? ts.coordinateToLogical(pointOf(ev).x) : null;
        const row = logical === null || logical === undefined ? undefined : chartRowsRef.current[Math.round(Number(logical))];
        if (!row) return;
        const next = avwapAnchorRef.current === row.time ? null : row.time;
        avwapAnchorRef.current = next;
        setAvwapAnchor(next);
        refreshIndicatorsRef.current(true);
    };

    const onPointerDown = (ev: PointerEvent): void => {
        if (toolRef.current !== 'cursor' || ev.button !== 0) return;
        const pt = pointOf(ev);
        if (ev.shiftKey && !ev.altKey && measure.start(ev, pt)) return;
        if (ev.altKey && mentionDrawing(ev)) return;
        if (ev.altKey && indicatorSettings.visible.avwap) { anchorVwap(ev); return; }
        if (!onPlot(pt) || paperLine.start(ev, pt)) return;
        const hit = drawingAt(pt);
        setInspector(null);
        if (!hit) {
            if (selectedDrawingIdRef.current !== null) setSelectedDrawingId(null);
            return;
        }
        claimEvent(ev);
        setSelectedDrawingId(hit.drawing.id);
        selectedDrawingIdRef.current = hit.drawing.id;
        drawing.start(ev, pt, hit);
    };

    const onPointerMove = (ev: PointerEvent): void => {
        if (toolRef.current !== 'cursor') return;
        const pt = pointOf(ev);
        const gesture = current();
        if (gesture) gesture.move(ev, pt);
        else hover.move(pt);
    };

    const endGesture = (ev: PointerEvent, commit: boolean): void => {
        const gesture = current();
        if (!gesture) return;
        if (commit) ev.stopPropagation();
        try { host.releasePointerCapture?.(ev.pointerId); } catch { /* it was not held */ }
        gesture.finish(commit);
    };
    const onPointerUp = (ev: PointerEvent): void => endGesture(ev, true);
    const onPointerCancel = (ev: PointerEvent): void => endGesture(ev, false);

    const onWindowBlur = (): void => {
        if (paperLine.active()) paperLine.finish(false);
        if (drawing.active()) drawing.finish(false);
        else unlockChart();
    };

    // Clear the highlight, or it stays on the chart and in every snapshot.
    const onPointerLeave = (): void => {
        if (drawing.active()) return;
        hover.cancel();
        hover.clear();
    };

    const onDoubleClick = (ev: MouseEvent): void => {
        if (toolRef.current !== 'cursor') return;
        const pt = pointOf(ev);
        const hit = drawingAt(pt);
        if (!hit) return;
        claimEvent(ev);
        setSelectedDrawingId(hit.drawing.id);
        setInspector({ drawingId: hit.drawing.id, x: pt.x, y: pt.y });
    };

    // In the capture phase, so these run before the chart's own handlers.
    host.addEventListener('pointerdown', onPointerDown, true);
    host.addEventListener('pointermove', onPointerMove, true);
    host.addEventListener('pointerup', onPointerUp, true);
    host.addEventListener('pointercancel', onPointerCancel, true);
    host.addEventListener('pointerleave', onPointerLeave);
    host.addEventListener('dblclick', onDoubleClick, true);
    window.addEventListener('blur', onWindowBlur);
    return () => {
        host.removeEventListener('pointerdown', onPointerDown, true);
        host.removeEventListener('pointermove', onPointerMove, true);
        host.removeEventListener('pointerup', onPointerUp, true);
        host.removeEventListener('pointercancel', onPointerCancel, true);
        host.removeEventListener('pointerleave', onPointerLeave);
        host.removeEventListener('dblclick', onDoubleClick, true);
        window.removeEventListener('blur', onWindowBlur);
        hover.cancel();
        unlockChart();
        host.style.cursor = '';
    };
}
