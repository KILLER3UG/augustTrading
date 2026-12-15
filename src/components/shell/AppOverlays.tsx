import React from 'react';
import { LoadingFallback } from '../shared/LoadingFallback';

// Lazy-load heavy, conditionally-rendered overlays so the initial bundle
// stays small. Each lazy() call produces a separate chunk loaded on demand.
const UserProfileManager = React.lazy(() => import('../settings/UserProfileManager'));
const WatchListPanel = React.lazy(() => import('../analysis/WatchListPanel'));
const JobsDrawer = React.lazy(() => import('../settings/JobsDrawer'));
const CommandBarModal = React.lazy(() => import('./CommandBarModal'));
// (LogTradeModal was removed — the capture flow uses DataCaptureModal.)
const DataCaptureModal = React.lazy(() => import('../modals/DataCaptureModal').then(m => ({ default: m.DataCaptureModal })));
const EntryNotHitCaptureModal = React.lazy(() => import('../modals/EntryNotHitCaptureModal').then(m => ({ default: m.EntryNotHitCaptureModal })));
const UpdateOverlay = React.lazy(() => import('../shared/UpdateOverlay'));
const NewBotDialog = React.lazy(() => import('../chat/NewBotDialog'));
const NewGroupDialog = React.lazy(() => import('../chat/NewGroupDialog'));

/**
 * O-71: every lazy overlay has its own boundary, and a boundary whose content
 * is on screen shows the shared skeleton (`LoadingFallback` variant `dialog`)
 * while its chunk loads. `null` is kept only where the content is invisible
 * when idle: a closed modal mounted at boot (its chunk preloads during
 * startup, and a visible fallback there caused a triple overlay flash on
 * every launch), and `UpdateOverlay`, which renders nothing unless an update
 * is in progress and owns that decision itself.
 */
const whenOpen = (open: boolean): React.ReactNode => (open ? <LoadingFallback variant="dialog" /> : null);

export interface AppOverlaysProps {
    userProfile: React.ComponentProps<typeof UserProfileManager>;
    dataCapture: React.ComponentProps<typeof DataCaptureModal> | null;
    entryNotHitCapture: React.ComponentProps<typeof EntryNotHitCaptureModal> | null;
    watchList: React.ComponentProps<typeof WatchListPanel>;
    jobs: React.ComponentProps<typeof JobsDrawer>;
    commandBar: React.ComponentProps<typeof CommandBarModal>;
    /** The Settings modal, rendered between the capture modals and the watch
     *  list — the same DOM (and so stacking) order the overlays always had. */
    children?: React.ReactNode;
}

/**
 * The app's lazy overlays, mounted OUTSIDE `<main>` (render-probe's rule).
 * Lifted out of `App` (O-105); every prop is the overlay's own, passed whole.
 */
export const AppOverlays: React.FC<AppOverlaysProps> = ({
    userProfile, dataCapture, entryNotHitCapture, watchList, jobs, commandBar, children,
}) => (
    <>
        {/* Desktop auto-update overlay. Renders null in the browser and
            whenever no update is in progress. */}
        <React.Suspense fallback={null}>
            <UpdateOverlay />
        </React.Suspense>
        {/* With no profile loaded the picker IS the first screen. */}
        <React.Suspense fallback={whenOpen(userProfile.isVisible)}>
            <UserProfileManager {...userProfile} />
        </React.Suspense>
        {dataCapture && (
            <React.Suspense fallback={whenOpen(true)}>
                <DataCaptureModal {...dataCapture} />
            </React.Suspense>
        )}
        {entryNotHitCapture && (
            <React.Suspense fallback={whenOpen(true)}>
                <EntryNotHitCaptureModal {...entryNotHitCapture} />
            </React.Suspense>
        )}
        {children}
        <React.Suspense fallback={whenOpen(watchList.isVisible)}>
            <WatchListPanel {...watchList} />
        </React.Suspense>
        {/* Activity drawer — the app's autonomous work that still exists:
            each skill's latest detached-eval verdict. Scheduled automations
            were removed on 2026-10-24. */}
        <React.Suspense fallback={whenOpen(jobs.open)}>
            <JobsDrawer {...jobs} />
        </React.Suspense>
        {/* The unified Ctrl+K command bar. */}
        <React.Suspense fallback={whenOpen(commandBar.open)}>
            <CommandBarModal {...commandBar} />
        </React.Suspense>
    </>
);

export interface RosterDialogsProps {
    newBot: React.ComponentProps<typeof NewBotDialog> | null;
    newGroup: React.ComponentProps<typeof NewGroupDialog> | null;
}

/** New Bot / New Group Chat dialogs, mounted only while open, so their chunk
 *  loads on the click — the skeleton answers it. (TeamDialog was removed —
 *  teams merged into groups; roles/instructions live on the member bots.) */
export const RosterDialogs: React.FC<RosterDialogsProps> = ({ newBot, newGroup }) => (
    <>
        {newBot && (
            <React.Suspense fallback={whenOpen(true)}>
                <NewBotDialog {...newBot} />
            </React.Suspense>
        )}
        {newGroup && (
            <React.Suspense fallback={whenOpen(true)}>
                <NewGroupDialog {...newGroup} />
            </React.Suspense>
        )}
    </>
);
