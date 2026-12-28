import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useConfirmDialog } from '../shared/ConfirmDialog';
import { LoadingFallback } from '../shared/LoadingFallback';
import type { SettingsMenuProps } from './settingsMenu/settingsMenuProps';
import type { SettingsSearchHit } from './settingsMenu/settingsNav';
import { SettingsSidebar } from './settingsMenu/SettingsSidebar';
import { SettingsTabBody } from './settingsMenu/SettingsTabBody';
import { SettingsTopBar } from './settingsMenu/SettingsTopBar';
import { useCloseSettings } from './settingsMenu/useCloseSettings';
import { useJumpToRow } from './settingsMenu/useJumpToRow';
import { useKeptTabState } from './settingsMenu/useKeptTabState';
import { useSettingsNavigation } from './settingsMenu/useSettingsNavigation';
import type { SettingsTab } from './settingsSections';
import { TellAugustBar } from './TellAugustBar';

export type { SettingsTab } from './settingsSections';

/** These tabs bring their own padding and scrolling. */
const FULL_BLEED_TABS: SettingsTab[] = ['prompts', 'instructions', 'strategies', 'journal', 'skills'];

/** The Settings window: a top bar, the menu on the left, the open page, and a field to ask August below. */
const SettingsMenu: React.FC<SettingsMenuProps> = (props) => {
    const { isVisible, renderSection } = props;
    const { confirm, ConfirmDialogComponent } = useConfirmDialog();
    const navigation = useSettingsNavigation(props);
    const { activeTab, changeTab } = navigation;
    const kept = useKeptTabState();
    const dialogRef = useFocusTrap<HTMLDivElement>(isVisible);
    const { requestClose, setIsDirty } = useCloseSettings(isVisible, props.onClose, confirm);
    const { contentRef, jumpToRow } = useJumpToRow(isVisible, activeTab);
    const [query, setQuery] = useState('');
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [helpOpen, setHelpOpen] = useState(false);

    // index.css moves the short messages out of the way while this window is open.
    useEffect(() => {
        if (!isVisible) return;
        document.body.setAttribute('data-settings-open', 'true');
        return () => document.body.removeAttribute('data-settings-open');
    }, [isVisible]);

    const jumpTo = useCallback((hit: SettingsSearchHit): void => {
        changeTab(hit.tab);
        setQuery('');
        jumpToRow(hit.label);
        setHelpOpen(false);
    }, [changeTab, jumpToRow]);

    if (!isVisible) return null;

    return (
        <>
            <div className="motion-backdrop-in fixed inset-0 z-modal bg-black/70" onClick={requestClose} aria-hidden="true" />
            <div
                ref={dialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby="settings-title"
                data-testid="settings-window"
                className="motion-modal-in fixed left-1/2 top-1/2 z-modal flex h-[min(88vh,900px)] w-[min(1080px,96vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-card border border-hairline bg-surface-panel shadow-elevated"
            >
                <SettingsTopBar
                    navigation={navigation}
                    sidebarCollapsed={sidebarCollapsed}
                    onToggleSidebar={() => setSidebarCollapsed(v => !v)}
                    helpOpen={helpOpen}
                    onToggleHelp={() => setHelpOpen(v => !v)}
                    onClose={requestClose}
                />

                <div className="relative flex min-h-0 flex-1">
                    <SettingsSidebar
                        collapsed={sidebarCollapsed}
                        activeTab={activeTab}
                        onSelect={changeTab}
                        query={query}
                        onQuery={setQuery}
                        onJump={jumpTo}
                        tradeCount={props.loggedTrades?.length ?? 0}
                        onClose={requestClose}
                    />
                    <div
                        ref={contentRef}
                        role="region"
                        aria-label="Settings content"
                        data-testid="settings-content-pane"
                        className={`min-h-0 min-w-0 flex-1 bg-surface-page custom-scrollbar ${
                            renderSection ? 'overflow-hidden' : 'overflow-y-auto p-4 md:p-6'
                        }`}
                    >
                        <div className="flex min-h-0 h-full flex-col">
                            {renderSection?.() ?? (
                                <div key={activeTab} className="h-full min-h-0 overflow-y-auto custom-scrollbar">
                                    <div
                                        className={`mx-auto w-full max-w-[860px] motion-page ${
                                            FULL_BLEED_TABS.includes(activeTab) ? 'overflow-hidden' : 'p-6 md:p-8'
                                        }`}
                                    >
                                        <Suspense fallback={<LoadingFallback variant="panel" />}>
                                            <SettingsTabBody
                                                activeTab={activeTab}
                                                menu={props}
                                                kept={kept}
                                                onSelectTab={changeTab}
                                                onDirty={setIsDirty}
                                            />
                                        </Suspense>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                </div>

                {/* Inside the window, so that it disappears with it. */}
                <TellAugustBar onSent={props.onAskAugust} />
            </div>
            {ConfirmDialogComponent}
        </>
    );
};

export default React.memo(SettingsMenu);
