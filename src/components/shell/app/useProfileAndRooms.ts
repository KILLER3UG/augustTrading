import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useAgentBridge } from '../../../hooks/useAgentBridge';
import { useAgentThreads } from '../../../hooks/useAgentThreads';
import { useAppEventRoutes } from '../../../hooks/useAppEventRoutes';
import { useProfilePersistence } from '../../../hooks/useProfilePersistence';
import { useProfileSwitchCleanup } from '../../../hooks/useProfileSwitchCleanup';
import { useTradeJournalActions } from '../../../hooks/useTradeJournalActions';
import { useUserProfiles } from '../../../hooks/useUserProfiles';
import { useWatchNotifications } from '../../../hooks/useWatchNotifications';
import { setHybridIntelligenceMirror } from '../../../services/trade/aiSettingProposal';
import { latestChartVerdict } from '../../../services/trade/chartData';
import { useAppShortcuts } from '../useAppShortcuts';
import { useGroupRooms } from '../useGroupRooms';
import type { AppState } from './useAppState';
import type { ChatAndRuns } from './useChatAndRuns';

/** The active trader, their bots and rooms, saving, and what can be done with the journal. */
export const useProfileAndRooms = (state: AppState, runs: ChatAndRuns) => {
    const {
        toast, confirmDialog, isUserModalOpen, setIsUserModalOpen, isSettingsMenuVisible, setIsSettingsMenuVisible,
        isAnalysisInProgress, isSummaryInProgress, setIsSummaryInProgress, isWatchListVisible, setIsWatchListVisible,
        providerConfigs, readyProviders, handleUpdateProvider, conversationHistory, activeConversationId, messages,
        messagesRef, updateMessages, globalMemory, isGlobalMemoryEnabled, setIsGlobalMemoryEnabled,
        isStrategiesEnabled, setIsStrategiesEnabled, customInstructions, setCustomInstructions,
        isHybridIntelligenceEnabled, setIsHybridIntelligenceEnabled, activeFrameworks, summaryCharLimit,
        setSummaryCharLimit, summarizationProvider, summarizationModel, visionModel, useAlgorithmicSummary,
        setUseAlgorithmicSummary, useAlgorithmicInsights, setUseAlgorithmicInsights, memoryModel, moderatorConfig,
        effectiveMemoryConfig, surface, setSurface, selectSurface,
    } = state;
    const {
        handleSendMessageRef, handleJournalAutoRefresh, regenerateFinalSummaryRef, loggedTrades, setLoggedTrades,
        liveLoggedTradesRef, tradeSummaries, setTradeSummaries, finalTradeSummary, setFinalTradeSummary,
        toggleNavRail, selectedChatModel, setSelectedChatModel, botThreadStateRef, mailboxRef, handleSendMessage,
        handleCancelAnalysis, activeUsernameRef, loggedTradesRef,
    } = runs;

    const resetAppStateRef = useRef<((usernameToSave?: string | null) => Promise<void>) | null>(null);
    const resetAppState = useCallback((usernameToSave?: string | null) => {
        return resetAppStateRef.current ? resetAppStateRef.current(usernameToSave) : Promise.resolve();
    }, []);

    const {
        activeUsername, setActiveUsername,
        existingUsernames, setExistingUsernames,
        saveStatus, setSaveStatus,
        handleImportData,
        handleDeleteUser,
        handleSwitchUser,
        handleExportData,
    } = useUserProfiles({
        resetAppState,
        setIsUserModalOpen,
        setIsSettingsVisible: setIsSettingsMenuVisible,
        toast,
        confirmDialog,
    });

    // The second of two writers: the first value came from the session. Every hook from here on reads this one.
    activeUsernameRef.current = activeUsername ?? null;

    useProfileSwitchCleanup(activeUsername, activeUsernameRef.current);

    const {
        activeThread, setActiveThread,
        bots, groups,
        isNewBotOpen, setIsNewBotOpen,
        isNewGroupOpen, setIsNewGroupOpen,
        groupEditTarget, setGroupEditTarget,
        createBot, createGroup, updateGroupMembers,
        deleteGroup,
    } = useAgentThreads({
        activeUsername, setSelectedChatModel, confirmDialog,
    });

    const { mailbox, renderGroupSurface } = useGroupRooms({
        activeThread, bots, groups, messages, messagesRef, updateMessages, providerConfigs, activeUsername,
        isHybridIntelligenceEnabled, setIsHybridIntelligenceEnabled, loggedTradesRef,
        setGroupEditTarget, setIsNewGroupOpen, deleteGroup,
    });
    mailboxRef.current = mailbox;
    botThreadStateRef.current = { thread: activeThread, bots };
    /** The newest result with a plan. The chart draws its entry, stop and targets. */
    const chartVerdict = useMemo(() => latestChartVerdict(messages), [messages]);

    useAppShortcuts({
        isAnalysisInProgress, handleCancelAnalysis, toast,
        isSettingsMenuVisible, isUserModalOpen, isWatchListVisible, setIsWatchListVisible,
        setIsSettingsMenuVisible, selectSurface, toggleNavRail, surface,
    });
    useWatchNotifications(toast);

    // True once this trader's data is loaded. Nothing may be saved before that, or it would overwrite their data with
    // nothing. `useDesk` loads it and sets this.
    const profileReadyRef = useRef(false);
    useAgentBridge(liveLoggedTradesRef, profileReadyRef, conversationHistory, {
        hybridIntelligence: [isHybridIntelligenceEnabled, setIsHybridIntelligenceEnabled], globalMemory: [isGlobalMemoryEnabled, setIsGlobalMemoryEnabled], strategyBooks: [isStrategiesEnabled, setIsStrategiesEnabled],
        algorithmicSummary: [useAlgorithmicSummary, setUseAlgorithmicSummary], algorithmicInsights: [useAlgorithmicInsights, setUseAlgorithmicInsights], summaryCharLimit: [summaryCharLimit, setSummaryCharLimit], customInstructions: [customInstructions, setCustomInstructions], chatModel: [selectedChatModel, setSelectedChatModel], providers: providerConfigs, updateProvider: handleUpdateProvider,
    });

    useProfilePersistence({
        activeUsername, activeConversationId, setSaveStatus, toast, profileReadyRef,
        conversationHistory, loggedTrades, tradeSummaries,
        finalTradeSummary, globalMemory,
        memoryConfig: effectiveMemoryConfig, memoryModel,
        isAnalysisInProgress,
        activeFrameworks, summaryCharLimit, summarizationProvider, summarizationModel,
        visionModel, isGlobalMemoryEnabled, isStrategiesEnabled,
        customInstructions,
        isHybridIntelligenceEnabled, useAlgorithmicSummary, useAlgorithmicInsights,
    });

    useAppEventRoutes({ toast, handleJournalAutoRefresh, setIsSettingsMenuVisible, setSurface });

    handleSendMessageRef.current = handleSendMessage;

    const {
        handleDeleteTrades,
        handleRestoreTrades,
        handleClearAllTrades,
        handleManualInsightsUpdate,
        handleUpdateTradeOutcome,
        handleUpdateTradePnL,
        handleUpdateTradeEntry,
        handleRegenerateFinalSummary,
    } = useTradeJournalActions({
        loggedTrades, setLoggedTrades,
        tradeSummaries, setTradeSummaries,
        finalTradeSummary, setFinalTradeSummary,
        activeUsernameRef,
        confirmDialog, toast,
        handleJournalAutoRefresh, regenerateFinalSummaryRef,
        isSummaryInProgress, setIsSummaryInProgress,
        memoryConfig: effectiveMemoryConfig, moderatorConfig, readyProviders,
        useAlgorithmicInsights, summaryCharLimit,
    });

    // August's tools can't read React state, and a proposal card must show whether this is on.
    useEffect(() => {
        setHybridIntelligenceMirror(isHybridIntelligenceEnabled);
    }, [isHybridIntelligenceEnabled]);

    return {
        resetAppStateRef, activeUsername, setActiveUsername, existingUsernames, setExistingUsernames, saveStatus,
        handleImportData, handleDeleteUser, handleSwitchUser, handleExportData, setActiveThread, bots, groups,
        isNewBotOpen, setIsNewBotOpen, isNewGroupOpen, setIsNewGroupOpen, groupEditTarget, setGroupEditTarget,
        createBot, createGroup, updateGroupMembers, renderGroupSurface, chartVerdict, profileReadyRef,
        handleDeleteTrades, handleRestoreTrades, handleClearAllTrades, handleManualInsightsUpdate,
        handleUpdateTradeOutcome, handleUpdateTradePnL, handleUpdateTradeEntry, handleRegenerateFinalSummary,
    };
};

export type ProfileAndRooms = ReturnType<typeof useProfileAndRooms>;
