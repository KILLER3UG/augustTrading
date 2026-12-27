/**
 * SurfaceOutlet — the surface switch, extracted from App.tsx (plan O-105).
 *
 * App owned the whole shell AND the per-surface render in one ~2.7k-line
 * component. The switch is the part the workspace merge and the rail rebuild
 * have to touch, so it renders here as its own module and App only wires it.
 * Props-only and presentational: every handler and every value is handed in
 * from App, so this extraction moves markup and nothing else — no hook
 * re-homed, no effect re-timed, no behavior changed.
 *
 * The workspace's own props arrive as ONE object (`workspace`, already in
 * TradeView's names) and the decision cards ride inside it as one more
 * object — so a new TradeView prop or card handler is wired in App and the
 * screen that reads it, never re-listed here.
 *
 * THE WORKSPACE MERGE (Phase 2): `trade` and `agents` are the SAME page —
 * chart pane left, the Chart AI dock right, both mounted at desktop width.
 * The stored `agents` route and the Alt+4 chord stay valid; they land on the
 * workspace. The dock's own New menu is the composer mode menu
 * (solo / panel / room / bot), so the roster needs no second page.
 *
 * The lazy declaration for the workspace lives HERE, next to the switch that
 * mounts it. App's idle warm-up imports the same module path, so the bundler
 * still dedupes it to one chunk.
 */

import React, { useSyncExternalStore } from 'react';
import SidebarToggle from './SidebarToggle';
import { LayoutMiniToggle } from './LayoutSwitch';
import * as chatStore from '../../services/trade/chatStore';
import type { AppSurface } from '../../hooks/useSurface';
import type { TradeViewProps } from '../trade/workspace/tradeViewProps';

import { LoadingFallback } from '../shared/LoadingFallback';

const TradeView = React.lazy(() => import('../trade/TradeView'));
const NarrowTabsTrigger = React.lazy(() => import('./NarrowTabsTrigger'));

/**
 * Suspense fallback for the SURFACE-level lazy screen (TradeView). With
 * fallback={null} the whole surface flashed a blank black/white void for the
 * duration of the chunk fetch (audit: 21× fallback={null}). `LoadingFallback`
 * is the ONE quiet pulsing zinc panel now, shared with Settings and Learn.
 */
export const SurfaceSkeleton: React.FC = () => <LoadingFallback variant="surface" />;

/** Everything the workspace screen takes except the chrome this outlet
 *  builds itself. App fills it in TradeView's own prop names. */
type WorkspaceProps = Omit<TradeViewProps, 'leadingChrome'>;

interface SurfaceOutletProps {
    surface: AppSurface;
    /* ── The shell ────────────────────────────────────────────────────────── */
    onToggleNavRail: () => void;
    navRailExpanded: boolean;
    /** On Electron the unified TitleBar hosts the sidebar toggle and [D | C]
     *  pill, so the workspace omits the separate web collapsed-rail chrome. */
    isElectron?: boolean;
    /* ── The workspace (chart + Chart AI dock) ───────────────────────────── */
    workspace: WorkspaceProps;
}

const SurfaceOutlet: React.FC<SurfaceOutletProps> = ({
    surface,
    onToggleNavRail, navRailExpanded, isElectron = false,
    workspace,
}) => {
    const chatSnap = useSyncExternalStore(chatStore.subscribe, chatStore.getSnapshot, chatStore.getSnapshot);
    const narrowTabs = chatSnap.sessions.map(s => ({
        id: s.id,
        title: s.title || 'New session',
        busy: Boolean(chatSnap.running[s.id]),
    }));

    // One workspace: whichever of the two desk routes is showing, the same
    // page mounts — the layout pill is the difference, not the route.
    const showWorkspace = surface === 'trade' || surface === 'agents';
    const collapsedRailChrome = showWorkspace && !isElectron && !navRailExpanded && onToggleNavRail ? (
        <div
            data-testid="collapsed-rail-bar"
            className="flex min-w-0 shrink-0 items-center gap-1.5 max-md:basis-full"
        >
            <SidebarToggle expanded={false} onToggle={onToggleNavRail} />
            <LayoutMiniToggle />
            {narrowTabs.length > 0 && (
                <div className="min-w-0 md:hidden">
                    <React.Suspense fallback={<span className="inline-block h-7 w-24 rounded-control bg-surface-panel/50" aria-hidden="true" />}>
                        <NarrowTabsTrigger
                            tabs={narrowTabs}
                            activeId={chatSnap.activeId}
                            onSelectTab={id => chatStore.setActiveId(id)}
                            onNewSession={() => { chatStore.addSession({ kind: 'solo' }, true); }}
                            onOpenSearch={() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))}
                            onOpenSettings={() => window.dispatchEvent(new CustomEvent('august:open-settings'))}
                        />
                    </React.Suspense>
                </div>
            )}
        </div>
    ) : undefined;

    return (
        <>
            {showWorkspace && (
                <React.Suspense fallback={<SurfaceSkeleton />}>
                    <TradeView {...workspace} leadingChrome={collapsedRailChrome} />
                </React.Suspense>
            )}
        </>
    );
};

export default SurfaceOutlet;
