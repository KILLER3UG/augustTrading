import React from 'react';
import { LoadingFallback } from '../shared/LoadingFallback';

// Windows that aren't always needed. Each loads only when it is used.
const UserProfileManager = React.lazy(() => import('../settings/UserProfileManager'));
const WatchListPanel = React.lazy(() => import('../analysis/WatchListPanel'));
const JobsDrawer = React.lazy(() => import('../settings/JobsDrawer'));
const CommandBarModal = React.lazy(() => import('./CommandBarModal'));
// (LogTradeModal was removed — the capture flow uses DataCaptureModal.)
const DataCaptureModal = React.lazy(() => import('../modals/DataCaptureModal').then(m => ({ default: m.DataCaptureModal })));
const UpdateOverlay = React.lazy(() => import('../shared/UpdateOverlay'));
const NewBotDialog = React.lazy(() => import('../chat/NewBotDialog'));
const NewGroupDialog = React.lazy(() => import('../chat/NewGroupDialog'));

/**
 * While a visible window loads, a placeholder shows. Closed windows and `UpdateOverlay` show nothing, or something
 * would flash at every start.
 */
const whenOpen = (open: boolean): React.ReactNode => (open ? <LoadingFallback variant="dialog" /> : null);

interface AppOverlaysProps {
    userProfile: React.ComponentProps<typeof UserProfileManager>;
    dataCapture: React.ComponentProps<typeof DataCaptureModal> | null;
    watchList: React.ComponentProps<typeof WatchListPanel>;
    jobs: React.ComponentProps<typeof JobsDrawer>;
    commandBar: React.ComponentProps<typeof CommandBarModal>;
    /** The Settings window. Its place here decides what lies over it. */
    children?: React.ReactNode;
}

/** All windows of the app. They must be outside `<main>`. */
export const AppOverlays: React.FC<AppOverlaysProps> = ({
    userProfile, dataCapture, watchList, jobs, commandBar, children,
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
        {children}
        <React.Suspense fallback={whenOpen(watchList.isVisible)}>
            <WatchListPanel {...watchList} />
        </React.Suspense>
        {/* What August did in the background: the last test of each skill */}
        <React.Suspense fallback={whenOpen(jobs.open)}>
            <JobsDrawer {...jobs} />
        </React.Suspense>
        {/* The unified Ctrl+K command bar. */}
        <React.Suspense fallback={whenOpen(commandBar.open)}>
            <CommandBarModal {...commandBar} />
        </React.Suspense>
    </>
);

interface RosterDialogsProps {
    newBot: React.ComponentProps<typeof NewBotDialog> | null;
    newGroup: React.ComponentProps<typeof NewGroupDialog> | null;
}

/** The windows for a new bot or group. They load on the click. */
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
