import type { ScreenXY } from '../drawingHitTest';
import type { CursorContext, CursorSurface } from './cursorSurface';

/** The pointer shape and the highlighted drawing while nothing is being dragged. */
export const createCursorHover = (
    { hoveredDrawingIdRef, syncPrimitive }: CursorContext,
    { host, onPlot, drawingAt, hasDrawings, paperLineAt }: CursorSurface,
    isDragging: () => boolean,
): { move: (pt: ScreenXY) => void; cancel: () => void; clear: () => void } => {
    let frame: number | null = null;
    let point: ScreenXY | null = null;

    const show = (cursor: string, hoveredId: string | null): void => {
        if (host.style.cursor !== cursor) host.style.cursor = cursor;
        if (hoveredDrawingIdRef.current === hoveredId) return;
        hoveredDrawingIdRef.current = hoveredId;
        syncPrimitive({ hoveredId });
    };
    const clear = (): void => show('', null);
    const update = (pt: ScreenXY): void => {
        if (!onPlot(pt)) { clear(); return; }
        if (paperLineAt(pt)) { show('ns-resize', null); return; }
        const hit = hasDrawings() ? drawingAt(pt) : null;
        show(hit?.cursor ?? '', hit?.drawing.id ?? null);
    };

    return {
        // Once per frame. The pointer moves far more often, and each test places every drawing on screen.
        move: pt => {
            point = pt;
            frame ??= window.requestAnimationFrame(() => {
                frame = null;
                const latest = point;
                point = null;
                if (latest && !isDragging()) update(latest);
            });
        },
        cancel: () => {
            if (frame !== null) window.cancelAnimationFrame(frame);
            frame = null;
            point = null;
        },
        clear,
    };
};
