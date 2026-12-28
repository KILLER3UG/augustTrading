import React from 'react';
import * as chatStore from '../../../services/trade/chatStore';
import ShellRail from '../ShellRail';
import { isDesktopShell } from '../../../services/infrastructure/runtimePlatform';
import type { AppParts } from './useApp';

/** The column on the left. It is the same on every page, so that its buttons never move. */
export const NavigationColumn: React.FC<{ app: AppParts }> = ({ app }) => {
    const {
        setIsSettingsMenuVisible, setIsWatchListVisible, setIsJobsDrawerVisible, conversationHistory,
        activeConversationId, surface, selectSurface, openSettingsAt, isNavOverlay, toggleNavRail, closeNavOverlay,
        railResize, handleClearChat, activeUsername, saveStatus, handleDeleteConversationFromSidebar, loadUserData,
        openDeskConversation, startDeskChat,
    } = app;

    /** Types /doctor into the chat, which checks the app and says what is wrong. */
    const runDoctor = (): void => {
        chatStore.queuePendingSlashCommand('/doctor');
        if (surface !== 'trade' && surface !== 'agents') selectSurface('trade');
        window.dispatchEvent(new CustomEvent('august:run-slash', { detail: { command: '/doctor' } }));
    };

    return (
        <ShellRail
            surface={surface}
            onSelectSurface={selectSurface}
            onNewChat={() => startDeskChat()}
            conversations={conversationHistory}
            activeConversationId={activeConversationId}
            onOpenConversation={openDeskConversation}
            onDeleteConversation={handleDeleteConversationFromSidebar}
            onClearConversation={(id) => { void handleClearChat(id); }}
            activeUsername={activeUsername}
            onOpenSettings={() => setIsSettingsMenuVisible(true)}
            onOpenCustomize={() => openSettingsAt('memory')}
            onOpenWatches={() => setIsWatchListVisible(true)}
            onOpenActivity={() => setIsJobsDrawerVisible(true)}
            onRunDoctor={runDoctor}
            onSwitchProfile={() => openSettingsAt('profile')}
            onSelectProfile={(u) => { void loadUserData(u); }}
            width={railResize.width}
            isResizing={railResize.isResizing}
            onResizeStart={railResize.startResize}
            onResizeReset={railResize.resetWidth}
            onCollapse={toggleNavRail}
            saveStatus={saveStatus}
            overlay={isNavOverlay}
            onCloseOverlay={closeNavOverlay}
            hideTopControls={isDesktopShell()}
        />
    );
};
