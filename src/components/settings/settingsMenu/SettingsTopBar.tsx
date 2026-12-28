import React from 'react';
import { ArrowLeft, ArrowRight, CloseIcon, PanelLeft } from '../../shared/Icons';
import { SettingsHelp } from './SettingsHelp';
import { entryOf, groupOf } from './settingsNav';
import type { SettingsNavigation } from './useSettingsNavigation';

interface SettingsTopBarProps {
    navigation: SettingsNavigation;
    sidebarCollapsed: boolean;
    onToggleSidebar: () => void;
    helpOpen: boolean;
    onToggleHelp: () => void;
    onClose: () => void;
}

/** The bar on top: the menu button, back and forward, where you are, help and close. */
export const SettingsTopBar: React.FC<SettingsTopBarProps> = ({ navigation, sidebarCollapsed, onToggleSidebar, helpOpen, onToggleHelp, onClose }) => {
    const { activeTab, goBack, goForward } = navigation;
    const activeEntry = entryOf(activeTab);
    const groupTitle = groupOf(activeTab)?.title;
    return (
        <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-hairline bg-surface-page px-3">
            <button
                type="button"
                onClick={onToggleSidebar}
                aria-label={sidebarCollapsed ? 'Show settings sidebar' : 'Hide settings sidebar'}
                aria-expanded={!sidebarCollapsed}
                data-testid="settings-sidebar-toggle"
                className="motion-press rounded-control p-1.5 text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
            >
                <PanelLeft className="h-4 w-4" aria-hidden="true" />
            </button>
            <span aria-hidden="true" className="mx-1 h-4 w-px bg-white/[0.08]" />
            <button type="button" onClick={goBack} disabled={!goBack} aria-label="Back"
                data-testid="settings-back"
                className="motion-press rounded-control p-1.5 text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 disabled:opacity-30">
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            </button>
            <button type="button" onClick={goForward} disabled={!goForward} aria-label="Forward"
                data-testid="settings-forward"
                className="motion-press rounded-control p-1.5 text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 disabled:opacity-30">
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
            <h2 id="settings-title" className="ml-2 min-w-0 flex-1 truncate text-ui-sm font-medium text-zinc-300">
                {/* Without the group when it has the same name as the page. */}
                {groupTitle && groupTitle !== activeEntry?.label && (
                    <>
                        <span className="text-zinc-600">{groupTitle}</span>
                        <span className="px-2 text-zinc-600">/</span>
                    </>
                )}
                {activeEntry?.label ?? 'Settings'}
            </h2>
            <div className="relative flex shrink-0 items-center gap-1">
                <button
                    type="button"
                    onClick={onToggleHelp}
                    aria-label="Settings help"
                    aria-expanded={helpOpen}
                    data-testid="settings-help"
                    title="Keyboard shortcuts and local storage notes"
                    className="motion-press flex h-7 w-7 items-center justify-center rounded-control text-ui-sm font-medium text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
                >
                    ?
                </button>
                <button
                    type="button"
                    onClick={onClose}
                    aria-label="Close settings"
                    className="motion-press rounded-control p-1.5 text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
                >
                    <CloseIcon className="h-4 w-4" aria-hidden="true" />
                </button>
                {helpOpen && <SettingsHelp />}
            </div>
        </div>
    );
};
