/**
 * How every panel on the right works.
 * - It is beside the content (`push`) or covers it (`fullscreen`). In a narrow window it always covers it.
 * - Closing hides it but keeps it alive, so a draft or a running answer isn't lost.
 * - Each page remembers its own width.
 * - While it is being dragged there is no animation.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useDragResize } from './useDragResize';
import { clamp } from '../utils/math';
import { quantizeDragDimension } from '../utils/dragQuantizeCore';

/** Below this viewport width a pushed panel has no room beside the content. */
const RIGHT_PANEL_FULLSCREEN_BELOW = 768;

export type RightPanelPresentation = 'push' | 'fullscreen';

export interface RightPanelDock {
    id: string;
    label: string;
}

interface UseRightPanelOptions {
    /** Namespaces the persisted width, so each surface keeps its own. */
    surface: string;
    defaultWidth: number;
    minWidth: number;
    maxWidth: number;
    fullscreenBelow?: number;
    /** An older key for the width. Read once, then stored under the new one. */
    legacyWidthKey?: string;
}

interface UseRightPanel {
    presentation: RightPanelPresentation;
    /** True while the pointer is dragging the handle — callers drop transitions. */
    isResizing: boolean;
    width: number;
    isOpen: boolean;
    /** Ordered registry of every panel this surface can show. */
    docks: RightPanelDock[];
    /** Ids currently open, in the order they were opened. */
    openIds: string[];
    activeId: string | null;

    register: (dock: RightPanelDock) => void;
    open: (id: string) => void;
    close: (id: string) => void;
    setActive: (id: string) => void;
    resetWidth: () => void;
    /**
     * Sets the width. For when the visible width differs from the stored one, so that dragging starts from what is
     * seen.
     */
    setWidth: (px: number) => void;
    startResize: (event: React.PointerEvent) => void;
}

export function useRightPanel(options: UseRightPanelOptions): UseRightPanel {
    const {
        surface, defaultWidth, minWidth, maxWidth,
        fullscreenBelow = RIGHT_PANEL_FULLSCREEN_BELOW,
        legacyWidthKey,
    } = options;

    const widthKey = `right_panel_width_v1_${surface}`;

    const readWidth = useCallback((): number => {
        try {
            const next = Number(localStorage.getItem(widthKey));
            if (Number.isFinite(next) && next >= minWidth && next <= maxWidth) return next;
            if (legacyWidthKey) {
                const legacy = Number(localStorage.getItem(legacyWidthKey));
                if (Number.isFinite(legacy) && legacy >= minWidth && legacy <= maxWidth) {
                    // Adopt it now, so this runs once rather than every mount.
                    try { localStorage.setItem(widthKey, String(legacy)); } catch { /* private mode */ }
                    return legacy;
                }
            }
        } catch { /* private mode */ }
        return defaultWidth;
    }, [widthKey, legacyWidthKey, minWidth, maxWidth, defaultWidth]);

    const [width, setWidthState] = useState<number>(readWidth);
    const [docks, setDocks] = useState<RightPanelDock[]>([]);
    const [openIds, setOpenIds] = useState<string[]>([]);

    const commitWidth = useCallback((next: number) => {
        const clamped = clamp(Math.round(next), minWidth, maxWidth);
        setWidthState(clamped);
        try { localStorage.setItem(widthKey, String(clamped)); } catch { /* private mode */ }
    }, [minWidth, maxWidth, widthKey]);

    // Beside or full
    const [viewportWidth, setViewportWidth] = useState(() =>
        (typeof window === 'undefined' ? 1280 : window.innerWidth));
    useEffect(() => {
        const onResize = (): void => setViewportWidth(window.innerWidth);
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, []);
    const presentation: RightPanelPresentation =
        viewportWidth < fullscreenBelow ? 'fullscreen' : 'push';

    // Which panels there are
    const register = useCallback((dock: RightPanelDock) => {
        setDocks(prev => (prev.some(d => d.id === dock.id) ? prev : [...prev, dock]));
    }, []);

    const open = useCallback((id: string) => {
        // Opening a panel that is already open brings it to the front.
        setOpenIds(prev => (prev.includes(id)
            ? [...prev.filter(x => x !== id), id]
            : [...prev, id]));
    }, []);

    const close = useCallback((id: string) => {
        setOpenIds(prev => {
            const next = prev.filter(x => x !== id);
            // When the visible panel closes, the one before it shows.
            return next;
        });
    }, []);

    const activeId = openIds.length ? openIds[openIds.length - 1] : null;
    // Choosing a tab is the same as opening it.
    const setActive = open;

    const resetWidth = useCallback(() => commitWidth(defaultWidth), [commitWidth, defaultWidth]);

    // Dragging. The panel is on the right, so dragging left makes it wider.
    const handleDrag = useCallback((deltaX: number, startWidth: number) => {
        commitWidth(quantizeDragDimension(startWidth - deltaX, minWidth, maxWidth, true));
    }, [commitWidth, minWidth, maxWidth]);
    const { isResizing, startResize } = useDragResize({ width, onDrag: handleDrag });

    return useMemo(() => ({
        presentation, isResizing, width, isOpen: openIds.length > 0,
        docks, openIds, activeId,
        register, open, close, setActive, resetWidth, setWidth: commitWidth, startResize,
    }), [presentation, isResizing, width, docks, openIds, activeId,
        register, open, close, setActive, resetWidth, commitWidth, startResize]);
}