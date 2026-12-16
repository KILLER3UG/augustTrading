import React from 'react';
import SidebarToggle from './SidebarToggle';
import { LayoutMiniToggle } from './LayoutSwitch';
import UpdateButton from '../shared/UpdateButton';
import WindowControls from './WindowControls';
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
 * Returns `null` in standard browser/web mode.
 */
const TitleBar: React.FC<TitleBarProps> = ({
    surface,
    onSelectSurface,
    navRailExpanded,
    onToggleNavRail,
}) => {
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
                <span className="pointer-events-none select-none pl-1.5 text-ui-2xs font-medium tracking-wide text-zinc-500">
                    August Trading
                </span>
            </div>
            <div className="min-w-4 flex-1 self-stretch" aria-hidden="true" data-tauri-drag-region />
            <div className="titlebar-no-drag flex shrink-0 items-center gap-2">
                <UpdateButton />
            </div>
            <WindowControls />
        </header>
    );
};

export default React.memo(TitleBar);
