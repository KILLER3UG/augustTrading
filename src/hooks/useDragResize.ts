/** Dragging an edge to change a size. The caller decides the direction and stores the result. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

interface UseDragResizeOptions {
    /** Width at the moment the gesture starts. */
    width: number;
    /** While dragging: how far to the right since the start, and the width at the start. */
    onDrag: (deltaX: number, startWidth: number) => void;
    /** Also end the gesture on pointercancel. A column handle opts in. */
    cancelOnPointerCancel?: boolean;
}

interface UseDragResize {
    isResizing: boolean;
    startResize: (event: React.PointerEvent) => void;
}

export function useDragResize(options: UseDragResizeOptions): UseDragResize {
    const { width, onDrag, cancelOnPointerCancel = false } = options;

    const [isResizing, setIsResizing] = useState(false);
    // The width lives in a ref during the drag so a pointermove never waits on
    // a render.
    const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
    // Kept, so that exactly these listeners are removed at the end.
    const listenersRef = useRef<{ move: (e: PointerEvent) => void; up: () => void } | null>(null);

    const startResize = useCallback((event: React.PointerEvent) => {
        event.preventDefault();
        // A drag can end without pointerup. Remove its listeners before the next one, or both would work.
        const stale = listenersRef.current;
        if (stale) {
            window.removeEventListener('pointermove', stale.move);
            window.removeEventListener('pointerup', stale.up);
            window.removeEventListener('pointercancel', stale.up);
            listenersRef.current = null;
        }
        dragRef.current = { startX: event.clientX, startWidth: width };
        setIsResizing(true);

        const onMove = (e: PointerEvent): void => {
            const drag = dragRef.current;
            if (!drag) return;
            onDrag(e.clientX - drag.startX, drag.startWidth);
        };
        const onUp = (): void => {
            dragRef.current = null;
            listenersRef.current = null;
            setIsResizing(false);
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            if (cancelOnPointerCancel) window.removeEventListener('pointercancel', onUp);
        };
        listenersRef.current = { move: onMove, up: onUp };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        if (cancelOnPointerCancel) window.addEventListener('pointercancel', onUp);
    }, [width, onDrag, cancelOnPointerCancel]);

    useEffect(() => () => {
        const l = listenersRef.current;
        if (!l) return;
        window.removeEventListener('pointermove', l.move);
        window.removeEventListener('pointerup', l.up);
        if (cancelOnPointerCancel) window.removeEventListener('pointercancel', l.up);
        listenersRef.current = null;
        dragRef.current = null;
    }, [cancelOnPointerCancel]);

    return useMemo(() => ({ isResizing, startResize }), [isResizing, startResize]);
}
