
import React, { useState, useRef, useCallback, useMemo } from 'react';
import { reapplyIdleMotionClass } from './services/desk/idleMotion';

// Apply the user's persisted stillness preference to <body> on app startup,
// before the first running row can paint.
reapplyIdleMotionClass();
import { Message, TradeOutcome, Conversation, LoggedTrade } from './types';
import { useUserProfileLoader } from './hooks/useUserProfileLoader';
import { useTradeJournalActions } from './hooks/useTradeJournalActions';
import { useProfilePersistence } from './hooks/useProfilePersistence';
import { useConversationHousekeeping } from './hooks/useConversationHousekeeping';
import { useAgentThreads } from './hooks/useAgentThreads';
import { useWatchAndAutopilot } from './hooks/useWatchAndAutopilot';
import { useDecisionCardHandlers } from './hooks/useDecisionCardHandlers';
import { useDockConversationSync } from './hooks/useDockConversationSync';
import { setHybridIntelligenceMirror } from './services/trade/aiSettingProposal';
import { setWorkspaceLayout } from './utils/workspaceLayout';
import * as chatStore from './services/trade/chatStore';
import { latestChartVerdict } from './services/trade/chartData';
import { useToastActions } from './components/shared/Toast';
import { useConfirmDialog } from './components/shared/ConfirmDialog';
import { useProviderConfigs } from './hooks/useProviderConfigs';
import { useAppSettings } from './hooks/useAppSettings';
import { AskUserInputCard } from './components/shared/AskUserInputCard';
import SurfaceOutlet, { SurfaceSkeleton } from './components/shell/SurfaceOutlet';
import { LoadingFallback } from './components/shared/LoadingFallback';
import { AppOverlays, RosterDialogs } from './components/shell/AppOverlays';
import SearchDrawer from './components/shell/SearchDrawer';
import { useGroupRooms } from './components/shell/useGroupRooms';
import { renderSettingsSection as renderSettingsSectionFor } from './components/settings/settingsSectionRenderer';
import { useSettingsModalRoute } from './components/settings/useSettingsModalRoute';
import { isEmptyConversation } from './utils/conversationUtils';
import { groupDisplayName } from './services/agents/agentRoster';
import useNetworkStatus from './hooks/useNetworkStatus';
import { useLearningHeartbeat } from './hooks/useLearningHeartbeat';
import { useUIState } from './hooks/useUIState';
import { useConversations } from './hooks/useConversations';
import { useMarketData } from './hooks/useMarketData';
import { useTradeLogging } from './hooks/useTradeLogging';
import { useAnalysisPipeline } from './hooks/useAnalysisPipeline';
import { useUserProfiles } from './hooks/useUserProfiles';
import { useWatchSideEffects } from './hooks/useWatchSideEffects';
import { useBackupSafety } from './hooks/useBackupSafety';
import { useSurfaceRouter } from './hooks/useSurfaceRouter';
import type { AppSurface } from './hooks/useSurface';
import type { TradeMode } from './components/trade/workspace/tradeMode';
import ShellRail from './components/shell/ShellRail';
import TitleBar from './components/shell/TitleBar';
import { useNavRail } from './components/shell/useNavRail';
import { useAppShortcuts } from './components/shell/useAppShortcuts';
import { useModelCatalogRefresh } from './hooks/useModelCatalogRefresh';
import { useActiveModelConfigs } from './hooks/useActiveModelConfigs';
import { useNotebookReviewTrigger } from './hooks/useNotebookReviewTrigger';
import { useAgentBridge } from './hooks/useAgentBridge';
import { useChatModelPreference } from './hooks/useChatModelPreference';
import { useBotPipelineBridge } from './hooks/useBotPipelineBridge';
import { useConversationCompaction } from './hooks/useConversationCompaction';
import { useOfflineQueueReplay } from './hooks/useOfflineQueueReplay';
import { useProfileSwitchCleanup } from './hooks/useProfileSwitchCleanup';
import { useWorkspaceOpened } from './hooks/useWorkspaceOpened';
import { useJournalAutoRefresh } from './hooks/useJournalAutoRefresh';
import { useScrollToMessageBridge } from './hooks/useScrollToMessageBridge';
import { useWatchNotifications } from './hooks/useWatchNotifications';
import { usePaperJournalBridge } from './hooks/usePaperJournalBridge';
import { useTradeImport } from './hooks/useTradeImport';
import { useRunAnalysisFromChat } from './hooks/useRunAnalysisFromChat';
import { useDeskNavigation } from './hooks/useDeskNavigation';
import { useCommandBar } from './hooks/useCommandBar';
import { useAppEventRoutes } from './hooks/useAppEventRoutes';

