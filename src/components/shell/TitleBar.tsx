import React from 'react';
import SidebarToggle from './SidebarToggle';
import { LayoutMiniToggle } from './LayoutSwitch';
import UpdateButton from '../shared/UpdateButton';
import WindowControls from './WindowControls';
import { registerTitleBarSlot, useTitleBarSlotClaimed } from './titleBarSlot';
import type { AppSurface } from '../../hooks/useSurface';

export interface TitleBarProps {
    surface: AppSurface;
    onSelectSurface: (surface: AppSurface) => void;
    navRailExpanded: boolean;
    onToggleNavRail: () => void;
}

/**
 * The desktop title bar: ONE 36px row, as in Claude and Codex desktop. The
 * Tauri window has no native decorations (`decorations: false` in
 * tauri.conf.json), so this row hosts the sidebar toggle, the `[D | C]`
 * layout switch, the brand mark, the update button and the window's own
 * caption buttons (`WindowControls`). Empty space drags the window
 * (`data-tauri-drag-region`), and double-clicking it maximizes.
 *
 * The middle is a slot (`titleBarSlot`): Analyze renders its ticker row into
 * it, so the desk has one bar, not a title bar with a header band under it.
 * While a surface holds the slot, the brand text steps aside for it.
 *
 * Returns `null` in standard browser/web mode.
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
            className="titlebar-drag electron-titlebar-bar relative z-titlebar flex shrink-0 items-center gap-2 bg-surface-page"
        >
            <div className="titlebar-no-drag flex shrink-0 items-center gap-1.5">
                <SidebarToggle expanded={navRailExpanded} onToggle={onToggleNavRail} />
                <LayoutMiniToggle surface={surface} onSelectSurface={onSelectSurface} />
                {!slotClaimed && (
                    <span className="pointer-events-none select-none pl-1.5 text-ui-2xs font-medium tracking-wide text-zinc-500">
                        August Trading
                    </span>
                )}
            </div>
            {/* The slot: empty, it is the bar's drag space; filled, the row
                inside marks its own gaps as drag space. A fixed min-width
                (not `auto`) lets a wide row shrink instead of pushing the
                window controls off. */}
            <div
                ref={registerTitleBarSlot}
                data-testid="titlebar-slot"
                data-tauri-drag-region
                className="flex min-w-4 flex-1 items-center self-stretch"
            />
            <div className="titlebar-no-drag flex shrink-0 items-center gap-2">
                <UpdateButton />
            </div>
            <WindowControls />
        </header>
    );
};

export default React.memo(TitleBar);
