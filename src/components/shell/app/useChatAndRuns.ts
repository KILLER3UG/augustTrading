import { useCallback, useMemo, useRef } from 'react';
import { useAnalysisPipeline } from '../../../hooks/useAnalysisPipeline';
import { useBotPipelineBridge } from '../../../hooks/useBotPipelineBridge';
import { useChatModelPreference } from '../../../hooks/useChatModelPreference';
import { useConversationCompaction } from '../../../hooks/useConversationCompaction';
import { useJournalAutoRefresh } from '../../../hooks/useJournalAutoRefresh';
import { useOfflineQueueReplay } from '../../../hooks/useOfflineQueueReplay';
import { useScrollToMessageBridge } from '../../../hooks/useScrollToMessageBridge';
import { useTradeLogging } from '../../../hooks/useTradeLogging';
import type { LoggedTrade } from '../../../types';
import { useNavRail } from '../useNavRail';
import type { AppState } from './useAppState';

/** Sending a message, the trade log it writes to, and the chat model. */
export const useChatAndRuns = (state: AppState) => {
    const {
        toast, confirmDialog, isAnalysisInProgress, setIsAnalysisInProgress, setIsInsightGenerating,
        setIsAutoCaptureBusy, providerConfigs, readyProviders, activeConversationId, activeConversation, messages,
        messagesRef, updateMessages, setThreadSummary, moderatorProviderId, moderatorModel, isGlobalMemoryEnabled,
        isStrategiesEnabled, useAlgorithmicInsights, activeModelPairValue, memoryModel, moderatorConfig,
        effectiveMemoryConfig, currentHybridData, setCurrentHybridData, isOnline, wasOffline,
    } = state;

    // Hooks further up need to send before the function exists, so they get this fixed wrapper around a ref.
    type SendMessage = ReturnType<typeof useAnalysisPipeline>['handleSendMessage'];
    const handleSendMessageRef = useRef<SendMessage | null>(null);
    const stableHandleSendMessage = useCallback<SendMessage>((...args) => {
        const send = handleSendMessageRef.current;
        // The ref is filled during the same render. Only a caller that sends while React is still drawing gets here.
        if (!send) {
            throw new Error('handleSendMessage was called before the analysis pipeline was wired');
        }
        return send(...args);
    }, []);

    const { handleJournalAutoRefresh, regenerateFinalSummaryRef } = useJournalAutoRefresh();

    const {
        loggedTrades, setLoggedTrades, loggedTradesRef: liveLoggedTradesRef,
        tradeSummaries, setTradeSummaries,
        finalTradeSummary, setFinalTradeSummary,
        dataCaptureCandidate, setDataCaptureCandidate,
        confirmAutopilotOutcome,
        confirmAutopilotEntryNotHit,
        handleDataCaptureAuto,
        handleDataCaptureSkip,
        handleInitiateLogTrade,
        trackProposedTrade,
    } = useTradeLogging({
        messagesRef,
        updateMessages,
        activeConversationLeverage: activeConversation?.leverage,
        moderatorProviderId,
        moderatorModel,
        memoryModel,
        memoryConfig: effectiveMemoryConfig || moderatorConfig,
        useAlgorithmicInsights,
        setIsAutoCaptureBusy,
        setIsInsightGenerating,
        setCurrentHybridData,
        toast,
        onJournalAutoRefresh: handleJournalAutoRefresh,
    });

    const { scrollToMessageRef, pendingLocateRef, registerScrollToMessage } = useScrollToMessageBridge();
    const { isNavRailOpen, isNavOverlay, toggleNavRail, closeNavOverlay, railResize } = useNavRail();

    const { selectedChatModel, setSelectedChatModel, skillFormatPair } = useChatModelPreference(providerConfigs, readyProviders);

    // The pipeline asks these refs for the active bot. `useProfileAndRooms` fills them during the same render.
    const { botThreadStateRef, mailboxRef, getActiveBotForPipeline, handleBotReplyForPipeline } = useBotPipelineBridge();

    const {
        handleSendMessage,
        handleCancelAnalysis,
        handleClearChat,
    } = useAnalysisPipeline({
        messagesRef, updateMessages, activeConversation, activeConversationId,
        providerConfigs: readyProviders,
        selectedChatModel,
        memoryConfig: effectiveMemoryConfig,
        getActiveBot: getActiveBotForPipeline,
        onBotReply: handleBotReplyForPipeline,
        loggedTrades, currentHybridData,
        isGlobalMemoryEnabled, isStrategiesEnabled,
        isAnalysisInProgress, setIsAnalysisInProgress,
        toast, confirmDialog,
    });

    useConversationCompaction({
        activeConversationId,
        messages,
        existingSummary: activeConversation?.threadSummary,
        setThreadSummary,
        busy: isAnalysisInProgress,
        readyProviders, selectedChatModel, activeModelPairValue,
    });

    // The active trader for functions that outlive the render that made them. `useProfileAndRooms` writes it at every
    // render; the stored name only counts until then.
    const activeUsernameRef = useRef<string | null>(sessionStorage.getItem('activeUsername'));

    // The trades as they are now, for work that ends after this render. Some callers change the list and read it at once.
    const loggedTradesRef = useRef<LoggedTrade[]>(loggedTrades);
    loggedTradesRef.current = loggedTrades;

    const currentInsightIds = useMemo(() => tradeSummaries.map(s => s.id), [tradeSummaries]);

    useOfflineQueueReplay(isOnline, wasOffline, handleSendMessage);

    return {
        handleSendMessageRef, stableHandleSendMessage, handleJournalAutoRefresh, regenerateFinalSummaryRef,
        loggedTrades, setLoggedTrades, liveLoggedTradesRef, tradeSummaries, setTradeSummaries, finalTradeSummary,
        setFinalTradeSummary, dataCaptureCandidate, setDataCaptureCandidate, confirmAutopilotOutcome,
        confirmAutopilotEntryNotHit, handleDataCaptureAuto, handleDataCaptureSkip, handleInitiateLogTrade,
        trackProposedTrade, scrollToMessageRef, pendingLocateRef, registerScrollToMessage, isNavRailOpen,
        isNavOverlay, toggleNavRail, closeNavOverlay, railResize, selectedChatModel, setSelectedChatModel,
        skillFormatPair, botThreadStateRef, mailboxRef, handleSendMessage, handleCancelAnalysis, handleClearChat,
        activeUsernameRef, loggedTradesRef, currentInsightIds,
    };
};

export type ChatAndRuns = ReturnType<typeof useChatAndRuns>;
