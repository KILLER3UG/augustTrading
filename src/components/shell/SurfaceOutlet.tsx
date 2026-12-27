/**
 * Shows the page that is open. It only passes on what App gives it. Trade and Agents are the same page: the chart on
 * the left and the dock on the right. Everything for that page is in `workspace`, with the names TradeView uses.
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

/** Shown while the page loads. */
export const SurfaceSkeleton: React.FC = () => <LoadingFallback variant="surface" />;

/** What the page needs, except the bar on top, which is built here. */
type WorkspaceProps = Omit<TradeViewProps, 'leadingChrome'>;

interface SurfaceOutletProps {
    surface: AppSurface;
    /* The window */
    onToggleNavRail: () => void;
    navRailExpanded: boolean;
    /** On the desktop the title bar already has these buttons. */
    isElectron?: boolean;
    /* Chart and dock */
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

    // Both addresses show the same page.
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
