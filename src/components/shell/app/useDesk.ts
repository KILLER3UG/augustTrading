import { useCallback, useMemo, useRef } from 'react';
import { useBackupSafety } from '../../../hooks/useBackupSafety';
import { useCommandBar } from '../../../hooks/useCommandBar';
import { useConversationHousekeeping } from '../../../hooks/useConversationHousekeeping';
import { useDecisionCardHandlers } from '../../../hooks/useDecisionCardHandlers';
import { useDeskNavigation } from '../../../hooks/useDeskNavigation';
import { useDockConversationSync } from '../../../hooks/useDockConversationSync';
import { useLearningHeartbeat } from '../../../hooks/useLearningHeartbeat';
import { usePaperJournalBridge } from '../../../hooks/usePaperJournalBridge';
import { useRunAnalysisFromChat } from '../../../hooks/useRunAnalysisFromChat';
import { useTradeImport } from '../../../hooks/useTradeImport';
import { useUserProfileLoader } from '../../../hooks/useUserProfileLoader';
import { useWatchAndAutopilot } from '../../../hooks/useWatchAndAutopilot';
import { useWatchSideEffects } from '../../../hooks/useWatchSideEffects';
import { useWorkspaceOpened } from '../../../hooks/useWorkspaceOpened';
import * as chatStore from '../../../services/trade/chatStore';
import type { Conversation, Message } from '../../../types';
import { isEmptyConversation } from '../../../utils/conversationUtils';
import type { AppState } from './useAppState';
import type { ChatAndRuns } from './useChatAndRuns';
import type { ProfileAndRooms } from './useProfileAndRooms';