const SettingsMenu = React.lazy(() => import('./components/settings/SettingsMenu'));
const UtilityRail = React.lazy(() => import('./components/shell/UtilityRail'));

/**
 * The app shell: it owns the cross-surface state and wires the hooks that hold
 * each concern (O-105 split it out of one ~2,300-line component). What stays
 * here is the wiring itself — the order the hooks run in, and the refs written
 * during render that bridge a hook to a function declared after it (see
 * docs/engineering/conventions.md, "two idioms that look like mistakes").
 */
const App: React.FC = () => {
    const toast = useToastActions();
    const { confirm: confirmDialog, ConfirmDialogComponent } = useConfirmDialog();

    // UI visibility and progress state (hooks/useUIState.ts)
    const {
        isUserModalOpen, setIsUserModalOpen,
        isSettingsMenuVisible, setIsSettingsMenuVisible,
        isLoading, setIsLoading,
        isHybridLoading, setIsHybridLoading,
        isAnalysisInProgress, setIsAnalysisInProgress,
        isSummaryInProgress, setIsSummaryInProgress,
        setIsInsightGenerating,
        isAutoCapturing, setIsAutoCapturing,
        isEntryNotHitCapturing, setIsEntryNotHitCapturing,
        isAutoCaptureBusy, setIsAutoCaptureBusy,
        isEntryNotHitCaptureBusy, setIsEntryNotHitCaptureBusy,
        isRateLimited, setIsRateLimited,
    } = useUIState();
    const [isWatchListVisible, setIsWatchListVisible] = useState(false);
    /** The collapsed-by-default Utility Rail, opened from the header bar's
     *  panel-toggle icon. One state, two homes: the header button and the rail. */
    const [utilityRailOpen, setUtilityRailOpen] = useState(false);
    /** Background-jobs drawer (status-stack pattern). */
    const [isJobsDrawerVisible, setIsJobsDrawerVisible] = useState(false);

    // Provider configuration (API keys, base URLs, custom providers), plus the
    // display/lookup maps derived from that catalog — see useProviderConfigs.
    const {
        configs: providerConfigs,
        isLoaded: providerConfigsLoaded,
        readyProviders,
        modelIdToName,
        handleUpdateProvider,
        handleAddCustomProvider,
        handleRemoveProvider,
        handleToggleProvider: handleToggleProviderConfig,
        handleAddModel,
        handleRemoveModel,
        handleUpdateModel,
    } = useProviderConfigs();

    // Background model-catalog refresh: every dropdown (composer, bots,
    // team seats) stays on the provider's CURRENT model list.
    const { refreshNow: refreshModelCatalog } = useModelCatalogRefresh(providerConfigs, handleUpdateProvider);

    // Conversation state, derived values, and handlers (hooks/useConversations.ts)
    const {
        conversationHistory, setConversationHistory,
        activeConversationId, setActiveConversationId,
        activeConversation, messages, messagesRef,
        updateMessages, setThreadSummary, parkConversationRows,
        selectedOcrModel,
        moderatorProviderId, moderatorModel,
    } = useConversations();

    // AI analysis settings (memory, instructions, summarization, lens).
    // The setters stay wired to the profile loader (they restore stored
    // settings on load); the PICKERS are gone — the composer's single active
    // model leads, the stored values are legacy fallbacks.
    const {
        globalMemory, setGlobalMemory,
        memoryConfig, setMemoryConfig,
        memoryModel: storedMemoryModel, setMemoryModel,
        isGlobalMemoryEnabled, setIsGlobalMemoryEnabled,
        isStrategiesEnabled, setIsStrategiesEnabled,
        customInstructions, setCustomInstructions,
        isHybridIntelligenceEnabled, setIsHybridIntelligenceEnabled,
        activeFrameworks, setActiveFrameworks,
        summaryCharLimit, setSummaryCharLimit,
        summarizationProvider, setSummarizationProvider,
        summarizationModel, setSummarizationModel,
        visionModel, setVisionModel,
        useAlgorithmicSummary, setUseAlgorithmicSummary,
        useAlgorithmicInsights, setUseAlgorithmicInsights,
    } = useAppSettings();

    // SINGLE ACTIVE MODEL: memory, review, insights and vision all follow the
    // composer's pick (hooks/useActiveModelConfigs.ts).
    const { activeModelPairValue, memoryModel, moderatorConfig, effectiveMemoryConfig, visionConfig } = useActiveModelConfigs({
        readyProviders, memoryConfig, storedMemoryModel, visionModel, selectedOcrModel,
    });
    useNotebookReviewTrigger(effectiveMemoryConfig, readyProviders, toast);

    // Surface + URL routing and the journal deep-link (hooks/useSurfaceRouter.ts).
    const {
        surface, setSurface,
        journalTab,
        journalOpenNonce,
        handleSurfaceSelect, openJournal,
    } = useSurfaceRouter({
        isSettingsMenuVisible, setIsSettingsMenuVisible,
        isWatchListVisible, setIsWatchListVisible,
    });
    /** The rail's and the Alt+N chords' one entry point. Every surface is a
     *  destination of its own now, so there is no landing-tab to steer here. */
    const selectSurface = useCallback((next: AppSurface) => {
        // Analyze opens the DESK layout, Agents the CHAT focus view — the same
        // workspace, one state tree, the layout mode is the difference.
        setWorkspaceLayout(next === 'agents' ? 'chat' : 'desk');
        handleSurfaceSelect(next);
    }, [handleSurfaceSelect]);

    // Where the Settings modal opens to (components/settings/useSettingsModalRoute.ts).
    const {
        settingsSection, setSettingsSection, learnViewTab,
        openSettingsAt, openLearn, handleOpenJournal,
    } = useSettingsModalRoute(setIsSettingsMenuVisible, openJournal);

    // Below lg the order book is one of the mobile Chart|AI|Book modes owned by
    // TradeView; App only remembers the last requested mode.
    const [tradeModeRequest] = useState<{ mode: TradeMode; n: number } | null>(null);
    const lastRequestedTradeModeRef = useRef<TradeMode>('chart');
    const handleTradeModeChange = useCallback((m: TradeMode): void => {
        lastRequestedTradeModeRef.current = m;
    }, []);

    // Market data state and effects (hooks/useMarketData.ts)
    const marketData = useMarketData(isHybridIntelligenceEnabled);
    const {
        currentHybridData, setCurrentHybridData,
        setHybridConnectionStatus,
        setLatestMonteCarloResult,
        setLatestBacktestResult,
        setPerAIMonteCarloResults,
        setCurrentSlOptimization,
        setCurrentSuggestedEntryPrice,
        setCurrentEntryTimingScore,
    } = marketData;

    const { isOnline, wasOffline } = useNetworkStatus();

    // The send path is declared below the hooks that call it, so they get a
    // stable wrapper over a ref.
    //
    // Typed from the hook that DEFINES the function rather than as
    // `(...args: any[]) => any`: if `handleSendMessage` gains or reorders a
    // parameter, this wrapper stops compiling instead of forwarding the wrong
    // argument at runtime.
    type SendMessage = ReturnType<typeof useAnalysisPipeline>['handleSendMessage'];
    const handleSendMessageRef = useRef<SendMessage | null>(null);
    const stableHandleSendMessage = useCallback<SendMessage>((...args) => {
        const send = handleSendMessageRef.current;
        // The ref is written during render, further down, on purpose. So the
        // only way to arrive here with nothing wired is a caller that fires
        // DURING the same render pass — a bug in that caller. Say so, rather
        // than `current?.(...)` behind an `as`, which would surface much later
        // as a confusing property-of-undefined crash in a blameless caller.
        if (!send) {
            throw new Error('handleSendMessage was called before the analysis pipeline was wired');
        }
        return send(...args);
    }, []);

    const { handleJournalAutoRefresh, regenerateFinalSummaryRef } = useJournalAutoRefresh();

    // Trade logging state and handlers (hooks/useTradeLogging.ts). Bound names
    // here are a contract: every one is used, and a test enforces it.
    const {
        loggedTrades, setLoggedTrades, loggedTradesRef: liveLoggedTradesRef,
        tradeSummaries, setTradeSummaries,
        finalTradeSummary, setFinalTradeSummary,
        dataCaptureCandidate, setDataCaptureCandidate,
        entryNotHitCandidate, setEntryNotHitCandidate,
        setNewlyAddedInsightIds,
        confirmAutopilotOutcome,
        confirmAutopilotEntryNotHit,
        handleDataCaptureAuto,
        handleDataCaptureSkip,
        handleInitiateLogTrade,
        trackProposedTrade,
        handleEntryNotHitAutoCapture,
        handleEntryNotHitSkip,
    } = useTradeLogging({
        messages,
        messagesRef,
        updateMessages,
        activeConversationLeverage: activeConversation?.leverage,
        moderatorProviderId,
        moderatorModel,
        memoryModel,
        memoryConfig: effectiveMemoryConfig || moderatorConfig,
        useAlgorithmicInsights,
        setIsAutoCaptureBusy,
        setIsHybridLoading,
        setIsEntryNotHitCaptureBusy,
        isEntryNotHitCapturing,
        setIsInsightGenerating,
        setCurrentHybridData,
        handleSendMessage: stableHandleSendMessage,
        toast,
        onJournalAutoRefresh: handleJournalAutoRefresh,
    });

    // (i/n) progress for the manual insight-generation loops (App only shows
    // a boolean spinner otherwise; a 50-trade rewrite runs for minutes).
    const [, setInsightProgress] = useState<{ done: number; total: number } | null>(null);
    const { scrollToMessageRef, pendingLocateRef, registerScrollToMessage } = useScrollToMessageBridge();
    const { isNavRailOpen, isNavOverlay, toggleNavRail, closeNavOverlay, railResize } = useNavRail();

    const { selectedChatModel, setSelectedChatModel, skillFormatPair } = useChatModelPreference(providerConfigs, readyProviders);

    // Bot Mode: the pipeline reads the active bot and dispatches replies
    // through refs assigned during render below (hooks/useBotPipelineBridge.ts).
    const { botThreadStateRef, mailboxRef, getActiveBotForPipeline, handleBotReplyForPipeline } = useBotPipelineBridge();

    // Analysis pipeline state, refs, and handlers (hooks/useAnalysisPipeline.ts)
    const {
        setInput,
        setImages,
        handleSendMessage,
        handleCancelAnalysis,
        handleClearChat,
    } = useAnalysisPipeline({
        messages, messagesRef, updateMessages, activeConversation, activeConversationId,
        providerConfigs: readyProviders,
        selectedOcrModel,
        moderatorConfig,
        moderatorModel: moderatorConfig.selectedModel || '',
        memoryConfig: effectiveMemoryConfig,
        finalTradeSummary, loggedTrades, tradeSummaries,
        globalMemory,
        currentHybridData, setCurrentHybridData,
        setLatestMonteCarloResult, setLatestBacktestResult,
        setPerAIMonteCarloResults, setCurrentSlOptimization,
        setCurrentSuggestedEntryPrice, setCurrentEntryTimingScore,
        setHybridConnectionStatus,
        isAnalysisInProgress, setIsAnalysisInProgress,
        isHybridLoading, setIsHybridLoading,
        isRateLimited, setIsRateLimited,
        isGlobalMemoryEnabled, isStrategiesEnabled, customInstructions,
        isHybridIntelligenceEnabled, activeFrameworks,
        selectedChatModel,
        getActiveBot: getActiveBotForPipeline,
        onBotReply: handleBotReplyForPipeline,
        toast,
        confirmDialog,
    });

    useConversationCompaction({
        activeConversationId,
        messages,
        existingSummary: activeConversation?.threadSummary,
        setThreadSummary,
        busy: isAnalysisInProgress,
        readyProviders, selectedChatModel, activeModelPairValue,
    });

    // The active username, mirrored into a ref so callbacks that outlive the
    // render they were created in still read the CURRENT account. Written from
    // state right after `activeUsername` is destructured below; the initializer
    // is all that exists before that, and nothing reads it in between.
    const activeUsernameRef = useRef<string | null>(sessionStorage.getItem('activeUsername'));

    // Freshest logged-trades array for the callbacks that capture it in a memo
    // or a timer. Several flows call setLoggedTrades and then read the list in
    // the same tick, so a `loggedTrades` closure is stale by the time the work
    // resolves — the ref (updated every render) always holds the latest rows.
    const loggedTradesRef = useRef<LoggedTrade[]>(loggedTrades);
    loggedTradesRef.current = loggedTrades;

    const currentInsightIds = useMemo(() => tradeSummaries.map(s => s.id), [tradeSummaries]);

    useOfflineQueueReplay(isOnline, wasOffline, handleSendMessage);

    const resetAppStateRef = useRef<((usernameToSave?: string | null) => Promise<void>) | null>(null);
    const resetAppState = useCallback((usernameToSave?: string | null) => {
        return resetAppStateRef.current ? resetAppStateRef.current(usernameToSave) : Promise.resolve();
    }, []);

    // User Profile state and handlers (hooks/useUserProfiles.ts)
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

    // Second of the two activeUsernameRef writers (see the declaration for why
    // both exist and what each one serves). This one is the canonical value:
    // every hook called from here down reads it.
    activeUsernameRef.current = activeUsername ?? null;

    useProfileSwitchCleanup(activeUsername, activeUsernameRef.current);

    // Chat-mode agent roster (hooks/useAgentThreads.ts): bots/groups state +
    // subscription, thread selection, unread badges, and roster CRUD.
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

    // The room runner, the 1:1 bot mailbox and the room view
    // (components/shell/useGroupRooms.tsx).
    const { mailbox, renderGroupSurface } = useGroupRooms({
        activeThread, bots, groups, messages, messagesRef, updateMessages, providerConfigs, activeUsername,
        isHybridIntelligenceEnabled, setIsHybridIntelligenceEnabled, loggedTradesRef,
        setGroupEditTarget, setIsNewGroupOpen, deleteGroup,
    });
    mailboxRef.current = mailbox;
    botThreadStateRef.current = { thread: activeThread, bots };
    // The verdict whose Entry/SL/TP the chart draws: the newest row that settled a plan.
    const chartVerdict = useMemo(() => latestChartVerdict(messages), [messages]);

    useAppShortcuts({
        isAnalysisInProgress, handleCancelAnalysis, toast,
        isSettingsMenuVisible, isUserModalOpen, isWatchListVisible, setIsWatchListVisible,
        setIsSettingsMenuVisible, selectSurface, toggleNavRail, surface,
    });
    useWatchNotifications(toast);

    // True once the ACTIVE profile's data has actually loaded. Owned here
    // because the autosave below is constructed before the loader further
    // down, and both must agree: data may only be written for a profile that
    // loaded.
    const profileReadyRef = useRef(false);
    useAgentBridge(liveLoggedTradesRef, profileReadyRef, conversationHistory, {
        hybridIntelligence: [isHybridIntelligenceEnabled, setIsHybridIntelligenceEnabled], autoCapture: [isAutoCapturing, setIsAutoCapturing], entryNotHitCapture: [isEntryNotHitCapturing, setIsEntryNotHitCapturing], globalMemory: [isGlobalMemoryEnabled, setIsGlobalMemoryEnabled], strategyBooks: [isStrategiesEnabled, setIsStrategiesEnabled],
        algorithmicSummary: [useAlgorithmicSummary, setUseAlgorithmicSummary], algorithmicInsights: [useAlgorithmicInsights, setUseAlgorithmicInsights], summaryCharLimit: [summaryCharLimit, setSummaryCharLimit], customInstructions: [customInstructions, setCustomInstructions], chatModel: [selectedChatModel, setSelectedChatModel], providers: providerConfigs, updateProvider: handleUpdateProvider,
    });

    // Profile persistence (hooks/useProfilePersistence.ts): heavy DATA save,
    // light SETTINGS save, mid-run heartbeat, unload flush.
    useProfilePersistence({
        activeUsername, activeConversationId, setSaveStatus, toast, profileReadyRef,
        conversationHistory, loggedTrades, tradeSummaries,
        finalTradeSummary, globalMemory,
        memoryConfig: effectiveMemoryConfig, memoryModel,
        isAnalysisInProgress,
        activeFrameworks, summaryCharLimit, summarizationProvider, summarizationModel,
        visionModel, isGlobalMemoryEnabled, isStrategiesEnabled,
        customInstructions,
        isHybridIntelligenceEnabled, isAutoCapturing,
        isEntryNotHitCapturing, useAlgorithmicSummary, useAlgorithmicInsights,
    });

    useAppEventRoutes({ toast, handleJournalAutoRefresh, setIsSettingsMenuVisible, setSurface });

    // Update ref for useTradeLogging (breaks circular dependency)
    handleSendMessageRef.current = handleSendMessage;

    // Journal CRUD handlers (hooks/useTradeJournalActions.ts)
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
        loggedTradesRef, activeUsernameRef,
        confirmDialog, toast,
        handleJournalAutoRefresh, regenerateFinalSummaryRef,
        isSummaryInProgress, setIsSummaryInProgress,
        setInsightProgress, setNewlyAddedInsightIds,
        memoryConfig: effectiveMemoryConfig, moderatorConfig, readyProviders,
        useAlgorithmicInsights, summaryCharLimit,
    });

    // Hybrid Intelligence lives in App state, not in harnessSettings. Mirror
    // it into the tool store so a desk executor stamps the real ON/OFF onto a
    // proposal card — React state itself is unreachable from the executor.
    React.useEffect(() => {
        setHybridIntelligenceMirror(isHybridIntelligenceEnabled);
    }, [isHybridIntelligenceEnabled]);

    const startDeskChatRef = useRef<() => void>(() => {});
    const isConversationBlank = useCallback(
        (conv: Conversation) => isEmptyConversation(conv) && chatStore.isConversationEmptyInStore(conv.id),
        [],
    );
    const onNewConversationShortcut = useCallback(() => {
        startDeskChatRef.current();
    }, []);

    // Conversation housekeeping (hooks/useConversationHousekeeping.ts):
    // create/load/delete sessions, edit user messages, Ctrl+N shortcut.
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

    // Watch list + outcome autopilot (hooks/useWatchAndAutopilot.ts).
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

    /** Drives the dock's Pin chip: the flag lives on the Message. */
    const pinnedMessageIds = useMemo(
        () => new Set(messages.filter(m => m.watched).map(m => m.id)),
        [messages],
    );

    const handleImportTrades = useTradeImport(loggedTradesRef, setLoggedTrades);

    // Every decision card's confirm / dismiss / revert, and the gated "Log
    // this trade" path (hooks/useDecisionCardHandlers.ts).
    const decisionCards = useDecisionCardHandlers({
        messages, updateMessages, loggedTrades, liveLoggedTradesRef, loggedTradesRef, activeUsernameRef,
        trackProposedTrade, handleDeleteTrades, handleUpdateTradeOutcome, handleUpdateTradePnL, handleUpdateTradeEntry,
        setIsHybridIntelligenceEnabled, confirmDialog, toast,
    });

    /** The dock holds a settled verdict's message id, not a copy of the
     *  analysis. Memoised because `TradeChatPanel` is `React.memo`. */
    const getAnalysisMessage = useCallback(
        (messageId: string): Message | undefined => messages.find(m => m.id === messageId),
        [messages],
    );

    // ONE analysis entry, for both chat homes (hooks/useRunAnalysisFromChat.ts).
    const handleRunAnalysisFromChat = useRunAnalysisFromChat({
        isAnalysisInProgress, readyProviders, handleSendMessage, activeConversationId,
    });

    // The dock and App's conversation store name ONE thread
    // (hooks/useDockConversationSync.ts).
    const {
        tradeBotThread, commitDockBotTurn, commitSoloChatTurn, ensureDockTurnConversation, bindDockConversation,
    } = useDockConversationSync({
        conversationHistory, setConversationHistory, activeConversationId, setActiveConversationId,
        activeConversation, messages, updateMessages, handleLoadConversation, bots,
    });

    // The four former surfaces render as sections of the Settings modal
    // (components/settings/settingsSectionRenderer.tsx).
    const currentRegime = (currentHybridData as { regime?: { regime?: string } } | null)?.regime?.regime ?? undefined;
    const renderSettingsSection = (): React.ReactNode => renderSettingsSectionFor(settingsSection, {
        onClose: () => setIsSettingsMenuVisible(false),
        username: activeUsername,
        trades: loggedTrades,
        journalTab,
        journalOpenNonce,
        onDeleteTrades: handleDeleteTrades,
        onRestoreTrades: handleRestoreTrades,
        onClearAllTrades: handleClearAllTrades,
        modelIdToName,
        onUpdateInsights: handleManualInsightsUpdate,
        isSummarizing: isSummaryInProgress,
        currentInsightIds,
        memoryConfig: effectiveMemoryConfig,
        isGlobalMemoryEnabled,
        setIsGlobalMemoryEnabled,
        learnViewTab,
        reviewSummary: finalTradeSummary,
        reviewLoading: isLoading,
        onRegenerateReview: handleRegenerateFinalSummary,
        providers: providerConfigs,
        skillFormatModel: skillFormatPair,
        currentRegime,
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
        setIsAutoCapturing,
        setIsEntryNotHitCapturing,
        setAutopilotResolutions,
        setInput,
        setImages,
        setIsLoading,
        setActiveUsername,
        setExistingUsernames,
        setIsUserModalOpen,
        toast,
        profileReadyRef,
    });
    resetAppStateRef.current = userProfileResetAppState;

    // The desk's openers (hooks/useDeskNavigation.ts).
    const { openDeskConversation, startDeskChat, openSessionTurn, startDockNewChat } = useDeskNavigation({
        conversationHistory, surface, setSurface, setActiveThread, bindDockConversation,
        handleLoadConversation, handleStartNewConversation: handleNewConversation,
        scrollToMessageRef, pendingLocateRef, toast,
    });
    startDeskChatRef.current = () => startDeskChat();

    // The unified Ctrl+K command bar (hooks/useCommandBar.ts).
    const { isCommandBarOpen, closeCommandBar, commandBarItems, executeCommandBarItem } = useCommandBar({
        conversationHistory, handleLoadConversation, startDeskChatRef, setSettingsSection, setIsSettingsMenuVisible,
    });

    useWatchSideEffects({
        messagesRef, setConversationHistory, setAutopilotResolutions, toast,
        confirmAutopilot: confirmAutopilotRef, activeUsername,
    });

    // A message sent while the workspace was still loading goes out now.
    useWorkspaceOpened(isLoading);

    // The periodic reviews belong to the session, not to whichever surface
    // happens to be mounted.
    useLearningHeartbeat(activeUsername, loggedTrades);
    usePaperJournalBridge(activeUsername, setLoggedTrades);
    // F6 + the freshness watchdog: the backup guards live in one hook.
    useBackupSafety({ activeUsername, activeUsernameRef, toast });

    // Unified single-row titlebar on desktop.
    const isElectronApp = typeof window !== 'undefined' && window.electronAPI?.isElectron === true;

    return (
        // Outer Suspense boundary: the app shell's own skeleton (O-71). Every
        // lazy overlay has its own boundary (components/shell/AppOverlays.tsx),
        // so only a suspend in the shell itself reaches this one.
        <React.Suspense fallback={<SurfaceSkeleton />}>
        <div className="flex flex-col bg-surface-backdrop text-zinc-100 font-sans h-full overflow-hidden">
            {/* Custom confirm dialog + undo toast (replaces window.confirm) */}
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
                entryNotHitCapture={entryNotHitCandidate && {
                    message: entryNotHitCandidate.message,
                    correctedEntry: entryNotHitCandidate.correctedEntry,
                    onClose: () => setEntryNotHitCandidate(null),
                    onAutoCapture: handleEntryNotHitAutoCapture,
                    onSkip: handleEntryNotHitSkip,
                    isCapturing: isEntryNotHitCaptureBusy,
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
                {/* Mounted at boot while hidden, so its chunk preloads during
                    startup; the skeleton shows only if it is opened first. */}
                <React.Suspense fallback={isSettingsMenuVisible ? <LoadingFallback variant="dialog" /> : null}>
                <SettingsMenu
                    isVisible={isSettingsMenuVisible}
                    onClose={() => setIsSettingsMenuVisible(false)}
                    onAskAugust={() => setIsSettingsMenuVisible(false)}
                    onOpenLearn={openLearn}
                    summaryCharLimit={summaryCharLimit}
                    onUpdateSummaryCharLimit={setSummaryCharLimit}
                    useAlgorithmicSummary={useAlgorithmicSummary}
                    onToggleAlgorithmicSummary={setUseAlgorithmicSummary}
                    useAlgorithmicInsights={useAlgorithmicInsights}
                    onToggleAlgorithmicInsights={setUseAlgorithmicInsights}
                    onSwitchUser={handleSwitchUser}
                    onExportData={handleExportData}
                    username={activeUsername || undefined}
                    onProfileRestored={(restoredUsername) => { loadUserData(restoredUsername); }}
                    isHybridIntelligenceEnabled={isHybridIntelligenceEnabled}
                    setIsHybridIntelligenceEnabled={setIsHybridIntelligenceEnabled}
                    isAutoCapturing={isAutoCapturing}
                    onToggleAutoCapturing={() => setIsAutoCapturing(!isAutoCapturing)}
                    isEntryNotHitCapturing={isEntryNotHitCapturing}
                    onToggleEntryNotHitCapturing={() => setIsEntryNotHitCapturing(!isEntryNotHitCapturing)}
                    isStrategiesEnabled={isStrategiesEnabled}
                    setIsStrategiesEnabled={setIsStrategiesEnabled}
                    isGlobalMemoryEnabled={isGlobalMemoryEnabled}
                    onToggleGlobalMemory={() => setIsGlobalMemoryEnabled(!isGlobalMemoryEnabled)}
                    section={settingsSection}
                    onSectionChange={setSettingsSection}
                    renderSection={renderSettingsSection}
                    setIsGlobalMemoryEnabled={setIsGlobalMemoryEnabled}
                    reviewSummary={finalTradeSummary ?? undefined}
                    reviewLoading={isLoading}
                    onRegenerateReview={handleRegenerateFinalSummary}
                    skillFormatPair={skillFormatPair}
                    currentRegime={currentRegime}
                    onDeleteTrades={handleDeleteTrades}
                    onRestoreTrades={handleRestoreTrades}
                    onClearAllTrades={handleClearAllTrades}
                    modelIdToName={modelIdToName}
                    onUpdateInsights={handleManualInsightsUpdate}
                    isSummarizing={isSummaryInProgress}
                    currentInsightIds={currentInsightIds}
                    memoryConfig={memoryConfig}
                    customInstructions={customInstructions}
                    setCustomInstructions={setCustomInstructions}
                    providerConfigs={providerConfigs}
                    providerConfigsLoaded={providerConfigsLoaded}
                    visionConfig={visionConfig}
                    onUpdateProvider={handleUpdateProvider}
                    onAddCustomProvider={handleAddCustomProvider}
                    onRemoveProvider={handleRemoveProvider}
                    onToggleProviderConfig={handleToggleProviderConfig}
                    onAddModel={handleAddModel}
                    onRemoveModel={handleRemoveModel}
                    onUpdateModel={handleUpdateModel}
                    loggedTrades={loggedTrades}
                    onImportTrades={handleImportTrades}
                    onOpenJournal={handleOpenJournal}
                />
                </React.Suspense>
            </AppOverlays>
            {/* The rail's Search row opens THIS drawer, not a second search surface. */}
            <SearchDrawer activeUsername={activeUsername} onOpenTurn={openSessionTurn} />
            {/* The trader's half of ask_user_input: a seat that parked its turn on
                a question renders here, above the composer, in BOTH homes. */}
            <AskUserInputCard />

            <TitleBar
                surface={surface}
                onSelectSurface={selectSurface}
                navRailExpanded={isNavRailOpen}
                onToggleNavRail={toggleNavRail}
            />

            {/* The shell: one navigation column beside the content. The rail is
                on EVERY surface, Agents included: the control that changes the
                surface must not move across the hop. */}
            <div className="flex-1 flex flex-row min-h-0">
                {isNavRailOpen && (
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
                        onRunDoctor={() => {
                            chatStore.queuePendingSlashCommand('/doctor');
                            if (surface !== 'trade' && surface !== 'agents') selectSurface('trade');
                            window.dispatchEvent(new CustomEvent('august:run-slash', { detail: { command: '/doctor' } }));
                        }}
                        onSwitchProfile={() => openSettingsAt('profile')}
                        width={railResize.width}
                        isResizing={railResize.isResizing}
                        onResizeStart={railResize.startResize}
                        onResizeReset={railResize.resetWidth}
                        onCollapse={toggleNavRail}
                        saveStatus={saveStatus}
                        overlay={isNavOverlay}
                        onCloseOverlay={closeNavOverlay}
                        hideTopControls={isElectronApp}
                    />
                )}
                {/* Surfaces: pages, not modals. */}
                <main className={`relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-hairline bg-surface-page ${isNavRailOpen && !isNavOverlay ? 'mt-2 rounded-tl-sheet border-l' : ''}`}>
                    {/* The surface switch: the one surface the route names.
                        Every handler is App's own; the switch only mounts. */}
                    <SurfaceOutlet
                        surface={surface}
                        onToggleNavRail={toggleNavRail}
                        navRailExpanded={isNavRailOpen}
                        isElectron={isElectronApp}
                        workspace={{
                            memoryEnabled: isGlobalMemoryEnabled,
                            strategiesEnabled: isStrategiesEnabled,
                            providers: providerConfigs,
                            selectedChatModel,
                            onSelectChatModel: setSelectedChatModel,
                            onRefreshModels: refreshModelCatalog,
                            modeRequest: tradeModeRequest ?? undefined,
                            activeUsername: activeUsername ?? undefined,
                            onTradeModeChange: handleTradeModeChange,
                            /* The same handlers the Chat rail got, so the
                               dock is the Chat's form rather than a reduced
                               one: it can open a room, not just list rooms. */
                            botThreadRows: tradeBotThread,
                            onBotTurnCommit: commitDockBotTurn,
                            onSoloTurnCommit: commitSoloChatTurn,
                            onSyncConversation: ensureDockTurnConversation,
                            onParkConversationRows: parkConversationRows,
                            conversationRows: messages,
                            activeConversationId,
                            onNewChat: startDockNewChat,
                            onNewGroup: () => setIsNewGroupOpen(true),
                            verdict: chartVerdict,
                            bots,
                            trades: loggedTrades,
                            groups: groups.map(g => ({ id: g.id, name: groupDisplayName(g, bots) })),
                            onRunAnalysis: (prompt, images) => handleRunAnalysisFromChat(prompt, images, true),
                            onAnalysisError: (message) => toast.error(message),
                            onStopRun: handleCancelAnalysis,
                            getAnalysisMessage,
                            decisionCards,
                            registerScrollToMessage,
                            onToggleWatch: handleToggleWatch,
                            onOpenWatchList: () => setIsWatchListVisible(true),
                            onToggleUtilityRail: () => setUtilityRailOpen(v => !v),
                            utilityRailOpen,
                            watchOpenCount: watchedSignals.filter(s => !s.outcome || s.outcome === TradeOutcome.PENDING).length,
                            watchOpenR,
                            pinnedMessageIds,
                            renderGroupSurface,
                        }}
                    />
                </main>
                {/* The right utility rail sits BESIDE the chat/desk stage, not
                    inside it, so no surface's width geometry changes. Lazy-loaded
                    because it is collapsed by default at startup. */}
                {utilityRailOpen && (
                    <React.Suspense fallback={null}>
                        <UtilityRail
                            open={utilityRailOpen}
                            onOpenChange={setUtilityRailOpen}
                            onOpenChart={() => setSurface('trade')}
                            onOpenTradeLog={() => openSettingsAt('journal')}
                            username={activeUsername}
                        />
                    </React.Suspense>
                )}
            </div>

            <RosterDialogs
                newBot={isNewBotOpen ? { open: true, onClose: () => setIsNewBotOpen(false), onCreate: createBot, providers: providerConfigs } : null}
                newGroup={isNewGroupOpen ? {
                    open: true,
                    onClose: () => { setIsNewGroupOpen(false); setGroupEditTarget(null); },
                    onCreate: createGroup,
                    onUpdate: updateGroupMembers,
                    initialGroup: groupEditTarget,
                    bots,
                } : null}
            />
        </div>
        </React.Suspense>
    );
};

export default App;
