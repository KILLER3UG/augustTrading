import React from 'react';
import { AskUserInputCard } from '../../shared/AskUserInputCard';
import { AppOverlays } from '../AppOverlays';
import SearchDrawer from '../SearchDrawer';
import { SettingsWindow } from './SettingsWindow';
import type { AppParts } from './useApp';

/** Every window above the page. Only the open ones are loaded, apart from Settings. */
export const AppWindows: React.FC<{ app: AppParts }> = ({ app }) => {
    const {
        ConfirmDialogComponent, isUserModalOpen, setIsUserModalOpen, isLoading, isAutoCaptureBusy, isWatchListVisible,
        setIsWatchListVisible, isJobsDrawerVisible, setIsJobsDrawerVisible, activeConversationId,
        dataCaptureCandidate, setDataCaptureCandidate, handleDataCaptureAuto, handleDataCaptureSkip, activeUsername,
        existingUsernames, handleImportData, handleDeleteUser, autopilotResolutions, handleToggleWatch,
        watchedSignals, handleOpenWatchedSignal, runWatchListAction, loadUserData, openSessionTurn, isCommandBarOpen,
        closeCommandBar, commandBarItems, executeCommandBarItem,
    } = app;
    return (
        <>
            {ConfirmDialogComponent}
            <AppOverlays
                userProfile={{
                    isVisible: isUserModalOpen, isLoading, onUserSelect: loadUserData, existingUsers: existingUsernames,
                    onImportProfile: handleImportData, onDeleteUser: handleDeleteUser, onClose: () => setIsUserModalOpen(false),
                }}
                dataCapture={dataCaptureCandidate && {
                    message: dataCaptureCandidate.message,
                    outcome: dataCaptureCandidate.outcome,
                    onClose: () => setDataCaptureCandidate(null),
                    onAutoCapture: handleDataCaptureAuto,
                    onSkip: handleDataCaptureSkip,
                    isCapturing: isAutoCaptureBusy,
                }}
                watchList={{
                    isVisible: isWatchListVisible,
                    onClose: () => setIsWatchListVisible(false),
                    signals: watchedSignals,
                    activeConversationId,
                    autopilotResolutions,
                    onToggleWatch: handleToggleWatch,
                    onOpenSignal: handleOpenWatchedSignal,
                    onConfirmAutopilot: (messageId, conversationId) => runWatchListAction(conversationId, { type: 'autopilot', messageId }),
                }}
                jobs={{ open: isJobsDrawerVisible, onClose: () => setIsJobsDrawerVisible(false) }}
                commandBar={{ open: isCommandBarOpen, onClose: closeCommandBar, items: commandBarItems, onExecute: executeCommandBarItem }}
            >
                <SettingsWindow app={app} />
            </AppOverlays>
            <SearchDrawer activeUsername={activeUsername} onOpenTurn={openSessionTurn} />
            {/* August's question to the trader, above the composer on every page. */}
            <AskUserInputCard />
        </>
    );
};