/** Everything on the trading desk that needs the rest: pinned signals, decision cards, loading a trader, and moving between chats. */
export const useDesk = (state: AppState, runs: ChatAndRuns, profile: ProfileAndRooms) => {
    const {
        toast, confirmDialog, setIsUserModalOpen, setIsSettingsMenuVisible, isLoading, setIsLoading,
        isAnalysisInProgress, setIsWatchListVisible, providerConfigs, readyProviders, conversationHistory,
        setConversationHistory, activeConversationId, setActiveConversationId, activeConversation, messages,
        messagesRef, updateMessages, setGlobalMemory, setMemoryConfig, setMemoryModel, setIsGlobalMemoryEnabled,
        setIsStrategiesEnabled, setCustomInstructions, setIsHybridIntelligenceEnabled, setActiveFrameworks,
        setSummaryCharLimit, setSummarizationProvider, setSummarizationModel, setVisionModel,
        setUseAlgorithmicSummary, setUseAlgorithmicInsights, surface, setSurface, setSettingsSection,
    } = state;
    const {
        stableHandleSendMessage, loggedTrades, setLoggedTrades, liveLoggedTradesRef, setTradeSummaries,
        setFinalTradeSummary, confirmAutopilotOutcome, confirmAutopilotEntryNotHit, handleInitiateLogTrade,
        trackProposedTrade, scrollToMessageRef, pendingLocateRef, handleSendMessage, handleCancelAnalysis,
        activeUsernameRef, loggedTradesRef,
    } = runs;
    const {
        resetAppStateRef, activeUsername, setActiveUsername, setExistingUsernames, setActiveThread, bots,
        profileReadyRef, handleDeleteTrades, handleUpdateTradeOutcome, handleUpdateTradePnL, handleUpdateTradeEntry,
    } = profile;

    const startDeskChatRef = useRef<() => void>(() => {});
    const isConversationBlank = useCallback(
        (conv: Conversation) => isEmptyConversation(conv) && chatStore.isConversationEmptyInStore(conv.id),
        [],
    );
    const onNewConversationShortcut = useCallback(() => {
        startDeskChatRef.current();
    }, []);

    const {
        handleNewConversation,
        handleLoadConversation,
        handleDeleteConversationFromSidebar,
    } = useConversationHousekeeping({
        conversationHistory, setConversationHistory,
        activeConversation, activeConversationId, setActiveConversationId,
        updateMessages, handleCancelAnalysis,
        isConversationBlank,
        onNewConversationShortcut,
        confirmDialog, toast,
    });

    const confirmAutopilotRef = useRef<(messageId: string) => void>(() => {});

    const {
        autopilotResolutions, setAutopilotResolutions,
        handleToggleWatch,
        watchedSignals,
        watchOpenR,
        handleOpenWatchedSignal,
        runWatchListAction,
    } = useWatchAndAutopilot({
        messages, conversationHistory, loggedTrades,
        activeConversationId, activeConversation, updateMessages, messagesRef,
        stableHandleSendMessage, handleLoadConversation,
        setIsWatchListVisible,
        confirmAutopilotOutcome, confirmAutopilotEntryNotHit, handleInitiateLogTrade,
        confirmAutopilotRef, toast,
    });

    /** The messages with a pin. */
    const pinnedMessageIds = useMemo(
        () => new Set(messages.filter(m => m.watched).map(m => m.id)),
        [messages],
    );

    const handleImportTrades = useTradeImport(loggedTradesRef, setLoggedTrades);

    const decisionCards = useDecisionCardHandlers({
        messages, updateMessages, loggedTrades, liveLoggedTradesRef, loggedTradesRef, activeUsernameRef,
        trackProposedTrade, handleDeleteTrades, handleUpdateTradeOutcome, handleUpdateTradePnL, handleUpdateTradeEntry,
        setIsHybridIntelligenceEnabled, confirmDialog, toast,
    });

    /** The chat only keeps the id of a result and asks for the message here. */
    const getAnalysisMessage = useCallback(
        (messageId: string): Message | undefined => messages.find(m => m.id === messageId),
        [messages],
    );

    const handleRunAnalysisFromChat = useRunAnalysisFromChat({
        isAnalysisInProgress, readyProviders, handleSendMessage, activeConversationId,
    });

    const {
        tradeBotThread, commitDockBotTurn, commitSoloChatTurn, ensureDockTurnConversation, bindDockConversation,
    } = useDockConversationSync({
        conversationHistory, setConversationHistory, activeConversationId, setActiveConversationId,
        activeConversation, messages, updateMessages, handleLoadConversation, bots,
    });

    const {
        loadUserData,
        resetAppState: userProfileResetAppState,
    } = useUserProfileLoader({
        handleCancelAnalysis,
        providerConfigs,
        setConversationHistory,
        setActiveConversationId,
        setLoggedTrades,
        setTradeSummaries,
        setFinalTradeSummary,
        setGlobalMemory,
        setIsGlobalMemoryEnabled,
        setMemoryConfig,
        setMemoryModel,
        setActiveFrameworks,
        setSummaryCharLimit,
        setSummarizationProvider,
        setSummarizationModel,
        setVisionModel,
        setUseAlgorithmicSummary,
        setUseAlgorithmicInsights,
        setIsStrategiesEnabled,
        setCustomInstructions,
        setIsHybridIntelligenceEnabled,
        setAutopilotResolutions,
        setIsLoading,
        setActiveUsername,
        setExistingUsernames,
        setIsUserModalOpen,
        toast,
        profileReadyRef,
    });
    resetAppStateRef.current = userProfileResetAppState;

    const { openDeskConversation, startDeskChat, openSessionTurn, startDockNewChat } = useDeskNavigation({
        conversationHistory, surface, setSurface, setActiveThread, bindDockConversation,
        handleLoadConversation, handleStartNewConversation: handleNewConversation,
        scrollToMessageRef, pendingLocateRef, toast,
    });
    startDeskChatRef.current = () => startDeskChat();

    const { isCommandBarOpen, closeCommandBar, commandBarItems, executeCommandBarItem } = useCommandBar({
        conversationHistory, handleLoadConversation, startDeskChatRef, setSettingsSection, setIsSettingsMenuVisible,
    });

    useWatchSideEffects({
        messagesRef, setConversationHistory, setAutopilotResolutions, toast,
        confirmAutopilot: confirmAutopilotRef, activeUsername,
    });

    // A message sent while the workspace was still loading goes out now.
    useWorkspaceOpened(isLoading);

    // These belong to the session, whatever page is open.
    useLearningHeartbeat(activeUsername, loggedTrades);
    usePaperJournalBridge(activeUsername, setLoggedTrades);
    useBackupSafety({ activeUsername, activeUsernameRef, toast });

    return {
        handleDeleteConversationFromSidebar, autopilotResolutions, handleToggleWatch, watchedSignals, watchOpenR,
        handleOpenWatchedSignal, runWatchListAction, pinnedMessageIds, handleImportTrades, decisionCards,
        getAnalysisMessage, handleRunAnalysisFromChat, tradeBotThread, commitDockBotTurn, commitSoloChatTurn,
        ensureDockTurnConversation, loadUserData, openDeskConversation, startDeskChat,
        openSessionTurn, startDockNewChat, isCommandBarOpen, closeCommandBar, commandBarItems, executeCommandBarItem,
    };
};

export type Desk = ReturnType<typeof useDesk>;
