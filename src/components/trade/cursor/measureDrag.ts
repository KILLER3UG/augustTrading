import { computeMeasureMetrics } from '../../../services/trade/chartDeckCore';
import type { DrawPoint } from '../../../services/trade/chartDrawings';
import { intervalSeconds } from '../../../utils/chartIntervals';
import type { ScreenXY } from '../drawingHitTest';
import { claimEvent, type CursorContext, type CursorSurface, type PointerGesture } from './cursorSurface';

/** Shift+drag measures between two points. Nothing is saved. */
export const createMeasureDrag = (
    { intervalRef, measureDragRef, setMeasureReadout, toData, scheduleRepaint }: CursorContext,
    { host, onPlot, grab, release }: CursorSurface,
): PointerGesture & { start: (ev: PointerEvent, pt: ScreenXY) => boolean } => {
    let from: { pt: ScreenXY; data: DrawPoint } | null = null;
    return {
        active: () => from !== null,
        start: (ev, pt) => {
            const data = onPlot(pt) ? toData(pt.x, pt.y) : null;
            if (!data) return false;
            claimEvent(ev);
            from = { pt, data };
            measureDragRef.current = { start: pt, end: pt, metrics: null };
            setMeasureReadout(null);
            grab(ev, 'crosshair');
            scheduleRepaint();
            return true;
        },
        move: (ev, pt) => {
            if (!from) return;
            claimEvent(ev);
            const endData = toData(pt.x, pt.y);
            const metrics = endData ? computeMeasureMetrics({
                startPrice: from.data.p,
                endPrice: endData.p,
                startTimeSec: from.data.t,
                endTimeSec: endData.t,
                barSeconds: intervalSeconds(intervalRef.current),
            }) : null;
            measureDragRef.current = { start: from.pt, end: pt, metrics };
            if (metrics) {
                const hostW = host.clientWidth || 600;
                setMeasureReadout({
                    x: Math.min(Math.max(8, pt.x + 12), Math.max(8, hostW - 240)),
                    y: Math.max(8, pt.y - 34),
                    metrics,
                });
            }
            scheduleRepaint();
        },
        finish: () => {
            from = null;
            measureDragRef.current = null;
            setMeasureReadout(null);
            release();
            scheduleRepaint();
        },
    };
};
