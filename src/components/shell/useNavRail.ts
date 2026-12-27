import { useCallback, useEffect, useState } from 'react';
import { useColumnResize } from '../../hooks/useColumnResize';
import { NAV_RAIL_AUTO_COLLAPSE_PX, NAV_RAIL_EXPANDED_PX } from './shellChrome';

/** Is the left column folded? Stored for the window, not for each profile. */
const NAV_RAIL_KEY = 'nav_rail_width_v1';
/** The width it was dragged to. Stored apart, so that folding doesn't forget it. */
const NAV_RAIL_WIDTH_KEY = 'nav_rail_expanded_px_v1';
const NAV_RAIL_MIN_PX = 200;
const NAV_RAIL_MAX_PX = 360;

/**
 * The left column: 56px folded, 280px open. Below 1024px it is always folded. That isn't stored, so a wider window
 * brings back what the trader chose.
 */
export function useNavRail() {
    const [isNavRailExpanded, setIsNavRailExpanded] = useState(() => {
        try {
            return localStorage.getItem(NAV_RAIL_KEY) !== 'collapsed';
        } catch { return true; }
    });
    const [isNavViewportNarrow, setIsNavViewportNarrow] = useState(
        () => typeof window !== 'undefined' && window.innerWidth < NAV_RAIL_AUTO_COLLAPSE_PX,
    );
    useEffect(() => {
        const onResize = () => setIsNavViewportNarrow(window.innerWidth < NAV_RAIL_AUTO_COLLAPSE_PX);
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, []);
    useEffect(() => {
        try { localStorage.setItem(NAV_RAIL_KEY, isNavRailExpanded ? 'expanded' : 'collapsed'); }
        catch { /* private mode */ }
    }, [isNavRailExpanded]);
    // In a narrow window the opened column lies over the page.
    const [isNavOverlayOpen, setIsNavOverlayOpen] = useState(false);
    const isNavRailOpen = isNavRailExpanded && (!isNavViewportNarrow || isNavOverlayOpen);
    const isNavOverlay = isNavViewportNarrow && isNavRailOpen;
    const toggleNavRail = useCallback(() => {
        // By what is visible, not by what is stored: in a narrow window it can be stored as open while it is folded.
        const willOpen = !isNavRailOpen;
        if (isNavViewportNarrow) {
            setIsNavOverlayOpen(willOpen);
            if (willOpen) setIsNavRailExpanded(true);
        } else {
            setIsNavRailExpanded(willOpen);
            setIsNavOverlayOpen(false);
        }
    }, [isNavRailOpen, isNavViewportNarrow]);
    // Closing the drawer leaves the stored choice alone, so widening the window
    // puts the rail back where the user left it.
    const closeNavOverlay = useCallback(() => setIsNavOverlayOpen(false), []);
    // The same width on all pages, so that nothing jumps when the page changes.
    const railResize = useColumnResize({
        storageKey: NAV_RAIL_WIDTH_KEY,
        defaultWidth: NAV_RAIL_EXPANDED_PX,
        minWidth: NAV_RAIL_MIN_PX,
        maxWidth: NAV_RAIL_MAX_PX,
        edge: 'right',
    });

    return { isNavRailOpen, isNavOverlay, toggleNavRail, closeNavOverlay, railResize };
}
