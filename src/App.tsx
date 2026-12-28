import React from 'react';
import { AppWindows } from './components/shell/app/AppWindows';
import { MainPage } from './components/shell/app/MainPage';
import { NavigationColumn } from './components/shell/app/NavigationColumn';
import { NewBotAndRoom } from './components/shell/app/NewBotAndRoom';
import { useApp } from './components/shell/app/useApp';
import { SurfaceSkeleton } from './components/shell/SurfaceOutlet';
import TitleBar from './components/shell/TitleBar';
import { reapplyIdleMotionClass } from './services/desk/idleMotion';

// Before the first drawing, so that a trader who switched motion off never sees any.
reapplyIdleMotionClass();

const UtilityRail = React.lazy(() => import('./components/shell/UtilityRail'));

/** The app: windows on top, then the title bar, the navigation, the page and the rail on the right. */
const App: React.FC = () => {
    const app = useApp();
    const { isNavRailOpen, isNavOverlay, utilityRailOpen } = app;
    return (
        // Each window that loads later has its own placeholder. This one is only for the frame itself.
        <React.Suspense fallback={<SurfaceSkeleton />}>
            <div className="flex flex-col bg-surface-backdrop text-zinc-100 font-sans h-full overflow-hidden">
                <AppWindows app={app} />
                <TitleBar
                    surface={app.surface}
                    onSelectSurface={app.selectSurface}
                    navRailExpanded={isNavRailOpen}
                    onToggleNavRail={app.toggleNavRail}
                />
                <div className="flex-1 flex flex-row min-h-0">
                    {isNavRailOpen && <NavigationColumn app={app} />}
                    <main className={`relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-hairline bg-surface-page ${isNavRailOpen && !isNavOverlay ? 'mt-2 rounded-tl-sheet border-l' : ''}`}>
                        <MainPage app={app} />
                    </main>
                    {/* Beside the page, not in it, so that it never changes the page's own layout. */}
                    {utilityRailOpen && (
                        <React.Suspense fallback={null}>
                            <UtilityRail
                                open={utilityRailOpen}
                                onOpenChange={app.setUtilityRailOpen}
                                onOpenChart={() => app.setSurface('trade')}
                                onOpenTradeLog={() => app.openSettingsAt('journal')}
                                username={app.activeUsername}
                            />
                        </React.Suspense>
                    )}
                </div>
                <NewBotAndRoom app={app} />
            </div>
        </React.Suspense>
    );
};

export default App;
