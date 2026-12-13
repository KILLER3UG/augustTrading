/**
 * useColumnResize — the ONE drag-to-size contract for a layout COLUMN.
 *
 * The three columns around the desk are the shell rail, the order book and the
 * Chart AI dock. The dock is a panel with lifecycle and its own richer hook
 * (`useRightPanel`); this hook is only geometry, so a column cannot grow a
 * second idea of how it is sized or where its width is stored.
 *
 * `edge` names the side the handle sits on: a right-edge handle grows when the
 * pointer moves right, a left-edge handle grows when it moves left.
 *
 * Width is persisted as a plain number and restored only when it is still
 * inside [minWidth, maxWidth]; a stale or hand-edited value falls back to the
 * default rather than opening the app at a width that hides the chart.
 */
import { useCallback, useMemo, useState } from 'react';
import { useDragResize } from './useDragResize';

export interface UseColumnResizeOptions {
    /** Namespaced localStorage key, so two columns never share a width. */
    storageKey: string;
    defaultWidth: number;
    minWidth: number;
    maxWidth: number;
    edge: 'left' | 'right';
}

export interface UseColumnResize {
    width: number;
    isResizing: boolean;
    startResize: (event: React.PointerEvent) => void;
    /** Double-click the handle: back to the designed width. */
    resetWidth: () => void;
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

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

    // The gesture is shared with the panel handle (useDragResize). A right-edge
    // handle grows when the pointer moves right; a left-edge handle grows when
    // it moves left.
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
