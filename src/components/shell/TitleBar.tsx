import React from 'react';
import SidebarToggle from './SidebarToggle';
import { LayoutMiniToggle } from './LayoutSwitch';
import UpdateButton from '../shared/UpdateButton';
import WindowControls from './WindowControls';
import { registerTitleBarSlot, useTitleBarSlotClaimed } from './titleBarSlot';
import type { AppSurface } from '../../hooks/useSurface';

interface TitleBarProps {
    surface: AppSurface;
    onSelectSurface: (surface: AppSurface) => void;
    navRailExpanded: boolean;
    onToggleNavRail: () => void;
}

/**
 * The title bar of the desktop app, which has no system frame: the button for the left column, the layout switch, the
 * name, updates, and the window's buttons. Empty areas move the window, a double click maximizes it. A page can put its
 * own header into the middle (`titleBarSlot`); the name is hidden then. Nothing in a browser.
 */
const TitleBar: React.FC<TitleBarProps> = ({
    surface,
    onSelectSurface,
    navRailExpanded,
    onToggleNavRail,
}) => {
    const slotClaimed = useTitleBarSlotClaimed();
    const isElectron = typeof window !== 'undefined' && window.electronAPI?.isElectron === true;
    if (!isElectron) return null;

    return (
        <header
            data-testid="desktop-titlebar"
            data-tauri-drag-region
            className="electron-titlebar-bar relative z-titlebar flex shrink-0 items-center gap-2 bg-surface-backdrop"
        >
            <div className="flex shrink-0 items-center gap-1.5">
                <SidebarToggle expanded={navRailExpanded} onToggle={onToggleNavRail} />
                <LayoutMiniToggle surface={surface} onSelectSurface={onSelectSurface} />
                {!slotClaimed && (
                    <span className="pointer-events-none select-none pl-1.5 text-ui-2xs font-medium tracking-wide text-zinc-500">
                        August Trading
                    </span>
                )}
            </div>
            {/* The middle. The fixed minimum width lets a long header shrink instead of pushing the window's buttons out. */}
            <div
                ref={registerTitleBarSlot}
                data-testid="titlebar-slot"
                data-tauri-drag-region
                className="flex min-w-4 flex-1 items-center self-stretch"
            />
            <div className="flex shrink-0 items-center gap-2">
                <UpdateButton />
            </div>
            <WindowControls />
        </header>
    );
};

export default React.memo(TitleBar);
