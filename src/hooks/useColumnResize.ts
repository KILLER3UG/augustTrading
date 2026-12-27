/**
 * The width of a column that can be dragged. `edge` says on which side the handle is, and so in which direction it
 * grows. A stored width outside the limits is replaced by the default.
 */
import { useCallback, useMemo, useState } from 'react';
import { useDragResize } from './useDragResize';
import { clamp } from '../utils/math';

interface UseColumnResizeOptions {
    /** Namespaced localStorage key, so two columns never share a width. */
    storageKey: string;
    defaultWidth: number;
    minWidth: number;
    maxWidth: number;
    edge: 'left' | 'right';
}

interface UseColumnResize {
    width: number;
    isResizing: boolean;
    startResize: (event: React.PointerEvent) => void;
    /** Double-click the handle: back to the designed width. */
    resetWidth: () => void;
}

export function useColumnResize(options: UseColumnResizeOptions): UseColumnResize {
    const { storageKey, defaultWidth, minWidth, maxWidth, edge } = options;

    const readWidth = useCallback((): number => {
        try {
            const next = Number(localStorage.getItem(storageKey));
            if (Number.isFinite(next) && next >= minWidth && next <= maxWidth) return Math.round(next);
        } catch { /* private mode */ }
        return defaultWidth;
    }, [storageKey, minWidth, maxWidth, defaultWidth]);

    const [width, setWidthState] = useState<number>(readWidth);

    const commitWidth = useCallback((next: number) => {
        const clamped = clamp(Math.round(next), minWidth, maxWidth);
        setWidthState(clamped);
        try { localStorage.setItem(storageKey, String(clamped)); } catch { /* private mode */ }
    }, [storageKey, minWidth, maxWidth]);

    // Dragging itself is in useDragResize.
    const handleDrag = useCallback((deltaX: number, startWidth: number) => {
        commitWidth(edge === 'right' ? startWidth + deltaX : startWidth - deltaX);
    }, [edge, commitWidth]);
    const { isResizing, startResize } = useDragResize({
        width,
        onDrag: handleDrag,
        cancelOnPointerCancel: true,
    });

    const resetWidth = useCallback(() => commitWidth(defaultWidth), [commitWidth, defaultWidth]);

    return useMemo(() => ({
        width, isResizing, startResize, resetWidth,
    }), [width, isResizing, startResize, resetWidth]);
}
