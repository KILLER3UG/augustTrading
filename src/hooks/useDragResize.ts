/**
 * useDragResize — the ONE pointer-drag core behind a resizable edge.
 *
 * `useRightPanel` and `useColumnResize` differ in where the width is stored and
 * which way a handle grows, but the gesture itself is the same: capture the
 * start width, follow the pointer without waiting on a render, and release the
 * listeners on pointerup (and on unmount, with the SAME functions that were
 * added). That gesture lives here so the two hooks cannot drift apart.
 *
 * The caller owns direction and persistence: it receives the pointer delta and
 * the width the gesture started from.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface UseDragResizeOptions {
    /** Width at the moment the gesture starts. */
    width: number;
    /**
     * Called on every pointermove with the horizontal delta since the gesture
     * started (positive to the right) and the width it started from.
     */
    onDrag: (deltaX: number, startWidth: number) => void;
    /** Also end the gesture on pointercancel. A column handle opts in. */
    cancelOnPointerCancel?: boolean;
}

export interface UseDragResize {
    isResizing: boolean;
    startResize: (event: React.PointerEvent) => void;
}

export function useDragResize(options: UseDragResizeOptions): UseDragResize {
    const { width, onDrag, cancelOnPointerCancel = false } = options;

    const [isResizing, setIsResizing] = useState(false);
    // The width lives in a ref during the drag so a pointermove never waits on
    // a render.
    const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
    // The live listeners, held so unmount can remove the SAME functions that
    // were added. Removing fresh arrow instances is a no-op that leaks the
    // drag, which then keeps resizing a panel that is no longer mounted.
    const listenersRef = useRef<{ move: (e: PointerEvent) => void; up: () => void } | null>(null);

    const startResize = useCallback((event: React.PointerEvent) => {
        event.preventDefault();
        // A prior drag can end abnormally without firing pointerup (for example
        // pointercancel when cancelOnPointerCancel is false), leaving its
        // listeners attached. Remove them with the SAME functions before a new
        // gesture attaches its own, or the stale pair keeps resizing.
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
