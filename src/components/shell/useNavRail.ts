import { useCallback, useEffect, useState } from 'react';
import { useColumnResize } from '../../hooks/useColumnResize';
import { NAV_RAIL_AUTO_COLLAPSE_PX, NAV_RAIL_EXPANDED_PX } from './shellChrome';

/** Persisted nav-rail collapse state. Deliberately NOT per-profile: the rail
 *  is a property of the window, not of who is signed into it, and two profiles
 *  on one machine should see the same rail they left behind. The key predates
 *  the separate width key and is kept so an existing collapsed rail survives. */
const NAV_RAIL_KEY = 'nav_rail_width_v1';
/** The dragged width — numeric and separate from the collapse token, so
 *  dragging the rail never expands a collapsed one and collapsing never
 *  forgets the width. */
const NAV_RAIL_WIDTH_KEY = 'nav_rail_expanded_px_v1';
const NAV_RAIL_MIN_PX = 200;
const NAV_RAIL_MAX_PX = 360;

/**
 * ── Nav rail (D2) ───────────────────────────────────────────────────────
 * The rail is the navigation now: a 56px column that expands to 280px,
 * instead of a drawer the whole surface list was hidden behind.
 *
 * The preference is persisted like every other layout choice, but the
 * window gets the last word: below 1024px there is no room for a 280px
 * panel beside a chart, so the rail is a rail regardless of what the user
 * last chose. That override is applied at RENDER time rather than stored
 * back, so widening the window restores the choice the user actually made
 * instead of leaving it silently overwritten. Lifted out of `App` (O-105).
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
    // Below NAV_RAIL_AUTO_COLLAPSE_PX the rail is not a column, it is a wall —
    // so a user-OPENED rail at those widths is an overlay instead. Without the
    // second flag the narrow override won whatever the header button did, and
    // "Expand navigation" was rendered, advertised with aria-controls, and did
    // nothing: at 390px the five surfaces were reachable only by Alt+1..5.
    const [isNavOverlayOpen, setIsNavOverlayOpen] = useState(false);
    const isNavRailOpen = isNavRailExpanded && (!isNavViewportNarrow || isNavOverlayOpen);
    const isNavOverlay = isNavViewportNarrow && isNavRailOpen;
    const toggleNavRail = useCallback(() => {
        // Toggle the EFFECTIVE state, not the stored preference: at narrow
        // widths the preference can read `expanded` while the rail is closed.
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
    // The rail's dragged width is shared by both modes — the shell rail and
    // AgentsView's richer column are the same column at the same x — so the
    // mode hop does not restack the content behind a different-width sidebar.
    const railResize = useColumnResize({
        storageKey: NAV_RAIL_WIDTH_KEY,
        defaultWidth: NAV_RAIL_EXPANDED_PX,
        minWidth: NAV_RAIL_MIN_PX,
        maxWidth: NAV_RAIL_MAX_PX,
        edge: 'right',
    });

    return { isNavRailOpen, isNavOverlay, toggleNavRail, closeNavOverlay, railResize };
}
