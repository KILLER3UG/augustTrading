
import React, { useState, useEffect, useRef, useCallback, useMemo, useSyncExternalStore } from 'react';
import { reapplyIdleMotionClass } from './services/desk/idleMotion';
import type { BackupMetadata } from './services/infrastructure/BackupService';

// Apply the user's persisted stillness preference to <body> on app startup,
// before the first running row can paint.
reapplyIdleMotionClass();
import { Message, MessageRole, TradeOutcome, Conversation, ImageMetadata, LoggedTrade } from './types';
import { subscribeMemoryFilesChanged } from './services/learning/MemoryFilesService';
import { runNotebookReview } from './services/learning/MemoryReviewService';
import { stripRemovedAppSettings } from './services/infrastructure/legacySettings';
import { useUserProfileLoader } from './hooks/useUserProfileLoader';
import { useTradeJournalActions } from './hooks/useTradeJournalActions';
import { useProfilePersistence } from './hooks/useProfilePersistence';
import { useConversationHousekeeping } from './hooks/useConversationHousekeeping';
import { useAgentThreads } from './hooks/useAgentThreads';
import { useWatchAndAutopilot } from './hooks/useWatchAndAutopilot';
import { buildProposedTradeMessage, type TradeProposal } from './services/trade/proposedTrade';
import { ensureStamp } from './services/trade/proposalGate';
import { confirmSettlementCorrection, dismissSettlementCorrection, type SettlementCorrectionProposal } from './services/trade/settlementCorrection';
import { confirmTradeAction, dismissTradeAction, type TradeActionProposal } from './services/trade/tradeActionProposal';
import {
    formatApprovalReceiptForModel, formatApprovalUndoneForModel,
    markApprovalReceipt, clearApprovalReceipt, hasApprovalReceipt, recordTraderDecline,
} from './services/trade/tradeDecision';
import {
    confirmRiskChange, dismissRiskChange, markRiskRevertWindow, riskRevertOf,
    clearRiskRevertWindow, formatRiskChangeAppliedForModel, formatRiskChangeRevertedForModel,
    type RiskChangeProposal,
} from './services/trade/riskChangeProposal';
import {
    confirmAiSettingChange, dismissAiSettingChange, markAiSettingRevertWindow, aiSettingRevertOf,
    clearAiSettingRevertWindow, formatAiSettingAppliedForModel, formatAiSettingRevertedForModel,
    setHybridIntelligenceMirror,
    type AiSettingProposal,
} from './services/trade/aiSettingProposal';
import {
    confirmStrategyActivation, dismissStrategyActivation, markStrategyRevertWindow, strategyRevertOf,
    clearStrategyRevertWindow, formatStrategyActivationAppliedForModel, formatStrategyActivationRevertedForModel,
    restorePendingStrategyActivation, type StrategyActivationProposal,
} from './services/trade/strategyActivation';
import { registerPaperJournalSink, getPaperSettlements, startPaperTickMonitor } from './services/paper/PaperBrokerService';
import { mergePaperSettlements } from './services/paper/paperJournal';
import type { PaperSettledTrade } from './services/paper/paperCore';
import {
    confirmSessionPlan, dismissSessionPlan, revertSessionPlan, markSessionPlanRevertWindow, sessionPlanRevertOf,
    formatSessionPlanAppliedForModel, formatSessionPlanRevertedForModel,
    readActiveSessionPlan, type SessionPlanProposal,
} from './services/trade/sessionPlan';
import {
    confirmRuleProposal, dismissRuleProposal, revertRuleProposal, markRuleRevertWindow, ruleProposalRevertOf,
    formatRuleAppliedForModel, formatRuleRevertedForModel,
    pruneExpiredRules, type RuleProposal,
} from './services/learning/candidateRuleLoop';
import { getActiveUsername } from './utils/activeUser';
import { harnessTurn } from './utils/harnessMarks';
import { getWorkspaceLayout, setWorkspaceLayout, toggleWorkspaceLayoutPersisted } from './utils/workspaceLayout';
import { setStrategyStatus, type StrategyStatus } from './services/learning/strategyStore';
import { cycleTranscriptViewMode, getHarnessSettings, getSessionGuardConfig, saveHarnessSettings, type HarnessSettings } from './utils/harnessSettings';
import { buildCommandBarItems, DEFAULT_COMMAND_BAR_TIMEFRAMES, type CommandBarItem } from './utils/commandBarCore';
import { FALLBACK_SYMBOLS } from './hooks/useSymbolUniverse';
const CommandBarModal = React.lazy(() => import('./components/shell/CommandBarModal'));
import { assessSession, applyDailyStanddownLatch, guardEnforcement } from './services/validation/SessionGuardService';
import * as chatStore from './services/trade/chatStore';
import * as watchService from './services/trade/watchService';
import * as levelWatch from './services/trade/levelWatchService';
import { notify } from './services/infrastructure/notify';
import { latestChartVerdict } from './services/trade/chartData';


// Modular Imports
import { useToastActions } from './components/shared/Toast';
import { FORGED_PROPOSAL_EVENT } from './services/tools/toolForge';
import { AMENDMENT_EVENT } from './services/learning/memoryAmendments';
import { useConfirmDialog } from './components/shared/ConfirmDialog';
import { useProviderConfigs } from './hooks/useProviderConfigs';
import { useAppSettings } from './hooks/useAppSettings';
import type { JournalUIState } from './hooks/useJournalUI';

// Lazy-load heavy, conditionally-rendered components so the initial
// bundle stays small. Previously the entire app was one ~1.73 MB chunk.
// Each lazy() call below produces a separate chunk loaded on demand when
// the user opens the corresponding panel/modal. ChatArea and Header stay
// eager (always-rendered, critical path).
const UserProfileManager = React.lazy(() => import('./components/settings/UserProfileManager'));
const WatchListPanel = React.lazy(() => import('./components/analysis/WatchListPanel'));
const JobsDrawer = React.lazy(() => import('./components/settings/JobsDrawer'));
import { AskUserInputCard } from './components/shared/AskUserInputCard';
const SettingsMenu = React.lazy(() => import('./components/settings/SettingsMenu'));

// (LogTradeModal was removed — the capture flow uses DataCaptureModal.)
const DataCaptureModal = React.lazy(() => import('./components/modals/DataCaptureModal').then(m => ({ default: m.DataCaptureModal })));
const EntryNotHitCaptureModal = React.lazy(() => import('./components/modals/EntryNotHitCaptureModal').then(m => ({ default: m.EntryNotHitCaptureModal })));
const UpdateOverlay = React.lazy(() => import('./components/shared/UpdateOverlay'));
const StrategyStudio = React.lazy(() => import('./components/dashboards/StrategyStudio'));
const NewBotDialog = React.lazy(() => import('./components/chat/NewBotDialog'));
const NewGroupDialog = React.lazy(() => import('./components/chat/NewGroupDialog'));
const GroupChatView = React.lazy(() => import('./components/chat/GroupChatView'));
const LearnView = React.lazy(() => import('./components/learn/LearnView'));
const SkillsLibrary = React.lazy(() => import('./components/skills/SkillsLibrary'));
import SurfaceOutlet, { SurfaceSkeleton } from './components/shell/SurfaceOutlet';
import { effortDialUp } from './components/shared/effortDial';
import { nextEffortTier } from './components/shared/effortScale';
import { chatModelIdOf, isProviderReady } from './utils/providerUtils';
import { createNewConversation, findReusableThrowawayConversation, isEmptyConversation } from './utils/conversationUtils';
import { type ThreadSelection, threadForProvider } from './utils/agentThreads';
import {
    groupDisplayName,
    type AgentBot,
} from './services/agents/agentRoster';
import { useAgentGroups } from './hooks/useAgentGroups';
import { useBotMailbox, type UseBotMailboxResult } from './hooks/useBotMailbox';
import { buildBotSystemPrompt } from './services/agents/botMailbox';
import { readBotSystemMarkdown, readBotMemoryMarkdown } from './services/bots/BotMemoryService';
import useNetworkStatus from './hooks/useNetworkStatus';
import { useLearningHeartbeat } from './hooks/useLearningHeartbeat';
import { useUIState } from './hooks/useUIState';
import { useConversations } from './hooks/useConversations';
import { useMarketData } from './hooks/useMarketData';
import { useTradeLogging } from './hooks/useTradeLogging';
import { useAnalysisPipeline } from './hooks/useAnalysisPipeline';
import { useBackgroundCompaction } from './hooks/useBackgroundCompaction';
import { resolveCompactionComplete } from './services/trade/contextCompactionJob';
import { resolveContextWindow } from './utils/contextWindow';
import { activeModelPair } from './services/infrastructure/ActiveModelConfig';
import type { ChatMessage } from './services/providers/GenericProviderService';
import { useUserProfiles } from './hooks/useUserProfiles';
import { offlineQueue } from './services/infrastructure/OfflineQueueService';
import { getPreference, setPreference, removePreference, PREF_KEYS } from './services/infrastructure/PreferencesService';
// AI Learning Services - Adaptive Learning, Mistake Patterns, Insight Extraction
import { ProviderConfig, type ReasoningEffort } from './types/provider';
import { isProviderOnCooldown } from './services/infrastructure/ProviderHealthService';
import { useWatchSideEffects } from './hooks/useWatchSideEffects';
import { useSurfaceRouter } from './hooks/useSurfaceRouter';
import { useColumnResize } from './hooks/useColumnResize';
import type { AppSurface } from './hooks/useSurface';
import type { SettingsTab } from './components/settings/SettingsMenu';
import type { TradeMode } from './components/trade/TradeView';
import type { SoloTurnRow } from './services/trade/chatTurnMirror';
import UtilityRail from './components/shell/UtilityRail';
import {
    searchAllSessionsForTool, sessionById, type UnifiedSessionSearchHit,
} from './services/trade/sessionSearchTool';
import { OPEN_TURN_EVENT, type TurnCitation } from './utils/turnCitation';
// The shell's layout constants. The account row and the collapse thresholds
// are the live pieces of that shell module, consumed by ShellRail and the
// title bar.
import { NAV_RAIL_AUTO_COLLAPSE_PX, NAV_RAIL_EXPANDED_PX } from './components/shell/shellChrome';
import ShellRail from './components/shell/ShellRail';
import TitleBar from './components/shell/TitleBar';
// The Journal pulls recharts + react-virtuoso into its chunk — statically
// importing it put both on the startup path for a surface most users open
// after days of logging. Lazy-once like the other surfaces; the deep-link
// (hash router + openJournal) only mounts it, so Suspense below is enough.
const Journal = React.lazy(() => import('./components/journal/Journal').then(m => ({ default: m.Journal })));
import { useModelCatalogRefresh } from './hooks/useModelCatalogRefresh';

/**
 * Rebuilds a File from a data URL so persisted chart images can be
 * re-dispatched through the vision pipeline (F4 re-run).
 */
const dataUrlToFile = (dataUrl: string, filename: string): File => {
    const commaIdx = dataUrl.indexOf(',');
    const meta = commaIdx >= 0 ? dataUrl.slice(0, commaIdx) : '';
    const mime = meta.match(/data:(.*?);/)?.[1] || 'image/png';
    const b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    const byteString = atob(b64);
    const bytes = new Uint8Array(byteString.length);
    for (let i = 0; i < byteString.length; i++) bytes[i] = byteString.charCodeAt(i);
    return new File([bytes], filename, { type: mime });
};

/** The IN-CONTENT skeleton: the room view lazy-chunks inside the conversation
 *  area, where a blank beat reads as a crash (a surface skeleton would paint
 *  a second page frame inside the page). A few muted message rows, centred
 *  like the thread it becomes, so the chunk swap shifts nothing. */
const RoomSkeleton: React.FC = () => (
    <div className="flex h-full min-h-0 w-full flex-col gap-3 p-4" role="status" aria-label="Loading">
        <div className="h-6 w-48 animate-pulse self-start rounded-control bg-zinc-900" />
        <div className="mx-auto flex w-full max-w-[840px] flex-1 flex-col justify-end gap-3 pb-4">
            <div className="h-4 w-3/5 animate-pulse rounded-control bg-zinc-900" />
            <div className="h-4 w-2/5 animate-pulse self-end rounded-control bg-zinc-900" />
            <div className="h-4 w-4/5 animate-pulse rounded-control bg-zinc-900" />
        </div>
    </div>
);

/** Persisted nav-rail collapse state. Deliberately NOT per-profile: the rail
 *  is a property of the window, not of who is signed into it, and two profiles
 *  on one machine should see the same rail they left behind. The key predates
 *  the separate width key and is kept so an existing collapsed rail survives. */
const NAV_RAIL_KEY = 'nav_rail_width_v1';
/** The dragged width — numeric and separate from the collapse token, so
 *  dragging the rail never expands a collapsed one and collapsing never
 *  forgets the width. */
const NAV_RAIL_WIDTH_KEY = 'nav_rail_expanded_px_v1';
const NAV_RAIL_MIN_PX = 200;
const NAV_RAIL_MAX_PX = 360;

// ─── Backup freshness watchdog ───────────────────────────────────────────────
// `createBackup` catches its own error and returns NULL (BackupService.ts:223-226),
// so a caller's `.catch()` never even fires — a failed backup was invisible.
// The 30-minute scheduler ignores that null too, so the trader's "I have a
// backup every 30 minutes" belief could be wrong for as long as the app ran.
//
// These are the watchdog's own numbers. The cadence is BackupService's
// AUTO_BACKUP_INTERVAL_MS (30 minutes); the grace is one extra round, so a
// single slow write is not an alarm; the repeat is long, because a broken
// cadence does not need re-announcing every 40 minutes.
const BACKUP_CADENCE_MS = 30 * 60 * 1000;
const BACKUP_WATCHDOG_GRACE_MS = 10 * 60 * 1000;
const BACKUP_WATCHDOG_REPEAT_MS = 2 * 60 * 60 * 1000;
const BACKUP_WATCHDOG_EVERY_MS = 2 * 60 * 1000;

const App: React.FC = () => {
    const toast = useToastActions();
    const { confirm: confirmDialog, ConfirmDialogComponent } = useConfirmDialog();

    // UI visibility and progress state (extracted to hooks/useUIState.ts)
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
     *  panel-toggle icon (the rotated `Available to open` edge strip's
     *  replacement, 2026-11-23). One state, two homes: the header button and
     *  the rail itself. */
    const [utilityRailOpen, setUtilityRailOpen] = useState(false);
    /** Background-jobs drawer (status-stack pattern). */
    const [isJobsDrawerVisible, setIsJobsDrawerVisible] = useState(false);
    /** The rail's Search row publishes `august:open-search`; this drawer is
     *  App's one listener and calls the existing unified session search. */
    const [isSearchOpen, setIsSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [searchHits, setSearchHits] = useState<UnifiedSessionSearchHit[]>([]);
    const [searchMessage, setSearchMessage] = useState('');
    /** The unified Ctrl+K command bar (v1.8.1). One chord, one palette —
     *  New Chat is a command INSIDE it, not a competing listener. */
    const [isCommandBarOpen, setIsCommandBarOpen] = useState(false);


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
    // team seats) stays on the provider's CURRENT model list —
    // a quiet boot + 6h sweep merges freshly discovered ids per provider.
    const { refreshNow: refreshModelCatalog } = useModelCatalogRefresh(providerConfigs, handleUpdateProvider);

    // Dynamic model display map + speaker-name→provider-id map come from
    // `useProviderConfigs` above, because they are derived from the catalog it
    // owns. Co-locating them there is what makes a stale map impossible rather
    // than merely unlikely.

    // Conversation state, derived values, and handlers (extracted to hooks/useConversations.ts)
    const {
        conversationHistory, setConversationHistory,
        activeConversationId, setActiveConversationId,
        activeConversation, messages, messagesRef,
        updateMessages, setThreadSummary,
        selectedOcrModel,
        moderatorProviderId, moderatorModel,

        // Revert and versions (2026-10-27): the RULE lives in the conversation
        // store. The Agents surface's revert/version affordances died with the
        // workspace merge; the store keeps the capability for the dock.
    } = useConversations();


    // UI and other state

    // AI analysis settings (memory, instructions, summarization, lens).
    // The setters stay wired to the profile loader (they restore stored
    // settings on load); the PICKERS are gone — the composer's single active
    // model leads, the stored values are legacy fallbacks.
    const {
        globalMemory, setGlobalMemory,
        memoryConfig,
        setMemoryConfig,
        memoryModel: storedMemoryModel,
        setMemoryModel,
        isGlobalMemoryEnabled, setIsGlobalMemoryEnabled,
        isStrategiesEnabled, setIsStrategiesEnabled,
        customInstructions, setCustomInstructions,
        isHybridIntelligenceEnabled, setIsHybridIntelligenceEnabled,
        activeFrameworks, setActiveFrameworks,
        summaryCharLimit, setSummaryCharLimit,
        summarizationProvider, setSummarizationProvider,
        summarizationModel, setSummarizationModel,
        visionModel,
        setVisionModel,
        useAlgorithmicSummary, setUseAlgorithmicSummary,
        useAlgorithmicInsights, setUseAlgorithmicInsights,
    } = useAppSettings();
    // SINGLE ACTIVE MODEL: the composer's persisted pick drives the memory and
    // learning passes too; the stored memoryModel preference is a legacy
    // fallback for installs that had one. Read from the persisted pair so the
    // value is correct regardless of declaration order in this component.
    const activeModelPairValue = activeModelPair();
    const memoryModel = activeModelPairValue
        ? (activeModelPairValue.split('::').slice(1).join('::') || storedMemoryModel)
        : storedMemoryModel;

    // The fallback provider. The global moderator picker is gone, and so is
    // the scheduled run that used to name a model of its own; this is now only
    // the last-resort provider for the memory/vision/strategy fallbacks
    // below. Prefer a provider that is not benched (P4 cooldown:
    // ≥3 persisted errors in 15 min).
    const moderatorConfig: ProviderConfig = useMemo(() => {
        const healthy = readyProviders.find(p => !isProviderOnCooldown(p.id));
        if (healthy) return healthy;
        if (readyProviders.length > 0) console.warn('[Fallback model] all providers are on error cooldown — using the first ready one anyway.');
        return readyProviders[0] || {
            id: 'none', name: 'None', apiKey: '', baseUrl: '', apiFormat: 'chat_completions' as const,
            isEnabled: false, isBuiltIn: true, models: [], selectedModel: '',
        };
    }, [readyProviders]);

    // Single active brain for memory/review/insights: follow the active composer
    // model dynamically and fall back to legacy stored `memoryConfig` only when
    // no composer model resolves.
    const effectiveMemoryConfig: ProviderConfig | null = useMemo(() => {
        const pair = activeModelPairValue;
        if (pair) {
            const [pid, ...rest] = pair.split('::');
            const mid = rest.join('::');
            const byComposer = readyProviders.find(p => p.id === pid && (!mid || p.selectedModel === mid || p.models.includes(mid)))
                ?? (mid ? readyProviders.find(p => p.selectedModel === pair || p.models.includes(pair)) : undefined);
            if (byComposer) {
                const resolvedModel = mid || pair;
                return resolvedModel && byComposer.selectedModel !== resolvedModel
                    ? { ...byComposer, selectedModel: resolvedModel }
                    : byComposer;
            }
        }
        return memoryConfig;
    }, [activeModelPairValue, readyProviders, memoryConfig]);

    // ONE vision model for EVERY vision feature (chart OCR, post-trade
    // uploads, PDF book OCR). Resolution: the composer's SINGLE ACTIVE MODEL
    // → the stored global vision pick (legacy) → the per-conversation OCR
    // model (legacy, saved conversations) → first ready provider → moderator.
    const visionConfig: ProviderConfig = useMemo(() => {
        // The resolved pair is a useMemo dep below, so switching the composer
        // model re-runs this and the vision features follow the new pick.
        const pair = activeModelPairValue;
        if (pair) {
            const [pid, ...rest] = pair.split('::');
            const mid = rest.join('::');
            const byComposer = readyProviders.find(p => p.id === pid && (!mid || p.selectedModel === mid || p.models.includes(mid)));
            if (byComposer) return mid ? { ...byComposer, selectedModel: mid } : byComposer;
        }
        if (visionModel) {
            const byGlobal = readyProviders.find(p => p.selectedModel === visionModel || p.models.includes(visionModel));
            if (byGlobal) return byGlobal.selectedModel === visionModel ? byGlobal : { ...byGlobal, selectedModel: visionModel };
        }
        if (selectedOcrModel) {
            const byConversation = readyProviders.find(p => p.selectedModel === selectedOcrModel || p.models.includes(selectedOcrModel));
            if (byConversation) return byConversation.selectedModel === selectedOcrModel ? byConversation : { ...byConversation, selectedModel: selectedOcrModel };
        }
        return readyProviders[0] || moderatorConfig;
    }, [readyProviders, visionModel, selectedOcrModel, moderatorConfig, activeModelPairValue]);

    const memoryConfigRef = useRef(effectiveMemoryConfig);
    memoryConfigRef.current = effectiveMemoryConfig;
    const readyProvidersRef = useRef(readyProviders);
    readyProvidersRef.current = readyProviders;

    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const unsubscribe = subscribeMemoryFilesChanged((username) => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                const config = memoryConfigRef.current || readyProvidersRef.current[0] || null;
                void runNotebookReview(username, config).then((wrote) => {
                    if (wrote) {
                        // NOT a misroute, verified: Settings → Memory carries an
                        // "Open the notebook" button (Alt+6) that routes to the
                        // Memory surface, which is where Suggestions renders. The
                        // signpost is the switches tab, the file is one hop on —
                        // the convention `tests/toolActions.test.tsx` pins.
                        toast.success('Memory reviewed', 'Open Suggestions in Settings → Memory.');
                    }
                }).catch((err) => {
                    console.warn('[MemoryReview] Notebook review failed:', err);
                });
            }, 4000);
        });
        return () => {
            unsubscribe();
            if (timer) clearTimeout(timer);
        };
    }, [toast]);
    // Surface + URL routing and the journal deep-link — one self-contained
    // cluster, lifted out of this component (handoff 2.1). It owns `useSurface`.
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
     *  destination of its own now (Skills and Memory split off Learning,
     *  2026-11-08), so there is no landing-tab to steer here — LearnView is
     *  pinned per surface. Declared here because the Alt+N chords below read it
     *  during the same render. */
    const selectSurface = useCallback((next: AppSurface) => {
        // The two rail icons now name what they do (the UI audit's
        // contradiction): Analyze opens the DESK layout, Agents the CHAT
        // focus view — the same workspace, one state tree, the layout mode
        // is the difference.
        setWorkspaceLayout(next === 'agents' ? 'chat' : 'desk');
        handleSurfaceSelect(next);
    }, [handleSurfaceSelect]);
    /** The Agents surface's switch: go and talk to the desk WITH the chart.
     *
     *  A route, not a mode. The Agents surface is the thread; the Chart AI
     *  experience lives where the chart is, so the hop lands on the session that
     *  stands in for the conversation being read — otherwise the dock opens on
     *  whichever chat was last used and the two surfaces become two transcripts
     *  wearing one conversation's name. Defined up here because the Alt+6 chord
     *  below reads it during the same render. */

    // The Chat ⇄ Agents two-home machinery (the hop sync and the partner-chunk
    // warm-up) died with the workspace merge: both routes render the SAME
    // page, so there is no partner to warm and no second home to sync with.
    // `openChartAi` above stays as the dock's bind-on-route.

    /** The Settings modal's active section — the four former surfaces
     *  (Journal, Learning, Skills, Memory) are sections of the modal now. */
    const [settingsSection, setSettingsSection] = useState<SettingsTab>('general');
    /** Which view the Learning section shows: the accuracy dashboard or the
     *  notebook browser (the folder cards' Open lands here). */
    const [learnViewTab, setLearnViewTab] = useState<'health' | 'memory'>('health');

    /** The skill library, which is its own surface (2026-11-08). Alt+3 and the
     *  Settings → Skills launcher still route through here, so the chord keeps
     *  its meaning: "my skill library". */
    const openSkills = useCallback((): void => {
        setSettingsSection('skills');
        setIsSettingsMenuVisible(true);
    }, [setSettingsSection, setIsSettingsMenuVisible]);
    // The trade surface's collapsible left panel: the order book, opened and
    // closed from the toggle in the Chart's own market row. Persisted so the
    // layout survives reloads like the dock width.
    // Below lg there is no sidebar to toggle — the book is one of the mobile
    // Chart|AI|Book modes owned by TradeView. The icon therefore requests a
    // mode flip (nonce-keyed so a repeat 'book' request still applies)
    // instead of silently mutating a flag nothing reads (audit R6 #4: the
    // old toggle did exactly that on phones).
    const [tradeModeRequest] = useState<{ mode: TradeMode; n: number } | null>(null);
    const lastRequestedTradeModeRef = useRef<TradeMode>('chart');
    const handleTradeModeChange = useCallback((m: TradeMode): void => {
        lastRequestedTradeModeRef.current = m;
    }, []);

    // Market data state and effects (extracted to hooks/useMarketData.ts)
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

    // Network status and offline queue
    const { isOnline, wasOffline } = useNetworkStatus();
    // The queue's count lost its last reader with the content bar (1.3.1);
    // the setter stays — the offline queue still reports its drain.
    const [, setPendingQueueCount] = useState<number>(0);

    // Journal and message expansion state
    // (journalState/setJournalState intentionally NOT consumed — the legacy
    // journal overlay is gone; the journal lives on its own surface, and the
    // deep-link tab/trade-id state is declared with the surface block below.)

    // Refs for functions defined later but needed by useTradeLogging (breaks circular dependency)
    //
    // Typed from the hook that DEFINES the function rather than as
    // `(...args: any[]) => any`. The indirection is still needed — the send
    // path is declared hundreds of lines below the hooks that call it — but the
    // bridge no longer erases the signature: if `handleSendMessage` gains or
    // reorders a parameter, this wrapper stops compiling instead of forwarding
    // the wrong argument at runtime. Deriving from `ReturnType<typeof hook>`
    // also means the two cannot drift apart by hand.
    type SendMessage = ReturnType<typeof useAnalysisPipeline>['handleSendMessage'];
    const handleSendMessageRef = useRef<SendMessage | null>(null);
    const stableHandleSendMessage = useCallback<SendMessage>((...args) => {
        const send = handleSendMessageRef.current;
        // The ref is written during render, further down, on purpose: both
        // functions are declared hundreds of lines after the hooks that need
        // them. So the only way to arrive here with nothing wired is a caller
        // that fires DURING the same render pass — a bug in that caller.
        //
        // Say so, rather than `current?.(...)` behind an `as`. Optional chaining
        // here returns `undefined` typed as the pipeline's real result, so the
        // failure surfaces much later as a confusing property-of-undefined
        // crash in a caller that looks blameless. Throwing costs one branch and
        // removes the cast entirely — the return type is now genuinely the
        // hook's, with nothing asserting otherwise.
        if (!send) {
            throw new Error('handleSendMessage was called before the analysis pipeline was wired');
        }
        return send(...args);
    }, []);

    // ─── Journal auto-refresh ────────────────────────────────────────────
    // Every logged trade (WIN/LOSS/ENTRY_NOT_HIT) re-runs the AI Review
    // (Pattern Memory) automatically instead of waiting for the manual
    // "Regenerate" button. The handler is STABLE (useCallback + latest-ref)
    // so useTradeLogging's memoized callbacks don't re-arm on every App
    // render; the 1.2s debounce collapses rapid multi-trade logging into a
    // single regeneration.
    const journalAutoRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const regenerateFinalSummaryRef = useRef<() => void>(() => {});
    const handleJournalAutoRefresh = useCallback(() => {
        if (journalAutoRefreshTimerRef.current) clearTimeout(journalAutoRefreshTimerRef.current);
        journalAutoRefreshTimerRef.current = setTimeout(() => {
            journalAutoRefreshTimerRef.current = null;
            regenerateFinalSummaryRef.current();
        }, 1200);
    }, []);
    useEffect(() => () => {
        if (journalAutoRefreshTimerRef.current) clearTimeout(journalAutoRefreshTimerRef.current);
    }, []);

    // Trade logging state and handlers (extracted to hooks/useTradeLogging.ts)
    // Bound names here are a contract: every one is used, and a test enforces
    // it. Thirteen dead bindings were removed when this surface shrank.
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

    // The three leverage handlers useConversationLeverage used to return are
    // gone: nothing called them. The state stays — the composer and the desk
    // both bind to it — but the hook is pure derivation with no effects, so
    // calling it bought nothing. @typescript-eslint/no-unused-vars had been
    // reporting all three at this line for the life of the file.
    // (i/n) progress for the manual insight-generation loops (App only shows
    // a boolean spinner otherwise; a 50-trade rewrite runs for minutes).
    const [, setInsightProgress] = useState<{ done: number; total: number } | null>(null);
    const appRef = useRef<HTMLDivElement>(null);
    // ── Scroll-to-message bridge (audit UI-shell fix, 2026-09-15) ──────────
    // The main transcript lives in the trade surface's Chart AI dock
    // (TradeChatPanel owns the scroll box and renders the rows through
    // react-virtuoso), so the old virtuosoRef App held could never be attached
    // and both scroll affordances were silent no-ops. The dock registers a
    // scrollToMessage(id) function here on mount (and null on unmount); "Jump
    // to latest analysis" and the gallery's Locate call it. Ids are the
    // chatStore entry ids, which the dock resolves to a row INDEX — the row
    // being located is usually outside the mounted window.
    const scrollToMessageRef = useRef<((messageId: string) => boolean) | null>(null);
    // A "Show the trade" pressed from another surface can only land the user
    // on Trade — the dock that owns the scroller is not mounted yet. The id
    // parks here and replays once the dock registers.
    const pendingLocateRef = useRef<string | null>(null);
    const registerScrollToMessage = useCallback((fn: ((messageId: string) => boolean) | null): void => {
        scrollToMessageRef.current = fn;
        if (fn && pendingLocateRef.current) {
            const id = pendingLocateRef.current;
            pendingLocateRef.current = null;
            fn(id);
        }
    }, []);
    // ── Nav rail (D2) ───────────────────────────────────────────────────────
    // The rail is the navigation now: a 56px column that expands to 280px,
    // instead of a drawer the whole surface list was hidden behind.
    //
    // The preference is persisted like every other layout choice, but the
    // window gets the last word: below 1024px there is no room for a 280px
    // panel beside a chart, so the rail is a rail regardless of what the user
    // last chose. That override is applied at RENDER time rather than stored
    // back, so widening the window restores the choice the user actually made
    // instead of leaving it silently overwritten.
    const [isNavRailExpanded, setIsNavRailExpanded] = useState(() => {
        try {
            return localStorage.getItem(NAV_RAIL_KEY) !== 'collapsed';
        } catch { return true; }
    });
    const [isNavViewportNarrow, setIsNavViewportNarrow] = useState(
        () => typeof window !== 'undefined' && window.innerWidth < NAV_RAIL_AUTO_COLLAPSE_PX,
    );
    // Agent access (desktop): answer external agents' requests with the desk's
    // own executor. A no-op in the browser build and while access is off
    // (main has no endpoint then, so nothing is ever forwarded).
    useEffect(() => {
        let cancelled = false;
        void import('./services/infrastructure/agentBridgeService').then((m) => {
            if (!cancelled) m.startAgentBridge();
        });
        return () => {
            cancelled = true;
            void import('./services/infrastructure/agentBridgeService').then(m => m.stopAgentBridge());
        };
    }, []);
    useEffect(() => {
        const onResize = () => setIsNavViewportNarrow(window.innerWidth < NAV_RAIL_AUTO_COLLAPSE_PX);
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, []);
    useEffect(() => {
        try { localStorage.setItem(NAV_RAIL_KEY, isNavRailExpanded ? 'expanded' : 'collapsed'); }
        catch { /* private mode */ }
    }, [isNavRailExpanded]);
    // Below NAV_RAIL_AUTO_COLLAPSE_PX the rail is not a column, it is a wall —
    // so a user-OPENED rail at those widths is an overlay instead. Without the
    // second flag the narrow override won whatever the header button did, and
    // "Expand navigation" was rendered, advertised with aria-controls, and did
    // nothing: at 390px the five surfaces were reachable only by Alt+1..5.
    const [isNavOverlayOpen, setIsNavOverlayOpen] = useState(false);
    const isNavRailOpen = isNavRailExpanded && (!isNavViewportNarrow || isNavOverlayOpen);
    const isNavOverlay = isNavViewportNarrow && isNavRailOpen;
    const toggleNavRail = useCallback(() => {
        // Toggle the EFFECTIVE state, not the stored preference: at narrow
        // widths the preference can read `expanded` while the rail is closed.
        const willOpen = !isNavRailOpen;
        if (isNavViewportNarrow) {
            setIsNavOverlayOpen(willOpen);
            if (willOpen) setIsNavRailExpanded(true);
        } else {
            setIsNavRailExpanded(willOpen);
            setIsNavOverlayOpen(false);
        }
    }, [isNavRailOpen, isNavViewportNarrow]);
    // Closing the drawer leaves the stored choice alone, so widening the window
    // puts the rail back where the user left it.
    const closeNavOverlay = useCallback(() => setIsNavOverlayOpen(false), []);
    // The rail's dragged width is shared by both modes — the shell rail and
    // AgentsView's richer column are the same column at the same x — so the
    // mode hop does not restack the content behind a different-width sidebar.
    const railResize = useColumnResize({
        storageKey: NAV_RAIL_WIDTH_KEY,
        defaultWidth: NAV_RAIL_EXPANDED_PX,
        minWidth: NAV_RAIL_MIN_PX,
        maxWidth: NAV_RAIL_MAX_PX,
        edge: 'right',
    });

    // Chart AI dock routing (the Agents surface is gone — roster clicks open
    // sessions inside the trade surface through chatStore directly).

    // Casual-chat model (used when ensemble is off): app-wide preference,
    // persisted in Preferences. Empty until loaded or chosen — the pipeline
    // falls back to the first ready provider's model.
    const [selectedChatModel, setSelectedChatModel] = useState(() => {
        try { return localStorage.getItem(PREF_KEYS.CASUAL_CHAT_MODEL) || ''; } catch { return ''; }
    });
    // The one model-change writer for every chat home is the dock composer's
    // own handler (app-wide default AND the active session row); the Agents
    // surface's separate chip died with the workspace merge.
    const chatModelReadyRef = useRef(false);
    useEffect(() => {
        let cancelled = false;
        getPreference(PREF_KEYS.CASUAL_CHAT_MODEL).then(v => {
            if (cancelled) return;
            if (v) {
                try { localStorage.setItem(PREF_KEYS.CASUAL_CHAT_MODEL, v); } catch { /* ignore */ }
                setSelectedChatModel(v);
            }
            chatModelReadyRef.current = true;
        });
        return () => { cancelled = true; };
    }, []);
    useEffect(() => {
        if (!chatModelReadyRef.current && !selectedChatModel) return;
        if (selectedChatModel) {
            setPreference(PREF_KEYS.CASUAL_CHAT_MODEL, selectedChatModel);
            try { localStorage.setItem(PREF_KEYS.CASUAL_CHAT_MODEL, selectedChatModel); } catch { /* ignore */ }
        } else if (chatModelReadyRef.current) {
            removePreference(PREF_KEYS.CASUAL_CHAT_MODEL);
            try { localStorage.removeItem(PREF_KEYS.CASUAL_CHAT_MODEL); } catch { /* ignore */ }
        }
    }, [selectedChatModel]);

    // SINGLE ACTIVE MODEL: skill reformatting runs on the composer's pick —
    // the one model decision in the app. A legacy stored format pick
    // (skill_format_model_v1) survives only as an invisible fallback for
    // installs that had one; there is no second picker in the UI.
    const skillFormatPair = useMemo(() => {
        if (selectedChatModel) return selectedChatModel;
        try {
            const legacy = localStorage.getItem('skill_format_model_v1');
            if (legacy) return legacy;
        } catch { /* private mode */ }
        const first = readyProviders[0];
        if (!first) return '';
        const model = first.selectedModel || first.models[0];
        return model ? `${first.id}::${model}` : '';
    }, [selectedChatModel, readyProviders]);

    // The composer's model selection is provider-qualified
    // (`providerId::modelId`) so a model name offered by TWO providers
    // answers from the one the user actually picked, not whichever provider
    // happened to be scanned first. Migrate the legacy bare-model preference
    // to the qualified form once the provider list exists.
    const chatModelMigratedRef = useRef('');
    useEffect(() => {
        if (!selectedChatModel || selectedChatModel.includes('::')) return;
        if (chatModelMigratedRef.current === selectedChatModel) return;
        if (providerConfigs.length === 0) return;
        chatModelMigratedRef.current = selectedChatModel;
        const owner = providerConfigs.find(c => isProviderReady(c) && c.selectedModel === selectedChatModel)
            ?? providerConfigs.find(c => isProviderReady(c) && c.models.includes(selectedChatModel))
            ?? providerConfigs.find(c => c.selectedModel === selectedChatModel)
            ?? providerConfigs.find(c => c.models.includes(selectedChatModel));
        if (owner) setSelectedChatModel(`${owner.id}::${selectedChatModel}`);
    }, [providerConfigs, selectedChatModel]);

    // ─── Bot Mode — pipeline bridge ────────────────
    // The pipeline is instantiated above the roster state, so it reads the
    // active bot + dispatches replies through refs assigned during render
    // (same pattern as handleSendMessageRef / loggedTradesRef).
    const botThreadStateRef = useRef<{ thread: ThreadSelection; bots: AgentBot[] }>({
        thread: { kind: 'team' },
        bots: [],
    });
    const mailboxRef = useRef<UseBotMailboxResult | null>(null);
    const getActiveBotForPipeline = useCallback(() => {
        const { thread, bots: roster } = botThreadStateRef.current;
        if (thread.kind !== 'bot') return null;
        const bot = roster.find(b => b.id === thread.botId);
        if (!bot) return null;
        return {
            id: bot.id,
            name: bot.name,
            providerId: bot.providerId,
            modelId: bot.modelId,
            systemPrompt: buildBotSystemPrompt(bot, {
                persona: readBotSystemMarkdown(bot.id),
                notes: readBotMemoryMarkdown(bot.id),
                teammates: roster,
            }),
        };
    }, []);
    const handleBotReplyForPipeline = useCallback((messageId: string, rawText: string): void => {
        const { thread, bots: roster } = botThreadStateRef.current;
        if (thread.kind !== 'bot') return;
        const bot = roster.find(b => b.id === thread.botId);
        if (!bot) return;
        // User-initiated turn: its DMs start a fresh chain at hop 0.
        mailboxRef.current?.dispatchFromBotReply(bot, messageId, rawText, 0);
    }, []);

    // Analysis pipeline state, refs, and handlers (extracted to hooks/useAnalysisPipeline.ts)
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

    // Background compaction lives HERE, not on one surface: the conversation
    // store is global, and the dock (Analyze) and the Chat surface both read
    // `threadSummary` on their next send. A hook mounted only in AgentsView
    // never wrote a digest for a trader who only used the dock. The window is
    // the selected model's resolved window, so a 128k model compacts at 80% of
    // 128k — not 80% of the 1M default.
    const compactionComplete = useCallback(async (prompt: string): Promise<string> => {
        const fn = await resolveCompactionComplete();
        if (!fn) throw new Error('No ready provider for background compaction.');
        return fn(prompt);
    }, []);
    const compactionMessages = useMemo<ChatMessage[]>(
        () => messages.map(m => ({
            role: m.role === MessageRole.AI ? 'assistant' : m.role === MessageRole.SYSTEM ? 'system' : 'user',
            content: typeof m.text === 'string' ? m.text : '',
        })),
        [messages],
    );
    const compactionOwner = useMemo(() => {
        const pair = activeModelPairValue || selectedChatModel;
        if (pair && pair.includes('::')) {
            const [pid, ...rest] = pair.split('::');
            const mid = rest.join('::');
            const match = readyProviders.find(p => p.id === pid && (!mid || p.selectedModel === mid || p.models.includes(mid)));
            if (match) return mid ? { ...match, selectedModel: mid } : match;
        }
        return readyProviders.find(p => p.selectedModel === selectedChatModel)
            ?? readyProviders.find(p => p.models.includes(selectedChatModel))
            ?? readyProviders[0];
    }, [readyProviders, selectedChatModel, activeModelPairValue]);
    const compactionWindowTokens = useMemo(
        () => resolveContextWindow({
            id: compactionOwner?.id,
            name: compactionOwner?.name,
            selectedModel: compactionOwner?.selectedModel || chatModelIdOf(selectedChatModel),
            contextWindowTokens: compactionOwner?.contextWindowTokens,
            modelContextWindows: compactionOwner?.modelContextWindows,
        }).tokens,
        [compactionOwner, selectedChatModel],
    );
    useBackgroundCompaction({
        conversationId: activeConversationId ?? null,
        messages: compactionMessages,
        windowTokens: compactionWindowTokens,
        busy: isAnalysisInProgress,
        existingSummary: activeConversation?.threadSummary,
        complete: compactionComplete,
        onSummary: setThreadSummary,
    });

    // Regime-matched provider win rates for the CURRENT market regime — feeds
    // the lens auto-assign (Team modal) so routing prefers who actually wins
    // in this kind of market, not a blended all-time number.

    // Session-guard verdict (Batch 2): deterministic day-P&L/trade-cap/streak
    // state over the journal — drives the composer banner and is injected
    // into the debate context so the moderator weighs it when grading.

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
    // The Send button must never look active when no provider can actually
    // run — a mode toggle can't conjure providers out of thin air (the
    // pipeline toasts "No AI Providers Enabled" on send).


    // ... (useEffects) ...

    // Offline Queue: Sync when coming back online
    useEffect(() => {
        const updateQueueCount = async () => {
            try {
                const count = await offlineQueue.getCount();
                setPendingQueueCount(count);
            } catch (e) {
                console.error('[OfflineQueue] Failed to get queue count:', e);
            }
        };

        // Load initial queue count
        updateQueueCount();

        // When coming back online, process the queue
        if (wasOffline && isOnline) {
            console.log('[OfflineQueue] Back online, processing queued requests...');
            offlineQueue.process({
                onAnalysis: async (payload) => {
                    // Re-dispatch queued analyses with their original charts
                    // (dataURLs persisted at enqueue time). AWAIT the run's
                    // promise: processQueue awaits this callback before it
                    // removes the item, so the queued analysis is only
                    // dropped once the pipeline run actually ENDS — previously
                    // the fire-and-forget call resolved at the first internal
                    // await and the item vanished the moment a run merely
                    // STARTED (audit §2.3).
                    //
                    // Resolving is NOT the same as succeeding. handleSendMessage
                    // catches a failing analysis internally (error bubble / rate
                    // / quota) and resolves with { ok:false }; a bare await
                    // would still dequeue that dead run. Throw on ok:false so
                    // the existing retryCount / exponential-backoff / MAX_RETRIES
                    // path applies instead of silently losing the work.
                    const images = (payload?.images || []).map((url: string, i: number) => ({
                        file: dataUrlToFile(url, `chart-${i + 1}.png`),
                        dataURL: url,
                        isLoading: false,
                    }));
                    const outcome = await handleSendMessage(payload?.prompt || '', images);
                    if (outcome && outcome.ok === false) {
                        throw new Error('Queued analysis replay failed — deferring to the retry/backoff path.');
                    }
                },
                onItemProcessed: () => updateQueueCount(),
                onQueueEmpty: () => setPendingQueueCount(0)
            });
        }
    }, [isOnline, wasOffline, handleSendMessage]);

    // --- AUTOMATIC MEMORY COMPRESSION --- DISABLED to save tokens
    // Thread Memory (Layer 2) is no longer used, so no need to compress chat history
    // useEffect(() => {
    //     const compressMemory = async () => {
    //         if (!activeConversationId || !activeConversation || messages.length === 0) return;
    //         if (messages.length > 5 && messages.length % 8 === 0) {
    //             try {
    //                 const newSummary = await MemoryService.compressChatHistory(messages, activeConversation.threadSummary || '', memoryProvider);
    //                 updateActiveConversation(c => ({
    //                     ...c,
    //                     threadSummary: newSummary
    //                 }));
    //             } catch (e) {
    //                 console.error("Memory compression failed:", e);
    //             }
    //         }
    //     };
    //     compressMemory();
    // }, [messages.length, activeConversationId]);

    const resetAppStateRef = useRef<((usernameToSave?: string | null) => Promise<void>) | null>(null);
    const resetAppState = useCallback((usernameToSave?: string | null) => {
        return resetAppStateRef.current ? resetAppStateRef.current(usernameToSave) : Promise.resolve();
    }, []);

    // User Profile state and handlers (extracted to hooks/useUserProfiles.ts)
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


    // Track the previous active user in a ref mutated by this
    // effect itself. (A render-phase read of activeUsernameRef made
    // `previous` equal the NEW username right after a switch — the
    // cache-clear and backup-stop below never fired, so one user's cached
    // AI responses and 30-min backup scheduler leaked into the next user's
    // session. The ref initializes from the session user so a same-user boot
    // is a no-op.)
    const previousUsernameRef = useRef<string | null>(activeUsernameRef.current);
    useEffect(() => {
        // Legacy migration: delete the AI response-cache IndexedDB left by
        // older builds. Analysis never reads or writes an AI response cache —
        // only tool/data caches (market data, kline, desk tools) remain.
        try { indexedDB.deleteDatabase('august-cache'); } catch { /* no-op */ }
    }, []);
    useEffect(() => {
        const previous = previousUsernameRef.current;
        const current = activeUsername ?? null;
        if (previous !== current) {
            // Stop the old user's backup scheduler; loadUserData starts
            // a fresh one for the new user.
            if (previous !== null) void import('./services/infrastructure/BackupService').then(m => m.stopAutoBackup());
            // No AI response cache exists to clear (removed). Only tool/data
            // caches remain, which are in-memory and never persist across
            // users or reloads.
        }
        previousUsernameRef.current = current;
    }, [activeUsername]);

    // Final cleanup — stop the auto-backup scheduler when the app unmounts.
    useEffect(() => {
        return () => {
            void import('./services/infrastructure/BackupService').then(m => m.stopAutoBackup());
        };
    }, []);

    // ─── Command palette (Ctrl/Cmd+K) ─────────────────────────────────────
    // Declared here (before the Esc handler) because the handler gates on
    // these overlay flags.

    // ─── Saved analyses gallery ────────────────────────────────────────────
    // Strategy Studio — the browse/annotate surface for the playbook library.
    // Strategy Studio moved to a surface (useSurface) — no overlay flag.

    // Chat-mode agent roster (extracted to hooks/useAgentThreads.ts):
    // bots/groups state + subscription, thread selection, unread badges,
    // and roster CRUD with confirm dialogs.
    const {
        activeThread, setActiveThread,
        bots, groups,
        isNewBotOpen, setIsNewBotOpen,
        isNewGroupOpen, setIsNewGroupOpen,
        groupEditTarget, setGroupEditTarget,
        selectBotThread, selectGroupThread,
        createBot, createGroup, updateGroupMembers,
        deleteGroup,
    } = useAgentThreads({
        activeUsername, setSelectedChatModel, confirmDialog,
    });


    // ─── Groups ARE the debate room (Team/group merge) ─────────────────
    // Opening a group re-arms the ensemble with the room's members
    // (selectGroupThread). Personas ride the MEMBER bots; no separate
    // team store, no seat activation — one room concept.

    // Group runner: one prompt fans out to the members serially.
    const appendGroupMessage = useCallback((msg: Message) => {
        updateMessages(prev => [...prev, msg]);
    }, [updateMessages]);
    const patchGroupMessage = useCallback((id: string, patch: Partial<Message>) => {
        updateMessages(prev => prev.map(m => (m.id === id ? { ...m, ...patch } : m)));
    }, [updateMessages]);
    const { workingBotId, isRunning: groupRunning, activity, runGroupThread, cancelRun: cancelGroupRun } = useAgentGroups({
        providerConfigs,
        appendMessage: appendGroupMessage,
        patchMessage: patchGroupMessage,
        username: activeUsername,
        // Hybrid Intelligence room toggle: shares the main hybrid
        // switch — the same live-data gate the debate pipeline uses.
        hybridEnabled: isHybridIntelligenceEnabled,
        // WS-3: room turns teach their speakers too — same write-back the
        // 1:1 mailbox gets (lesson → memory.md, closed trades → evidence).
        loggedTradesRef,
    });
    const toggleGroupHybrid = useCallback(() => {
        setIsHybridIntelligenceEnabled(v => !v);
    }, [setIsHybridIntelligenceEnabled]);
    // ─── Bot Mode — teammate DMs ────────────────────
    // Per-target serial queues; a DM runs the target bot's turn (persona +
    // notes + teammate protocol) and its reply's [[dm:@…]] markers deliver
    // the next hop or wake the sender with a notice. The pipeline bridge
    // (getActiveBotForPipeline / handleBotReplyForPipeline) reads through
    // these refs, which are assigned during render below.
    const mailbox = useBotMailbox({
        bots,
        providerConfigs,
        username: activeUsername,
        messagesRef,
        appendMessage: appendGroupMessage,
        patchMessage: patchGroupMessage,
        // Same live-data gate the rooms use: with Hybrid Intelligence ON,
        // a bot in its own thread reasons over live prices too.
        hybridEnabled: isHybridIntelligenceEnabled,
        // WS-3: bot turns fold closed bot-authored trades back into the
        // shared learning loop (skills + evidence), same as chart AI closes.
        loggedTradesRef,
    });
    mailboxRef.current = mailbox;
    botThreadStateRef.current = { thread: activeThread, bots };
    const sendGroupThread = useCallback((prompt: string) => {
        if (activeThread.kind !== 'group') return;
        const group = groups.find(g => g.id === activeThread.groupId);
        if (group) void runGroupThread(group, prompt, bots);
    }, [activeThread, groups, bots, runGroupThread]);
    // Reply in thread: a direct @everyone round into the SAME room —
    // members' incremental context (lastSeenIndex) already carries the
    // prior thread, so the round continues it in place. Same shape as a
    // new-thread send; GroupChatView gates the affordance on this prop.
    const sendGroupReply = useCallback((prompt: string) => {
        if (activeThread.kind !== 'group') return;
        const group = groups.find(g => g.id === activeThread.groupId);
        if (group) void runGroupThread(group, prompt, bots);
    }, [activeThread, groups, bots, runGroupThread]);
    /** The room view, hoisted so both the Chart AI dock and the Agents surface
     *  render the SAME room from the SAME runners instead of two copies that
     *  can drift. */
    const renderGroupSurface = useCallback((groupId: string): React.ReactNode => {
        const group = groups.find(g => g.id === groupId);
        if (!group) return <p className="p-4 text-ui-dense leading-5 text-zinc-500">This room was deleted.</p>;
        return (
            <React.Suspense fallback={<RoomSkeleton />}>
                <GroupChatView
                    group={group}
                    bots={bots}
                    messages={messages}
                    activity={activity}
                    workingBotId={workingBotId}
                    isRunning={groupRunning}
                    onSendThread={sendGroupThread}
                    onReplyInThread={sendGroupReply}
                    onCancelRun={cancelGroupRun}
                    hybridEnabled={isHybridIntelligenceEnabled}
                    onToggleHybrid={toggleGroupHybrid}
                    onEditGroup={() => {
                        setGroupEditTarget(group);
                        setIsNewGroupOpen(true);
                    }}
                    onDeleteGroup={() => deleteGroup(group.id)}
                />
            </React.Suspense>
        );
    }, [groups, bots, messages, activity, workingBotId, groupRunning, sendGroupThread,
        sendGroupReply, cancelGroupRun, isHybridIntelligenceEnabled, toggleGroupHybrid,
        setIsNewGroupOpen, deleteGroup]);
    // The verdict whose Entry/SL/TP the chart draws: the newest row that settled
    // a plan. Keyed on the proposal a tool turn stamps on its own row, with the
    // legacy analysis field as the fallback for pre-debate history.
    const chartVerdict = useMemo(() => latestChartVerdict(messages), [messages]);

    // Esc cancels an in-progress analysis (including the debate phase). Never
    // fires while the user is typing in an input/textarea/contenteditable, and
    // never while an overlay is open — overlays close themselves on Esc (their
    // own keydown handlers), and one Esc must not both close an overlay AND
    // cancel a running analysis.
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return;
            const target = e.target as HTMLElement | null;
            const isTyping = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
            if (isTyping) return;
            const anyOverlayOpen = isSettingsMenuVisible || isUserModalOpen || isWatchListVisible;
            if (anyOverlayOpen) {
                // Overlays with their own document-level Esc handlers
                // (SettingsMenu, command palette, Journal, LiveMarket, dialogs)
                // close themselves. Close the gate-owned overlays here so one
                // Esc never both closes an overlay AND cancels a running
                // analysis — but never cancels while anything is open.
                if (isWatchListVisible) setIsWatchListVisible(false);
                return;
            }
            if (isAnalysisInProgress) {
                handleCancelAnalysis();
                toast.info('Analysis cancelled', 'Anything it had already produced stays in the chat.');
            }
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
    }, [isAnalysisInProgress, handleCancelAnalysis, toast, isSettingsMenuVisible, isUserModalOpen, isWatchListVisible]);

    // ─── View model reasoning (Think tab deep link) ────────────────────────
    // Opens the Trading Journal's Think tab focused on the reasoning records
    // of the clicked analysis card. The reasoning set is keyed by the
    // analysis createdAt, so resolve it via the card (message) id.

    // The model's watches and the trade-plan level hits subscribe HERE, on
    // the surface that never unmounts — but only for the OS ping: the
    // harness RECORD is queued by the services themselves at the moment the
    // state is deleted or latched, so no trigger's record can depend on any
    // component being mounted (the review's zero-listener class).
    useEffect(() => {
        const unwatch = watchService.subscribe((fired) => {
            if (fired.expired) return; // a lapse is recorded in the thread; an OS banner for it is noise
            const w = fired.watch;
            const cond = w.kind === 'price'
                ? `${w.symbol} ${w.condition} ${w.price}${fired.price !== null ? ` (now ${fired.price})` : ''}`
                : `${w.symbol} scheduled re-check is due`;
            void notify('Chart AI watch fired', `${cond} — ${w.note}`, { tag: w.id });
        });
        const unlevel = levelWatch.subscribe((hit, plan) => {
            void notify(`${plan.symbol} ${hit.label} hit`, `${hit.label} @ ${hit.price} reached (mark ${hit.hitPrice}). Chart AI is reviewing the plan.`, { tag: hit.levelId });
        });
        return () => { unwatch(); unlevel(); };
    }, []);

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            // Ctrl/Cmd+, opens Settings — the platform convention the activity
            // rail advertises in its tooltip. It was advertised but never
            // bound, so the kbd hint was a dead affordance.
            if ((e.ctrlKey || e.metaKey) && e.key === ',') {
                e.preventDefault();
                setIsSettingsMenuVisible(true);
            }
            // Ctrl/Cmd+B collapses and expands the nav rail. Matches the reference
            // clients, and is checked BEFORE the Ctrl+B that the rich-text
            // surfaces would otherwise claim — nothing else in this app binds
            // it, but the composer does contain a focusable text field.
            if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'b') {
                e.preventDefault();
                toggleNavRail();
            }
            // Ctrl/Cmd+Shift+E steps the composer's thinking tier (E-51 ruling
            // D-B). It fires ONLY while a panel with an Effort section is on
            // screen, and the key hint beside that label is printed in the same
            // commit for the same reason: a chord bound where nothing shows the
            // result is a key that lies about what it changes. A panel session
            // and a bot turn render no dial, so neither answers to this — see
            // components/shared/effortDial.ts.
            if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && effortDialUp() && e.key.toLowerCase() === 'e') {
                e.preventDefault();
                chatStore.setActiveEffort(nextEffortTier(chatStore.getActiveEffort()));
            }
            // Alt+1..6 jumps the nav-rail surfaces (Minara nav; Alt keeps
            // the browser/Electron Ctrl+number tab-switching intact).
            const SURFACE_KEYS: Record<string, AppSurface> = {
                '1': 'trade', '4': 'agents',
            };
            if (e.altKey && !e.ctrlKey && !e.metaKey && SURFACE_KEYS[e.key]) {
                e.preventDefault();
                selectSurface(SURFACE_KEYS[e.key]);
            }
            // Alt+D — the [Desk | Chat] layout toggle (owner ruling 1).
            if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'd' || e.key === 'D')) {
                e.preventDefault();
                setWorkspaceLayout(toggleWorkspaceLayoutPersisted());
            }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [selectSurface, setIsSettingsMenuVisible, toggleNavRail, surface]);




    // True once the ACTIVE profile's data has actually loaded. Owned here
    // because the autosave below is constructed before the loader further
    // down, and both must agree: data may only be written for a profile that
    // loaded. A load that throws used to adopt the username anyway, and the
    // debounced autosave then wrote stale (or empty) state over that profile.
    const profileReadyRef = useRef(false);

    // Profile persistence (extracted to hooks/useProfilePersistence.ts):
    // heavy DATA save, light SETTINGS save, mid-run heartbeat, unload flush.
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


    // --- ACCURACY MODE THEME HANDLER ---
    // Maintain consistent dark theme regardless of mode
    useEffect(() => {
        if (appRef.current) {
            // Remove all legacy theme classes and use consistent dark theme
            appRef.current.classList.remove('bg-zinc-950', 'bg-[#000000]', 'bg-[#000000]');
            appRef.current.classList.add('bg-zinc-950');
        }
    }, []);



    // The lens/ensemble settings are gone; delete the keys an older build left
    // behind so no setting the app cannot explain survives the upgrade.
    useEffect(() => { void stripRemovedAppSettings(); }, []);

    // The Agents desk is NOT seeded. Nothing here creates bots any more, so a
    // fresh profile opens on the empty rail AgentsView already renders and an
    // agent exists only because the trader made one. The built-in Macro,
    // Technical and Risk analysts were removed by owner ruling: a roster the
    // app invents is not a chat the trader chose, and an effect that rewrites a
    // named bot model from a Settings picker they never pressed is worse.

    // ToolForge + memory amendments: models can PROPOSE mid-debate; the
    // user only sees them in Settings, so surface each arrival as a toast
    // (the tool result already tells the model it landed as a candidate).
    useEffect(() => {
        const onForged = (e: Event): void => {
            const d = (e as CustomEvent<{ id?: string; name?: string }>).detail;
            toast.warning('New tool proposal', `${d?.name ?? 'A model'} proposed a desk tool — approve or retire it in Skills → Forged tools.`);
        };
        const onAmendment = (e: Event): void => {
            const d = (e as CustomEvent<{ id?: string; fileName?: string }>).detail;
            toast.warning('Memory correction', `${d?.fileName ?? 'A file'} has a model-written correction — the before/after log and Undo are in Settings → Memory.`);
        };
        // GAP-b: the refresh_journal_review desk tool reaches this through the
        // event — the SAME debounced regeneration a logged trade triggers.
        const onJournalRefreshRequest = (): void => handleJournalAutoRefresh();
        window.addEventListener('august:journal-refresh', onJournalRefreshRequest);
        window.addEventListener(FORGED_PROPOSAL_EVENT, onForged);
        window.addEventListener(AMENDMENT_EVENT, onAmendment);
        return () => {
            window.removeEventListener('august:journal-refresh', onJournalRefreshRequest);
            window.removeEventListener(FORGED_PROPOSAL_EVENT, onForged);
            window.removeEventListener(AMENDMENT_EVENT, onAmendment);
        };
    }, [toast]);


    // Update ref for useTradeLogging (breaks circular dependency)
    handleSendMessageRef.current = handleSendMessage;


    // ... (handleAssistantChat remains unchanged) ...


    const handleUpdateSummaryCharLimit = (limit: number) => setSummaryCharLimit(limit);


    // Journal CRUD handlers (extracted to hooks/useTradeJournalActions.ts)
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
    useEffect(() => {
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

    // Conversation housekeeping (extracted to hooks/useConversationHousekeeping.ts):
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

    // F3: New conversation (Ctrl/Cmd+N shortcut + palette action).
    // Reuse an existing blank session instead of minting another empty one —
    // "New" from a filled session should return to the unused blank tab.



    const confirmAutopilotRef = useRef<(messageId: string) => void>(() => {});

    // Watch list + outcome autopilot (extracted to hooks/useWatchAndAutopilot.ts):
    // pinned-signal derivations and handlers, autopilot registration and
    // resolutions, and the deferred watch-list actions.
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

    /** Drives the dock's Pin chip. The flag lives on the Message, so a chat
     *  entry is pinable only through the analysis message id the bridge
     *  stamped on it (TradeChatPanel's data-message-id). */
    const pinnedMessageIds = useMemo(
        () => new Set(messages.filter(m => m.watched).map(m => m.id)),
        [messages],
    );

    const handleStartNewConversation = handleNewConversation;

    // (handleApplyStrategy / handleRemoveStrategy left with the StrategySearch
    // overlay — P-4; the activation card is the writer now.)

    // The record surfaces' desk doors (P-5/P-6): a tap anywhere switches the
    // shell to the workspace first — the dock only mounts there — and the
    // delayed second event (utils/askDesk) reaches the mounted panel.
    useEffect(() => {
        const onGotoWorkspace = (): void => {
            setIsSettingsMenuVisible(false);
            setSurface('trade');
        };
        window.addEventListener('august:goto-workspace', onGotoWorkspace);
        return () => window.removeEventListener('august:goto-workspace', onGotoWorkspace);
    }, [setSurface]);

    // F4: "Re-run debate" — re-dispatches the original prompt + chart images
    // through the normal pipeline so the user gets a fresh debate for the
    // same setup (also the missing retry path for failed analyst slots).
    // Shared by the manual Re-run button and price-triggered setup watches.
    // Failed-run retry: rebuild the exact prompt + charts from the user
    // message the failed run was sent with (the error bubble carries its id).
    // ── Chart AI dock bridges ─────────────────────────────────────────────
    // "Full analysis" from the trade chat: run the SAME pipeline the Chat
    // surface runs, resolve with the verdict summary so the dock shows the
    // answer in its own transcript.
    // "Log this trade" from a Chart AI proposal → append a PENDING analysis
    // message. The outcome autopilot (useWatchAndAutopilot) registers it and
    // scores it against the real outcome, so a chat-proposed trade is tracked
    // like any other logged position.
    //
    // It awaits the gate stamp before writing anything. The plan's card and the
    // level-watch appear instantly (present_trade starts the scan and does not
    // wait), but the JOURNAL ROW is the one place a probability becomes a record,
    // so the cap has to be known here — and if the scan could not be measured,
    // logging fails CLOSED: an explicit confirm, a row stamped `gate:unavailable`,
    // and never a fabricated confidenceCap of 0.
    const handleLogProposedTrade = useCallback(async (proposal: TradeProposal, sessionId?: string): Promise<string | false> => {
        const gate = await ensureStamp(proposal, loggedTrades);
        const stamped: TradeProposal = { ...proposal, gate };
        if (gate.refusal) {
            // The card disables its own button, but a schedule, a replayed row
            // or a stale transcript can still reach this writer. The refusal is
            // the trader's own floor or an impossible plan, never a caution.
            toast.error('Plan refused by the gate', gate.refusal);
            return false;
        }
        // THE SESSION GUARD — the deterministic refusal of a NEW trade while a
        // guard rule is active (daily loss consumed, trade cap reached, streak
        // pause, post-loss cooldown). A closure read over `loggedTrades` here
        // would be stale: the stamp await above can take seconds, and a
        // settlement landing mid-await (autopilot trips the daily loss or
        // fills the cap while the trader sits on the card) must be seen. So
        // every decision point below reads the hook's LIVE ref, and the guard
        // runs at BOTH write sites: the dedupe recovery (which CREATES a row
        // when the receipt's row is gone — the bypass the independent review
        // found) and the first write. An already-logged plan resolving to its
        // existing row still needs no guard: nothing new is written. The
        // recourse is the gated path — a risk-change card loosening the limit
        // — never a same-moment override.
        const guardStateNow = () => {
            const settingsNow = getHarnessSettings();
            const config = getSessionGuardConfig();
            // F6 ruling: the daily standdown latches for the UTC day — see
            // applyDailyStanddownLatch.
            const verdict = applyDailyStanddownLatch(
                assessSession(liveLoggedTradesRef.current ?? loggedTrades, settingsNow.equityUsd, config),
                config,
            );
            return { verdict, guard: guardEnforcement(verdict) };
        };
        const guardBlockNow = (): string | null => guardStateNow().guard.block;
        if (gate.status === 'unavailable') {
            const ok = await confirmDialog({
                title: 'The gate could not be checked',
                message: `${gate.reason}. Logging now records this plan UNCAPPED, stamped gate:unavailable — its probability is NOT measured against fresh data.`,
                confirmLabel: 'Log without gate check',
                destructive: true,
            });
            if (!ok) return false;
        }
        // A Full analysis that called no market tool gets an amber notice on
        // its transcript row. Logging the plan is a second, durable claim, so
        // the warning must bind once: the trader acknowledges it here.
        const unverified = messages.some(m =>
            m.proposal?.planId === proposal.planId
            && (m.liveToolEvents?.desk ?? '').includes('NOTHING LOOKED UP'));
        if (unverified) {
            const ok = await confirmDialog({
                title: 'This plan was not checked against the tape',
                message: 'The Full analysis called no market tool before presenting this plan. Logging it records numbers the model did not look up. Log it anyway?',
                confirmLabel: 'Log unverified plan',
                destructive: true,
            });
            if (!ok) return false;
        }
        // planId dedupe, keyed on the JOURNAL ROW (`LoggedTrade.planId`) and
        // the pending card's own field — never on the headline string. The
        // dock's per-card map stops a double-click on one card; re-presenting
        // the same plan from another surface used to mint a byte-identical
        // second card because the only trace of the plan was prose.
        const duplicate = !!stamped.planId
            && (loggedTrades.some(t => t.planId === stamped.planId)
                || messages.some(m => m.planId === stamped.planId));
        if (duplicate) {
            // A prior attempt may have written the PENDING row/message but
            // failed to register the tracker. Retry registration for that
            // pending receipt; a settled plan needs nothing. The row id is
            // returned either way: one plan, one row — a replayed approval
            // resolves to the row that already exists, never a second one.
            const pendingReceipt = messages.find(m =>
                m.planId === stamped.planId && m.outcome === TradeOutcome.PENDING);
            if (pendingReceipt) {
                // The recovery CREATES a row whenever the receipt's row is
                // gone (the trader deleted it, or the crash ate the write) —
                // that is a NEW trade in the guard's terms, so the guard runs
                // here too. A row that still exists is resolution, not a new
                // write, and passes without the guard.
                const rowStillExists = liveLoggedTradesRef.current.some(t => t.id === pendingReceipt.id);
                if (!rowStillExists) {
                    const blocked = guardBlockNow();
                    if (blocked) {
                        toast.error('The session guard refuses a new trade', blocked);
                        return false;
                    }
                }
                const tracked = await trackProposedTrade(pendingReceipt);
                if (!tracked.ok) {
                    toast.error('Could not track this trade', tracked.error);
                    return false;
                }
                return pendingReceipt.id;
            }
            const loggedRow = loggedTrades.find(t => t.planId === stamped.planId);
            // No row and no pending receipt: the dedupe fired on a message
            // whose row is gone — nothing reversible exists, so the approval
            // did not land. (A SETTLED row's id is returned but the undo
            // refuses non-PENDING rows, so this can never un-settle one.)
            return loggedRow ? loggedRow.id : false;
        }


        const { guard: guardState } = guardStateNow();
        if (guardState.block) {
            toast.error('The session guard refuses a new trade', guardState.block);
            return false;
        }

        // The plan's own answer row carries the model and run identity, so the
        // accepted receipt copies them instead of arriving bare.
        const presenting = [...messages].reverse().find(m => m.role === MessageRole.AI && m.modelsUsed);
        const pendingReceipt = buildProposedTradeMessage(stamped, `proposed-${Date.now()}`, presenting);
        updateMessages(prev => [...prev, pendingReceipt]);
        // "Track this trade" writes the PENDING journal row and registers the
        // tracker. The receipt is already in the transcript; a failure keeps
        // the card live and leaves the PENDING row for the retry above.
        const tracked = await trackProposedTrade(pendingReceipt);
        if (!tracked.ok) {
            toast.error('Could not track this trade', tracked.error);
            return false;
        }
        // THE APPROVAL RECEIPT — one harness turn per decision, so the model
        // learns in the conversation that its plan was approved and which row
        // now owns it. A record, not a request: the receipt text fences
        // authority (no level moves, closes or risk changes without a fresh
        // card), and the authority tools themselves still only RECORD a
        // proposal — the structural half of the same fence.
        if (stamped.planId && !hasApprovalReceipt(stamped.planId)) {
            markApprovalReceipt(stamped.planId);
            chatStore.queueHarnessSignal(formatApprovalReceiptForModel({
                planId: stamped.planId,
                symbol: stamped.symbol,
                direction: stamped.direction,
                entry: stamped.entry,
                stopLoss: stamped.stopLoss,
                takeProfits: stamped.takeProfits,
                rowId: pendingReceipt.id,
                watchArmed: levelWatch.getArmedPlans().some(p => p.planId === stamped.planId),
                sessionGuard: guardState.warnings.length > 0 ? guardState.warnings.join(' ') : 'clear',
            }), sessionId);
        }
        return pendingReceipt.id;
    }, [updateMessages, loggedTrades, confirmDialog, messages, trackProposedTrade, toast]);

    // ── Decision-card writers, shared by BOTH chat homes (audit P-6) ──────
    // The AGENTS surface's card and the CHART AI dock's card apply through
    // these same two callbacks: the journal's own correction hooks (so a
    // confirmed correction carries correctedFrom/correctedAt/resolutionSource)
    // and the watch service (re-arm with the confirmed levels, or disarm on
    // close). The confirm half — marking the store's proposal decided — is
    // the only part that differs per surface, because each home keys its card
    // by its own row id.
    const applySettlementCorrection = useCallback((proposal: SettlementCorrectionProposal): void => {
        if (proposal.outcome !== undefined) handleUpdateTradeOutcome(proposal.tradeId, proposal.outcome);
        if (proposal.pnlAmount !== undefined || proposal.pnlPercent !== undefined) {
            handleUpdateTradePnL(proposal.tradeId, { pnlAmount: proposal.pnlAmount, pnlPercent: proposal.pnlPercent });
        }
        // The entry arm (GAP-a): the tape's price replaces the mis-logged one,
        // through the same journal writer a human edit calls.
        if (proposal.correctedEntry !== undefined) handleUpdateTradeEntry(proposal.tradeId, proposal.correctedEntry);
    }, [handleUpdateTradeOutcome, handleUpdateTradePnL, handleUpdateTradeEntry]);
    const applyTradeAction = useCallback((proposal: TradeActionProposal): void => {
        void (async () => {
            const { arm, disarm, getArmedPlans } = await import('./services/trade/levelWatchService');
            if (proposal.kind === 'close') {
                disarm(proposal.planId);
                return;
            }
            const plan = getArmedPlans().find(p => p.planId === proposal.planId);
            if (!plan) return;
            arm({
                ...plan,
                ...(proposal.entry !== undefined ? { entry: proposal.entry } : {}),
                ...(proposal.stopLoss !== undefined ? { stopLoss: proposal.stopLoss } : {}),
                ...(proposal.takeProfits !== undefined ? { takeProfits: proposal.takeProfits } : {}),
            }, null);
        })();
    }, []);
    /** The DOCK's confirm: settle the store's proposal, then apply. */
    const confirmDockSettlementCorrection = useCallback((proposal: SettlementCorrectionProposal): void => {
        if (confirmSettlementCorrection(proposal.tradeId)) applySettlementCorrection(proposal);
    }, [applySettlementCorrection]);
    const dismissDockSettlementCorrection = useCallback((proposal: SettlementCorrectionProposal): void => {
        dismissSettlementCorrection(proposal.tradeId);
    }, []);
    /** The VOID arm of P-6: delete the row instead of applying the correction.
     *  Gated on the store accepting the decision — the same symmetry the confirm
     *  has — so a stale or already-resolved card cannot delete a row. The
     *  journal's OWN delete path does the write (the same one the row menu
     *  calls, cascade and baseline included); the card only dismisses. */
    const voidDockSettlementCorrection = useCallback((proposal: SettlementCorrectionProposal): void => {
        if (dismissSettlementCorrection(proposal.tradeId)) handleDeleteTrades([proposal.tradeId]);
    }, [handleDeleteTrades]);
    const confirmDockTradeAction = useCallback((proposal: TradeActionProposal): void => {
        if (confirmTradeAction(proposal.planId)) applyTradeAction(proposal);
    }, [applyTradeAction]);
    const dismissDockTradeAction = useCallback((proposal: TradeActionProposal): void => {
        dismissTradeAction(proposal.planId);
    }, []);

    // ── The decision card's REJECT and UNDO (Phase 3) ──────────────────────
    /** Reject: the trader declines a presented plan. The decline lands in the
     *  SAME HOLD ledger the model's own decline_trade writes (source 'desk'),
     *  with the card's optional reason — "the trader declined this" is
     *  evidence the learning loop can read. Returns whether the record
     *  landed: false keeps the card live, so a failed write is never a
     *  silently-lost decline. */
    const handleRejectProposedTrade = useCallback((proposal: TradeProposal, reason?: string): boolean => {
        const record = recordTraderDecline(proposal, reason);
        if (!record) {
            toast.error('Decline not recorded', 'The decline ledger refused the write; the card stays decidable.');
            return false;
        }
        return true;
    }, [toast]);

    /** Undo inside the approval window: reverse the WHOLE approval, not just
     *  the row — the receipt message leaves the transcript, the plan watch
     *  disarms, and the receipt slot frees so a later re-approve is a fresh
     *  decision with a fresh receipt. Refuses a non-PENDING row: the window
     *  is short, but a replayed decision object must never un-settle a row
     *  the harness already scored. */
    const handleUndoApproval = useCallback(({ rowId, planId, sessionId }: { rowId: string; planId?: string; entryId: string; sessionId?: string }): void => {
        const row = loggedTrades.find(t => t.id === rowId);
        if (row && row.outcome !== TradeOutcome.PENDING) {
            toast.error('Cannot undo', 'This trade has already been settled — the undo window only reverses a pending approval.');
            return;
        }
        handleDeleteTrades([rowId]);
        updateMessages(prev => prev.filter(m => m.id !== rowId));
        if (planId) {
            levelWatch.disarm(planId);
            clearApprovalReceipt(planId);
        }
        chatStore.queueHarnessSignal(formatApprovalUndoneForModel({ planId, rowId }), sessionId);
    }, [loggedTrades, handleDeleteTrades, updateMessages, toast]);

    // Exchange CSV fills arrive as real journal rows: append by fingerprint,
    // then rebuild the model-performance ledger from the same canonical list.
    const handleImportTrades = useCallback(async (rows: LoggedTrade[]): Promise<void> => {
        const seen = new Set(loggedTradesRef.current.map(t => t.id));
        // The set grows as rows are accepted: two identical rows inside one
        // imported file are one trade, not a duplicate key in the journal.
        const fresh = rows.filter(row => {
            if (seen.has(row.id)) return false;
            seen.add(row.id);
            return true;
        });
        if (fresh.length === 0) return;
        const next = [...fresh, ...loggedTradesRef.current];
        loggedTradesRef.current = next;
        setLoggedTrades(next);
        try {
            const { syncFromTradeLog } = await import('./services/backtesting/ModelPerformanceService');
            syncFromTradeLog(next);
        } catch { /* the journal write already landed; ledger rebuild is best-effort */ }
    }, [setLoggedTrades]);

    // ── The risk-limit / guard-preset card (Phase 3) ────────────────────────
    // The agent PROPOSES (propose_risk_change records a card); this is the only
    // place a confirm turns into a write, and it goes through the SAME
    // settings writer the trader's own Settings screen uses — the agent never
    // touches a risk value. The asymmetry lives on the card (one tap to
    // tighten, an explicit second tap to loosen); a confirmed change keeps a
    // revert window, and the model learns both directions in the thread.
    const handleConfirmRiskChange = useCallback((proposal: RiskChangeProposal, sessionId?: string): void => {
        // The tapped card's id must still BE the pending proposal: a slot is
        // superseded in place, and resolving by target alone let a stale
        // card's tap apply its own change while marking the newer proposal
        // confirmed (review finding F3).
        const confirmed = confirmRiskChange(proposal.target, proposal.id);
        if (!confirmed) return;
        // The bounds were checked at propose time; the write is the trader's
        // own settings path, so the value lands exactly as Settings would
        // write it.
        const next = { ...getHarnessSettings(), [proposal.target]: proposal.proposedValue } as HarnessSettings;
        saveHarnessSettings(next);
        markRiskRevertWindow(proposal.id, proposal.currentValue);
        chatStore.queueHarnessSignal(formatRiskChangeAppliedForModel(proposal), sessionId);
    }, []);

    const handleDismissRiskChange = useCallback((proposal: RiskChangeProposal): void => {
        dismissRiskChange(proposal.target, proposal.id);
    }, []);

    const handleRevertRiskChange = useCallback((proposal: RiskChangeProposal, sessionId?: string): void => {
        const window = riskRevertOf(proposal.id);
        if (!window) return;
        const next = { ...getHarnessSettings(), [proposal.target]: window.previousValue } as HarnessSettings;
        saveHarnessSettings(next);
        clearRiskRevertWindow(proposal.id);
        chatStore.queueHarnessSignal(formatRiskChangeRevertedForModel(proposal), sessionId);
    }, []);

    // ── Commit 4.7's AI-behavior decision cards ──────────────────────────
    // The desk only PROPOSES. These handlers are the sole writers, and they
    // go through the same setters the trader's own Settings screen uses, so
    // a confirmed card and a human choice land in exactly one place.
    const handleConfirmAiSettingChange = useCallback((proposal: AiSettingProposal, sessionId?: string): void => {
        // The tapped card must still BE the pending proposal — a slot is
        // superseded in place and a stale tap must not apply its own change.
        const confirmed = confirmAiSettingChange(proposal.target, proposal.id);
        if (!confirmed) return;
        if (proposal.target === 'hybridIntelligence') {
            setHybridIntelligenceMirror(proposal.proposedValue);
            setIsHybridIntelligenceEnabled(proposal.proposedValue);
        } else {
            saveHarnessSettings({ deskToolsEnabled: proposal.proposedValue });
        }
        markAiSettingRevertWindow(proposal.id, proposal.currentValue, Date.now(), proposal.target);
        chatStore.queueHarnessSignal(formatAiSettingAppliedForModel(proposal), sessionId);
    }, [setIsHybridIntelligenceEnabled]);

    const handleDismissAiSettingChange = useCallback((proposal: AiSettingProposal): void => {
        dismissAiSettingChange(proposal.target, proposal.id);
    }, []);

    const handleRevertAiSettingChange = useCallback((proposal: AiSettingProposal, sessionId?: string): void => {
        const revert = aiSettingRevertOf(proposal.id);
        if (!revert) return;
        if (proposal.target === 'hybridIntelligence') {
            setHybridIntelligenceMirror(revert.previousValue);
            setIsHybridIntelligenceEnabled(revert.previousValue);
        } else {
            saveHarnessSettings({ deskToolsEnabled: revert.previousValue });
        }
        clearAiSettingRevertWindow(proposal.id);
        chatStore.queueHarnessSignal(formatAiSettingRevertedForModel(proposal), sessionId);
    }, [setIsHybridIntelligenceEnabled]);

    // ── The strategy activation card (the plan's draft/active/retired status) ─
    // The agent PROPOSES (propose_strategy_activation records a card); this is
    // the only place a confirm turns into a write, and it goes through the
    // SAME writer the trader's own Settings screen uses (setStrategyStatus) —
    // the agent never moves a plan's status. A confirmed change keeps the
    // risk card's revert window, and the model learns the decision in thread.
    const handleConfirmStrategyActivation = useCallback((proposal: StrategyActivationProposal, sessionId?: string): void => {
        // Same id check as the risk card (review finding F3).
        const confirmed = confirmStrategyActivation(proposal.slug, proposal.id);
        if (!confirmed) return;
        // The write is the trader's own path (the journal's notebook write),
        // exactly as Settings → Strategy plans would write it. AWAITED, not
        // fire-and-forget: the applied note and the revert window must
        // describe a write that LANDED — a refusal (no strategies folder, no
        // file) used to tell the model the status moved when it did not,
        // while the trader got only a toast (review finding F4).
        void setStrategyStatus(proposal.slug, proposal.proposedStatus).then(ok => {
            if (ok) {
                markStrategyRevertWindow(proposal.id, proposal.currentStatus);
                chatStore.queueHarnessSignal(formatStrategyActivationAppliedForModel(proposal), sessionId);
            } else {
                // Put the proposal back so the card can be retried, and tell
                // the model the truth — the same posture the approval path
                // takes when its write fails.
                restorePendingStrategyActivation(proposal);
                toast.error('The strategy change did not land', `The notebook refused the write for "${proposal.slug}" — check the strategies folder.`);
                chatStore.queueHarnessSignal(harnessTurn(
                    `[STRATEGY CHANGE FAILED — the app, not the trader] The trader confirmed the ${proposal.action} of plan "${proposal.slug}", but the notebook write was refused — the plan's status is UNCHANGED. Do not treat the plan as ${proposal.proposedStatus}; the trader may retry the card.`,
                ), sessionId);
            }
        });
    }, [toast]);

    const handleDismissStrategyActivation = useCallback((proposal: StrategyActivationProposal): void => {
        dismissStrategyActivation(proposal.slug, proposal.id);
    }, []);

    const handleRevertStrategyActivation = useCallback((proposal: StrategyActivationProposal, sessionId?: string): void => {
        const window = strategyRevertOf(proposal.id);
        if (!window) return;
        void setStrategyStatus(proposal.slug, window.previousStatus as StrategyStatus).then(ok => {
            if (ok) {
                clearStrategyRevertWindow(proposal.id);
                chatStore.queueHarnessSignal(formatStrategyActivationRevertedForModel(proposal, window.previousStatus), sessionId);
            } else {
                toast.error('The strategy revert did not land', `The notebook refused the write for "${proposal.slug}" — the card keeps its revert window.`);
            }
        });
    }, [toast]);

    // ── The session-plan card (Phase 5) ──────────────────────────────────
    // The desk proposes bounds; ONLY this tap persists them. The replaced
    // plan is stamped from the store BEFORE the write, so the 60s revert
    // puts back a fact rather than an assumption.
    const handleConfirmSessionPlan = useCallback((proposal: SessionPlanProposal, sessionId?: string): void => {
        const username = activeUsernameRef.current || getActiveUsername();
        const previous = readActiveSessionPlan(username);
        const active = confirmSessionPlan(proposal.id, proposal.dateKey, username);
        if (!active) return;
        markSessionPlanRevertWindow(proposal.id, previous);
        chatStore.queueHarnessSignal(formatSessionPlanAppliedForModel(active), sessionId);
    }, []);

    const handleDismissSessionPlan = useCallback((proposal: SessionPlanProposal): void => {
        dismissSessionPlan(proposal.id, activeUsernameRef.current || getActiveUsername());
    }, []);

    const handleRevertSessionPlan = useCallback((proposal: SessionPlanProposal, sessionId?: string): void => {
        const window = sessionPlanRevertOf(proposal.id);
        if (!window) return;
        const restored = revertSessionPlan(proposal.id, activeUsernameRef.current || getActiveUsername());
        chatStore.queueHarnessSignal(formatSessionPlanRevertedForModel(restored ?? proposal), sessionId);
    }, []);

    // ── The trading-rule card (Phase 5) ──────────────────────────────────
    // Promotion already passed N >= 2 and the anti-hindsight gate at propose
    // time. Confirm starts the TTL from the CURRENT journal count; the desk
    // learns the decision in thread, and Undo removes the rule inside 60s.
    const handleConfirmRuleProposal = useCallback((proposal: RuleProposal, sessionId?: string): void => {
        const rule = confirmRuleProposal(
            proposal.id,
            loggedTradesRef.current?.length ?? 0,
            activeUsernameRef.current || getActiveUsername(),
        );
        if (!rule) return;
        markRuleRevertWindow(proposal.id, undefined);
        chatStore.queueHarnessSignal(formatRuleAppliedForModel(rule), sessionId);
    }, []);

    const handleDismissRuleProposal = useCallback((proposal: RuleProposal): void => {
        dismissRuleProposal(proposal.id, activeUsernameRef.current || getActiveUsername());
    }, []);

    const handleRevertRuleProposal = useCallback((proposal: RuleProposal, sessionId?: string): void => {
        const window = ruleProposalRevertOf(proposal.id);
        if (!window) return;
        const restored = revertRuleProposal(proposal.id, activeUsernameRef.current || getActiveUsername());
        if (restored) chatStore.queueHarnessSignal(formatRuleRevertedForModel(restored), sessionId);
    }, []);

    // A rule's trade-TTL is checked against the live journal, so EVERY new log
    // prunes expired rules — no waiting for the next desk turn or a reload.
    useEffect(() => {
        pruneExpiredRules(getActiveUsername(), loggedTrades.length);
    }, [loggedTrades.length]);

    /** The dock holds a settled verdict's message id, not a copy of the
     *  analysis — a persisted chat session would otherwise store a whole
     *  `TradeAnalysis` per answer. This lets it resolve the backing on demand.
     *  Memoised because `TradeChatPanel` is `React.memo`: an inline arrow would
     *  hand it a new prop on every App pass. */
    const getAnalysisMessage = useCallback(
        (messageId: string): Message | undefined => messages.find(m => m.id === messageId),
        [messages],
    );

    /** The instrument the active chat session is bound to. Both surfaces pass
     *  this into the analysis so a coin picker means something: the pipeline
     *  otherwise reads the coin out of the prompt TEXT, so selecting ETH and
     *  typing a question that names no coin would fetch nothing. Text still
     *  wins when it names one — the picker says where you are looking, not
     *  what to analyse. */
    const activeInstrument = useCallback((): { symbol?: string; interval?: string } => {
        const snap = chatStore.getSnapshot();
        const s = snap.sessions.find(x => x.id === snap.activeId);
        return s?.symbol || s?.interval ? { symbol: s.symbol, interval: s.interval } : {};
    }, []);

    /**
     * ONE analysis entry, for both chat homes.
     *
     * The Chart AI dock used to run with the scheduler's private-run option,
     * which sent the run into a message list built here, so a Full analysis
     * started on the chart never appeared in the Agents surface's thread or the
     * rail's list. The Agents surface ran on the active conversation instead.
     * Two entries for one feature is how the two homes ended up showing
     * different answers to the same question, so there is now one: the run
     * writes the active conversation, which is the thread `entriesForSession`
     * already feeds the dock.
     *
     * Resolves when the run ENDS and throws with the reason when it never
     * started or ended without a verdict — neither has a transcript row to
     * carry it, which is why both surfaces route this to a toast.
     */
    const handleRunAnalysisFromChat = useCallback(async (prompt: string, chatImages: Array<{ name: string; dataURL: string }>, fullAnalysis = false): Promise<void> => {
        if (isAnalysisInProgress) throw new Error('an analysis is already running — wait for it or stop it first');
        if (readyProviders.length === 0) throw new Error('no AI providers are configured');
        // Bind before the run: the session that stands for this conversation is
        // what the dock renders, and it only merges the conversation's rows
        // once that link exists. A chart-side session with a transcript of its
        // own is not blank, so this mints the conversation's session and makes
        // it active — the analysis lands where the Agents surface can see it, and
        // the earlier chart-only chat stays in the rail as itself.
        if (activeConversationId) chatStore.bindConversation(activeConversationId);
        const images: ImageMetadata[] = chatImages.map(img => ({
            file: new File([], img.name, { type: 'image/png' }),
            dataURL: img.dataURL,
            isLoading: false,
        }));
        const outcome = await handleSendMessage(prompt, images, undefined, {
            ...activeInstrument(),
            reasoningEffort: chatStore.getActiveEffort(),
            // Stamped by the CALLER that means it (the dock's Full-analysis
            // button), never guessed from the prompt text — 20c deleted the
            // wording gate, so intent has to travel as data.
            fullAnalysis,
        });
        // `ok:false` is the pipeline's own "this attempt produced no completed
        // analysis" verdict (rate limit, quota, a pre-run block). `ok:true`
        // covers a finished run AND a deliberate stop, and a stop is not a
        // failure worth reporting.
        if (!outcome?.ok) throw new Error('the analysis ended without a verdict (rate limit, quota, or a pre-run block)');
    }, [isAnalysisInProgress, readyProviders, handleSendMessage, activeConversationId]);



    /** The dock's OWN binding, read from the module store. The canonical rows
     *  projected into a dock session must be chosen by the session the dock is
     *  actually SHOWING — not by the last roster click (`tradeBotRequest`,
     *  which a dock-menu open never updates) and not by App's active
     *  conversation (which a rail open used to change without binding the
     *  dock, stitching two threads into one transcript). `chatStore` is the
     *  single source of the binding; `tradeBotRequest` stays only as the
     *  roster's open request, consumed by the dock's own effect. */
    const dockSnapshot = useSyncExternalStore(chatStore.subscribe, chatStore.getSnapshot, chatStore.getSnapshot);
    const dockActiveSession = useMemo(
        () => dockSnapshot.sessions.find(s => s.id === dockSnapshot.activeId),
        [dockSnapshot],
    );
    // Follow the dock's binding (review finding F8): a dock-side session
    // switch (history menu, roster) changes the store's active session only,
    // and the dock merges App's ACTIVE conversation rows into any session
    // with a conversationId — so a switch to a session bound to a DIFFERENT
    // conversation used to render that conversation's entries stitched under
    // the previous conversation's canonical rows until the next dock send
    // flipped App. App now follows: when the dock's bound conversation
    // changes, it becomes App's active conversation too, and `messages`
    // (what conversationRows feeds the merge) names the same conversation the
    // dock shows. A chart-side session has no binding — App stays where it
    // is, and the merge is skipped for it by construction.
    const lastFollowedConversationRef = useRef<string | null>(null);
    useEffect(() => {
        const bound = dockActiveSession?.conversationId ?? null;
        if (!bound || conversationHistory.length === 0) return;
        if (!conversationHistory.some(c => c.id === bound)) {
            // An orphaned/pre-seed dock binding must yield to App's loaded
            // active conversation so reloaded/seeded threads render intact.
            if (activeConversationId && conversationHistory.some(c => c.id === activeConversationId)) {
                lastFollowedConversationRef.current = activeConversationId;
                chatStore.bindConversation(activeConversationId);
            }
            return;
        }
        if (bound === lastFollowedConversationRef.current) return;
        lastFollowedConversationRef.current = bound;
        if (bound !== activeConversationId) handleLoadConversation(bound);
    }, [dockActiveSession?.conversationId, activeConversationId, conversationHistory, handleLoadConversation]);

    /** The canonical conversation for the bot the dock is bound to, as rows,
     *  recomputed whenever `messages` changes.
     *
     *  This is what makes a bot session in the dock a VIEW of the conversation
     *  rather than a copy taken when it was opened: a turn said in the Chat
     *  surface appears in an already-open dock session with nothing to click.
     *
     *  There is deliberately no second copy of this selection anywhere: a
     *  filter here that disagreed with the Chat rail's would be a filter that
     *  decides who owns a message, twice. */
    const tradeBotThread = useMemo(() => {
        const botId = dockActiveSession?.botId;
        if (!botId) return [];
        const b = bots.find(x => x.id === botId);
        if (!b) return [];
        return threadForProvider(messages, b.providerId, b.modelId, b.id);
    }, [dockActiveSession, bots, messages]);

    /** A bot turn asked in the Chart AI dock, committed to the conversation
     *  that owns it.
     *
     *  The dock is a VIEW of `messages` (see `entriesForSession` in
     *  `services/trade/chatSessions.ts`), and a view cannot write. So the turn
     *  had to be committed here, and until
     *  it was, a question asked in Chart AI produced an answer the Chat
     *  surface could not see — the trader switched surfaces and found the
     *  exchange had never happened.
     *
     *  Both rows go in, because the dock's composer writes into the chat
     *  session, not the conversation: unlike the Agents surface, the trader's own
     *  line is NOT already there waiting to be claimed. The answer is stamped
     *  `botId` + `modelsUsed`, which is what lets `threadForProvider` claim the
     *  pair as this bot's thread, and what keeps it out of the desk pane —
     *  one stamp, both behaviours, and no second opinion about ownership.
     *
     *  `answer === undefined` is the trader's question; a string is the settled
     *  answer. Two calls rather than one, so the question is visible in the
     *  other surface while it is still being answered.
     */
    const commitDockBotTurn = useCallback((bot: AgentBot, prompt: string, answer?: string, workedMs?: number, effort?: ReasoningEffort, cards?: SoloTurnRow['cards']): void => {
        const at = new Date().toISOString();
        const row: Message = answer === undefined
            ? { id: `dbu-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, role: MessageRole.USER, text: prompt, createdAt: at }
            : {
                id: `dba-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                role: MessageRole.AI,
                text: answer,
                createdAt: at,
                modelsUsed: { [bot.providerId]: bot.modelId },
                botId: bot.id,
                // The work time the dock's own block measured, committed onto the
                // message so the Agents surface's collapsed block shows the same
                // "Analyzed for Ns" this dock row did — and so it survives a
                // reload. Without it the Chat rail's runStats is the only source
                // and a dock-native answer shows no duration there. The window
                // has to agree with itself: startedAt is derived from the
                // measured duration, not stamped at the commit instant, or the
                // row reports a run that began after it finished.
                ...(typeof workedMs === 'number' ? { runStats: { runId: `dock-${bot.id}-${Date.now()}`, startedAt: new Date(Date.parse(at) - workedMs).toISOString(), finishedAt: at, durationMs: workedMs, ...(effort ? { effort } : {}) } } : {}),
                // F10: the cards mirror onto the canonical Message.
                ...(cards ?? {}),
            };
        updateMessages(prev => [...prev, row], activeConversationId ?? null);
    }, [updateMessages, activeConversationId]);

    /** A solo (desk) turn asked in the Chart AI panel, committed into the
     *  conversation that owns it — under the entry's OWN id.
     *
     *  `commitDockBotTurn` mints fresh ids because a bot's question has no local
     *  row to match. A solo turn does: the panel is already painting this exact
     *  bubble, and `entriesForSession` merges by id. Reusing the id is what makes
     *  one turn ONE row in both homes — a new id here would append a second
     *  answer to the pane that just wrote it.
     *
     *  Deliberately un-stamped: no `botId`, no `modelsUsed`. A desk answer is the
     *  desk's, and `deskThread` drops only rows a bot positively owns. */
    const commitSoloChatTurn = useCallback((
        row: SoloTurnRow,
        conversationId: string,
    ): void => {
        // The row's stamp is the TURN's send time when the mirror carried it,
        // not the commit moment: the mirror starts after the context fetch, so
        // a commit-time stamp started the Agents surface's clock up to ~2.4s
        // late — one round-boundary from reading younger than the dock's.
        const at = typeof row.at === 'number' && Number.isFinite(row.at)
            ? new Date(row.at).toISOString()
            : new Date().toISOString();
        // What a mirrored desk turn OWNS on the row. The trace rides under the
        // answering provider's key — the same key the Agents surface's own live
        // writer uses — so one turn is one paragraph, not two.
        const live = (createdAt: string): Partial<Message> => ({
            isStreaming: !!row.streaming,
            ...(row.reasoning ? { thoughtProcesses: { [row.speakerKey ?? 'desk']: row.reasoning } } : {}),
            ...(row.tools ? { toolEvents: row.tools } : {}),
            ...(row.toolIds ? { toolIds: row.toolIds } : {}),
            ...(row.error ? { error: row.error } : {}),
            ...(typeof row.workedMs === 'number'
                ? { runStats: { runId: `desk-${row.id}`, startedAt: createdAt, finishedAt: createdAt, durationMs: row.workedMs, ...(row.effort ? { effort: row.effort } : {}) } }
                : {}),
            // F10: the decision cards mirror onto the canonical row, so a
            // reload hydrates the pending card (see cardHydration) instead of
            // losing it.
            ...(row.cards ? { ...row.cards } : {}),
        });
        updateMessages(prev => {
            const idx = prev.findIndex(m => m.id === row.id);
            if (idx < 0) {
                return [...prev, {
                    id: row.id,
                    role: row.role === 'user' ? MessageRole.USER : MessageRole.AI,
                    text: row.text,
                    createdAt: at,
                    ...(row.role === 'ai' ? live(at) : {}),
                }];
            }
            // UPSERT, never replace. The dock's mirror writes this row every
            // ~200ms while the turn runs, and a field another writer owns —
            // the analysis, the planId receipt, an attached image — must
            // survive the next patch. Only the mirrored fields move.
            return prev.map((m, i) => (i === idx
                ? { ...m, text: row.text, ...(row.role === 'ai' ? live(m.createdAt ?? at) : {}) }
                : m));
        }, conversationId);
    }, [updateMessages]);

    /** Adopt (or mint) the conversation a Chart AI solo turn speaks into, and
     *  point the Agents surface at it.
     *
     *  A dock session started on the Trade screen had no conversation at all, so
     *  nothing said there could ever appear in the Agents surface — the two homes
     *  were two transcripts wearing one app. Every solo turn now resolves to a
     *  thread first: the session's own binding if it still exists, else the
     *  unused blank conversation the housekeeping reuses for "New chat", else a
     *  fresh one. Making it ACTIVE is the other half of the sync: the thread you
     *  are typing in is the thread the other home shows. */
    const ensureDockTurnConversation = useCallback((conversationId?: string): string | null => {
        if (conversationId && conversationHistory.some(c => c.id === conversationId)) {
            if (conversationId !== activeConversationId) setActiveConversationId(conversationId);
            return conversationId;
        }
        // The SEND path's reuse (owner 1.3.2): a thread whose turn never
        // landed — blank, or a prompt and its error — is the same turn again,
        // not a new thread. Reusing it here is what stops the starter-chip /
        // failed-turn spam from minting a twin sidebar row per click.
        // Ctrl+N keeps the blank-only rule (handleNewConversation).
        const reusable = findReusableThrowawayConversation(conversationHistory, activeConversationId);
        if (reusable && !chatStore.isConversationRunning(reusable.id)) {
            if (reusable.id !== activeConversationId) {
                setConversationHistory(prev => [
                    { ...reusable, timestamp: Date.now() },
                    ...prev.filter(c => c.id !== reusable.id),
                ]);
                setActiveConversationId(reusable.id);
            }
            return reusable.id;
        }
        const newConv = createNewConversation();
        if (activeConversation) {
            newConv.ocrModel = activeConversation.ocrModel;
            newConv.leverage = activeConversation.leverage;
        }
        setConversationHistory(prev => [newConv, ...prev]);
        setActiveConversationId(newConv.id);
        return newConv.id;
    }, [conversationHistory, activeConversationId, setActiveConversationId, activeConversation, setConversationHistory]);

    // Settings → Journal's launcher cards route to the JOURNAL SURFACE.
    // They used to call a handler that re-opened Settings at its own Journal
    // tab — a launcher loop the audit caught (the surface was never reachable
    // from Settings). One route now, the same one every other affordance uses.
    /** The four former surfaces render as sections of the Settings modal.
     *  Same components, same props — a section of the modal instead of a
     *  rail route. */
    const renderSettingsSection = (): React.ReactNode => {
        switch (settingsSection) {
            case 'journal':
                return <React.Suspense fallback={<SurfaceSkeleton />}>
                    <Journal
                        isVisible
                        onClose={() => setIsSettingsMenuVisible(false)}
                        initialTab={journalTab}
                        openNonce={journalOpenNonce}
                        username={activeUsername || undefined}
                        trades={loggedTrades}
                        onDeleteTrades={handleDeleteTrades}
                        onRestoreTrades={handleRestoreTrades}
                        onClearAllTrades={handleClearAllTrades}
                        modelIdToName={modelIdToName}
                        onUpdateInsights={handleManualInsightsUpdate}
                        isSummarizing={isSummaryInProgress}
                        currentInsightIds={currentInsightIds}
                    />
                </React.Suspense>;
            case 'learn':
                return <React.Suspense fallback={<SurfaceSkeleton />}>
                    <LearnView
                        username={activeUsername || 'default'}
                        trades={loggedTrades}
                        memoryConfig={effectiveMemoryConfig}
                        isGlobalMemoryEnabled={isGlobalMemoryEnabled}
                        setIsGlobalMemoryEnabled={setIsGlobalMemoryEnabled}
                        tab={learnViewTab}
                        reviewSummary={finalTradeSummary}
                        reviewLoading={isLoading}
                        onRegenerateReview={handleRegenerateFinalSummary}
                    />
                </React.Suspense>;
            case 'skills':
                return <React.Suspense fallback={<SurfaceSkeleton />}>
                    <LearnView
                        username={activeUsername || 'default'}
                        trades={loggedTrades}
                        memoryConfig={effectiveMemoryConfig}
                        tab="skills"
                        renderSkills={() => (
                            <SkillsLibrary studio={(
                                <React.Suspense fallback={<SurfaceSkeleton />}>
                                    <StrategyStudio
                                        trades={loggedTrades}
                                        username={activeUsername || undefined}
                                        memoryConfig={effectiveMemoryConfig}
                                        providers={providerConfigs}
                                        formatModel={skillFormatPair}
                                        currentRegime={(currentHybridData as { regime?: { regime?: string } } | null)?.regime?.regime ?? undefined}
                                    />
                                </React.Suspense>
                            )} />
                        )}
                    />
                </React.Suspense>;
            case 'memory':
                // The modal renders its OWN Memory page here (the organized
                // behavior card + folder cards + entries index) — renderSection
                // returning null is the "this section is the modal's own"
                // signal the pane falls through on.
                return null;
            default:
                return null;
        }
    };

    const handleOpenJournal = useCallback((tab: JournalUIState['tab'] = 'log') => {
        openJournal(tab);
        // openJournal routes to the modal's journal section (the router
        // calls back into openSettingsSection); the flag keeps the modal
        // open, which is the whole destination now.
        setIsSettingsMenuVisible(true);
    }, [openJournal, setIsSettingsMenuVisible]);

    // ─── Outcome Autopilot ────────────────────────────────────────────────
    // Register PENDING analyses for automatic SL/TP detection; resolutions
    // surface in the chat via chatContext for inline one-click confirmation.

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

    const selectTeamThread = useCallback(() => setActiveThread({ kind: 'team' }), []);
    // The Chat surface is a CENTRED thread in the mock: its conversation column
    // starts closed and the rail's Chats icon opens it. Session state, not a
    // stored preference — the column is a peek, not a layout.
    const openDeskConversation = useCallback((id: string) => {
        // Bind BEFORE loading: the dock renders `conversationRows` (App's
        // `messages`, i.e. the active conversation) into the session bound to
        // THAT conversation. Without the bind, a rail open used to change
        // App's active conversation while the dock kept showing the PREVIOUS
        // session — the newly-opened rows stitched into the wrong transcript,
        // or invisible when the active dock session was chart-side — and the
        // next dock send silently flipped App back to the session's own
        // binding. bindConversation finds or mints the conversation's session
        // and makes it active, so App's active conversation and the dock's
        // active session name the same conversation by construction.
        lastFollowedConversationRef.current = id;
        chatStore.bindConversation(id);
        handleLoadConversation(id);
        selectTeamThread();
        if (surface !== 'trade' && surface !== 'agents') setSurface('agents');
    }, [handleLoadConversation, selectTeamThread, surface, setSurface]);
    const startDeskChat = useCallback((opts?: chatStore.BindConversationOpts) => {
        const newId = handleStartNewConversation();
        lastFollowedConversationRef.current = newId;
        chatStore.bindConversation(newId, opts);
        selectTeamThread();
        if (surface !== 'trade' && surface !== 'agents') setSurface('agents');
    }, [handleStartNewConversation, selectTeamThread, surface, setSurface]);
    startDeskChatRef.current = () => startDeskChat();
    /** Open a recalled turn where it was said: the search drawer's rows and the
     *  seat's `session_search` citations (utils/turnCitation) both land here.
     *  A desk session bound to a conversation opens through that conversation
     *  (one thread, two homes); a desk-only session opens in the dock. The
     *  scroll retries briefly because the switch renders on the next frame and
     *  the dock only knows the new rows after it. */
    const openSessionTurn = useCallback((c: TurnCitation): void => {
        const desk = c.surface === 'desk' ? sessionById(c.sessionId) : null;
        const conversationId = c.surface === 'chat' ? c.sessionId : desk?.conversationId;
        if (conversationId && conversationHistory.some(conv => conv.id === conversationId)) {
            openDeskConversation(conversationId);
        } else if (desk) {
            chatStore.setActiveId(desk.id);
            if (surface !== 'trade' && surface !== 'agents') setSurface('agents');
        } else {
            toast.warning('Chat not found', 'That chat was deleted or trimmed, so the cited turn cannot be opened.');
            return;
        }
        const turnId = c.turnId;
        if (!turnId) return;
        let tries = 0;
        const attempt = (): void => {
            const scroll = scrollToMessageRef.current;
            if (scroll?.(turnId)) return;
            tries += 1;
            if (tries < 12) { window.setTimeout(attempt, 80); return; }
            // No dock mounted yet: park it, the dock replays it on register.
            if (!scroll) pendingLocateRef.current = turnId;
        };
        window.setTimeout(attempt, 0);
    }, [conversationHistory, openDeskConversation, surface, setSurface, toast]);
    useEffect(() => {
        const onOpenTurn = (e: Event): void => {
            const detail = (e as CustomEvent<TurnCitation>).detail;
            if (detail && typeof detail.sessionId === 'string') openSessionTurn(detail);
        };
        window.addEventListener(OPEN_TURN_EVENT, onOpenTurn);
        return () => window.removeEventListener(OPEN_TURN_EVENT, onOpenTurn);
    }, [openSessionTurn]);
    const startDockNewChat = useCallback((opts?: chatStore.BindConversationOpts) => {
        startDeskChat(opts);
    }, [startDeskChat]);
    // Ctrl+K is THE command bar chord (v1.8.1): one chord opens one unified
    // palette — the old "Ctrl K = New chat" behavior lives on as the New Chat
    // command INSIDE the bar. It lives in its own listener because
    // `startDeskChat` is declared after the surface handler above (a const
    // used earlier is a TDZ crash), and the executor below consumes it.
    useEffect(() => {
        const onKey = (e: KeyboardEvent): void => {
            if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
            if (e.key !== 'k' && e.key !== 'K') return;
            e.preventDefault();
            setIsCommandBarOpen(true);
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, []);
    // Skill-citation chip tap: open the skill library so it mounts and
    // consumes the pending slug (the library listens for the same event when
    // it is already open).
    useEffect(() => {
        const onOpenSkill = (): void => {
            // The library is the Learning surface's Skills tab, so this lands
            // there — the same destination as the rail's Skills row and Alt+3,
            // not a third one.
            openSkills();
        };
        window.addEventListener('august:open-skill', onOpenSkill);
        return () => window.removeEventListener('august:open-skill', onOpenSkill);
    }, [openSkills]);

    // "Try in chat" from the Studio or the learning queue: the dock reads the
    // hand-off itself (see skillDeepLink), but on Learning nothing would show the
    // result, so App does the travelling.
    useEffect(() => {
        const onTrySkill = (): void => setSurface('trade');
        window.addEventListener('august:try-skill', onTrySkill);
        return () => window.removeEventListener('august:try-skill', onTrySkill);
    }, []);


    // The rail's Search row → a small drawer over the app's one unified
    // session search (Chat conversations + Desk transcripts). No second index.
    useEffect(() => {
        const onOpenSearch = (): void => {
            setIsSearchOpen(true);
            setSearchQuery('');
            setSearchHits([]);
            setSearchMessage('');
        };
        window.addEventListener('august:open-search', onOpenSearch);
        return () => window.removeEventListener('august:open-search', onOpenSearch);
    }, []);
    useEffect(() => {
        if (!isSearchOpen || !searchQuery.trim()) {
            setSearchHits([]);
            setSearchMessage('');
            return;
        }
        let alive = true;
        const timer = window.setTimeout(() => {
            void searchAllSessionsForTool({ query: searchQuery, limit: 8 }, Date.now(), activeUsername || undefined)
                .then(result => {
                    if (!alive) return;
                    setSearchHits(result.hits);
                    setSearchMessage(result.hits.length === 0
                        ? `No matches for “${searchQuery}”.`
                        : `${result.hits.length} match(es) · Chat ${result.matchedBySurface.chat} · Desk ${result.matchedBySurface.desk}`);
                });
        }, 120);
        return () => { alive = false; window.clearTimeout(timer); };
    }, [isSearchOpen, searchQuery, activeUsername]);

    // ─── The unified Ctrl+K command bar (v1.8.1) ─────────────────────────────
    // Data lives in `utils/commandBarCore` (list + ranking); execution stays
    // HERE, where every command's target already lives. Session-scoped state
    // (symbol, interval, plan mode) routes through chatStore — the ONE writer
    // TradeView follows — and TradeView-local chart focus rides its own
    // `august:toggle-chart-focus` event, the same pattern as the rail's
    // `august:open-search`.
    const commandBarItems = useMemo(() => buildCommandBarItems({
        planModeOn: chatStore.getPlanMode(),
        transcriptMode: getHarnessSettings().transcriptViewMode,
        chatLayout: getWorkspaceLayout() === 'chat',
        symbols: FALLBACK_SYMBOLS.map(s => s.symbol),
        timeframes: DEFAULT_COMMAND_BAR_TIMEFRAMES,
        // Two kinds of rows sit behind a desk session: sessions bound to a
        // persisted conversation (switch those through the conversation id)
        // and desk-only sessions (switch through the session id). Dedupe AFTER
        // the id resolution — one conversation can back several sessions — and
        // keep the most recent row per id (the list is already recency-sorted).
        conversations: chatStore.getSnapshot().sessions
            .slice()
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map(s => ({ id: s.conversationId ?? s.id, title: s.title }))
            .filter((c, i, all) => all.findIndex(x => x.id === c.id) === i)
            .slice(0, 6),
        // Rebuilt when the bar opens (and while it stays open on store ticks),
        // so the ON/OFF and Desk/Chat details read the live snapshot.
    }), [isCommandBarOpen]);

    const executeCommandBarItem = useCallback((item: CommandBarItem): void => {
        if (item.id.startsWith('symbol:')) {
            chatStore.setActiveSymbol(item.id.slice('symbol:'.length));
            return;
        }
        if (item.id.startsWith('timeframe:')) {
            const tf = item.id.slice('timeframe:'.length);
            const sid = chatStore.getActiveId();
            if (sid) chatStore.mutate(sid, s => ({ ...s, interval: tf }));
            return;
        }
        if (item.id.startsWith('conversation:')) {
            const id = item.id.slice('conversation:'.length);
            // Two homes, one command: a persisted conversation loads through
            // App's loader; a desk-only session has no conversation row, so it
            // switches through the store the dock follows.
            if (conversationHistory.some(c => c.id === id)) {
                void handleLoadConversation(id);
            } else {
                chatStore.setActiveId(id);
            }
            return;
        }
        switch (item.id) {
            case 'new-chat':
                startDeskChatRef.current();
                return;
            case 'toggle-plan-mode':
                chatStore.togglePlanMode();
                return;
            case 'cycle-transcript-mode':
                saveHarnessSettings({
                    transcriptViewMode: cycleTranscriptViewMode(getHarnessSettings().transcriptViewMode),
                });
                return;
            case 'toggle-chart-focus':
                window.dispatchEvent(new CustomEvent('august:toggle-chart-focus'));
                return;
            case 'switch-layout':
                toggleWorkspaceLayoutPersisted();
                return;
            case 'run-compact':
            case 'run-dream':
            case 'run-context':
            case 'run-doctor':
                window.dispatchEvent(new CustomEvent('august:run-slash', {
                    detail: { command: `/${item.id.slice('run-'.length)}` },
                }));
                return;
            case 'settings-models':
                setSettingsSection('models');
                setIsSettingsMenuVisible(true);
                return;
            case 'settings-data':
                setSettingsSection('actions');
                setIsSettingsMenuVisible(true);
                return;
            default:
                return;
        }
    }, [handleLoadConversation, conversationHistory, setSettingsSection, setIsSettingsMenuVisible]);

    useWatchSideEffects({
        messagesRef,
        setConversationHistory,
        setAutopilotResolutions,
        toast,
        confirmAutopilot: confirmAutopilotRef,
        activeUsername,
    });

    // The periodic reviews used to fire once, from the profile load, so they
    // only ran when the app was opened. App level because the loop belongs to
    // the session, not to whichever surface happens to be mounted.
    useLearningHeartbeat(activeUsername, loggedTrades);

    // Pass 3: the paper broker's closed ledger is the AUTHORITATIVE copy; the
    // Trade Log receives each settlement through this one bridge. Replay the
    // ledger on mount/username change (a close that happened while no surface
    // was mounted still lands), then merge live settlements as they settle.
    // `mergePaperSettlements` is idempotent, so a replay can never duplicate.
    useEffect(() => {
        if (!activeUsername) return undefined;
        let alive = true;
        const merge = (settlements: PaperSettledTrade[]) => {
            if (!alive || settlements.length === 0) return;
            setLoggedTrades(prev => mergePaperSettlements(prev, settlements));
        };
        registerPaperJournalSink(merge);
        // The monitor settles SL/TP/liquidation and accrues funding against
        // live public marks — the mechanics the deterministic core pins are
        // the ones the running app actually exercises.
        const stopMonitor = startPaperTickMonitor();
        getPaperSettlements(activeUsername)
            .then(settlements => merge(settlements))
            .catch(() => { /* an unreadable paper ledger must not break the journal */ });
        return () => { alive = false; stopMonitor(); };
    }, [activeUsername]);


    // F6: best-effort backup when the desktop app closes — the unload flush
    // protects the DB, but a fresh snapshot guards against IndexedDB
    // eviction/corruption between the 30-minute auto-backups. Throttled to
    // once per 10 minutes so quick relaunches don't churn backup files.
    const lastExitBackupRef = useRef(0);
    useEffect(() => {
        const onBeforeUnload = () => {
            if (typeof window.electronAPI === 'undefined') return;
            if (Date.now() - lastExitBackupRef.current < 10 * 60 * 1000) return;
            lastExitBackupRef.current = Date.now();
            if (activeUsernameRef.current) {
                // Best-effort: IndexedDB transactions started in beforeunload
                // usually complete in Chromium, and a failed write is
                // non-fatal — the 30-minute auto-backup is the real safety
                // net. But it is NOT silent: `createBackup` swallows its own
                // error and resolves to null, so the null IS the failure
                // signal and it used to be dropped on the floor here.
                // The window is closing, so a toast is not an option — the
                // console is the signal, and it names what was lost.
                void import('./services/infrastructure/BackupService').then(m => m.createBackup(activeUsernameRef.current ?? ''))
                    .then((metadata) => {
                        if (metadata) return;
                        console.error(
                            '[App] Exit backup FAILED — the last journal snapshot was NOT written. '
                            + 'The most recent auto-backup is the only copy on disk.',
                        );
                    })
                    .catch((err) => {
                        console.error(
                            '[App] Exit backup FAILED — the last journal snapshot was NOT written. '
                            + 'The most recent auto-backup is the only copy on disk.',
                            err,
                        );
                    });
            }
        };
        window.addEventListener('beforeunload', onBeforeUnload);
        return () => window.removeEventListener('beforeunload', onBeforeUnload);
    }, []);

    // ── Backup freshness watchdog ───────────────────────────────────────────
    // A failed backup used to produce NO signal at all: `createBackup` returns
    // null on failure and the 30-minute scheduler ignores that null, so the
    // trader believed they had a backup cadence and learned the truth only
    // when they needed a restore. This watches the one signal the backup
    // store already publishes — the newest backup's timestamp — and says so
    // out loud when the cadence stops.
    //
    // It NEVER writes anything: it is a watchdog, not a backup, so it cannot
    // double the cadence or change what lands on disk.
    useEffect(() => {
        if (!activeUsername) return;
        let cancelled = false;
        // When the current grace window opened, and how long it is.
        let watchingSince = Date.now();
        let graceMs = BACKUP_CADENCE_MS + BACKUP_WATCHDOG_GRACE_MS;
        // The newest backup seen so far. Zero means "none yet".
        let newestBackupAt = 0;

        const check = async (): Promise<void> => {
            let backups: BackupMetadata[];
            try {
                backups = await (await import('./services/infrastructure/BackupService')).getBackups(activeUsername);
            } catch {
                return; // the backup store is unreadable — the watchdog is best-effort
            }
            if (cancelled) return;
            const newest = backups.reduce(
                (max, b) => Math.max(max, Date.parse(b.timestamp) || 0),
                0,
            );
            if (newest > newestBackupAt) {
                // A backup landed — the cadence is alive. Re-arm the window.
                newestBackupAt = newest;
                watchingSince = Date.now();
                graceMs = BACKUP_CADENCE_MS + BACKUP_WATCHDOG_GRACE_MS;
                return;
            }
            if (Date.now() - watchingSince < graceMs) return;
            // A whole round (plus slack) passed with nothing written.
            watchingSince = Date.now();
            graceMs = BACKUP_WATCHDOG_REPEAT_MS;
            toast.error(
                'Auto-backup has not run',
                'No new backup has been written for over 40 minutes, so the last snapshot on disk may be out of date. Open Settings → Data to back up now.',
            );
        };

        void check();
        const id = window.setInterval(() => { void check(); }, BACKUP_WATCHDOG_EVERY_MS);
        return () => { cancelled = true; window.clearInterval(id); };
    }, [activeUsername, toast]);




    // The title bar's status cluster moved INTO the surface switch
    // (components/shell/SurfaceOutlet.tsx): every surface has exactly one bar,
    // and the Agents surface keeps its own header row — so the bar travels as
    // part of the switch, not as a node App assembles.

    // Unified single-row titlebar on Electron (`titleBarStyle: 'hidden'` + `titleBarOverlay`).
    const isElectronApp = typeof window !== 'undefined' && window.electronAPI?.isElectron === true;

    return (
        // Outer Suspense boundary. fallback={null} so a suspending lazy
        // subtree (e.g. a modal opening) does NOT blank the always-visible
        // chat/header. Per-component Suspense wrappers below isolate suspends.
        <React.Suspense fallback={null}>
        <div ref={appRef} className="flex flex-col bg-zinc-950 text-zinc-100 font-sans h-full overflow-hidden">
            {/* Custom confirm dialog + undo toast (replaces window.confirm) */}
            {ConfirmDialogComponent}

            {/* Desktop auto-update overlay (Electron only).
                Renders null in the browser and whenever no update is in
                progress, so it's a safe no-op outside Electron. */}
            <React.Suspense fallback={null}>
                <UpdateOverlay />
            </React.Suspense>
            <UserProfileManager isVisible={isUserModalOpen} isLoading={isLoading} onUserSelect={loadUserData} existingUsers={existingUsernames} onImportProfile={handleImportData} onDeleteUser={handleDeleteUser} onClose={() => setIsUserModalOpen(false)} />
            {dataCaptureCandidate && (
                <DataCaptureModal
                    message={dataCaptureCandidate.message}
                    outcome={dataCaptureCandidate.outcome}
                    onClose={() => setDataCaptureCandidate(null)}
                    onAutoCapture={handleDataCaptureAuto}
                    onSkip={handleDataCaptureSkip}
                    isCapturing={isAutoCaptureBusy}
                />
            )}
            {entryNotHitCandidate && (
                <EntryNotHitCaptureModal
                    message={entryNotHitCandidate.message}
                    correctedEntry={entryNotHitCandidate.correctedEntry}
                    onClose={() => setEntryNotHitCandidate(null)}
                    onAutoCapture={handleEntryNotHitAutoCapture}
                    onSkip={handleEntryNotHitSkip}
                    isCapturing={isEntryNotHitCaptureBusy}
                />
            )}
            {/* Per-component Suspense: isolates a suspending lazy overlay from
                the rest of the app. fallback={null} — these overlays mount at
                boot, so their chunks preload during startup; a visible
                full-screen fallback here caused a triple overlay flash on
                every launch. */}
            <React.Suspense fallback={null}>
            <SettingsMenu
                isVisible={isSettingsMenuVisible}
                onClose={() => setIsSettingsMenuVisible(false)}
                onAskAugust={() => setIsSettingsMenuVisible(false)}
                onOpenLearn={(tab) => {
                    // The notebook and the library are SECTIONS of the
                    // Settings modal now: the launcher opens the modal at the
                    // section (the notebook for folder cards).
                    setLearnViewTab(tab === 'memory' ? 'memory' : 'health');
                    setSettingsSection(tab === 'skills' ? 'skills' : 'learn');
                    setIsSettingsMenuVisible(true);
                }}
                summaryCharLimit={summaryCharLimit}
                onUpdateSummaryCharLimit={handleUpdateSummaryCharLimit}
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
                currentRegime={(currentHybridData as { regime?: { regime?: string } } | null)?.regime?.regime ?? undefined}
                journalTab={journalTab}
                journalOpenNonce={journalOpenNonce}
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

            {/* The band is no longer here. It renders as the first child of
                <main>, so the sidebar runs the full height of the window the way
                the reference's does and the title bar belongs to the content
                column instead of cutting across both. */}


            {/* The old Journal OVERLAY was removed (navigation rewired to the
                journal surface): the live render is the embedded branch in
                <main> below — do not re-add an overlay or journalState-style
                plumbing. */}

            <React.Suspense fallback={null}>
                <WatchListPanel
                    isVisible={isWatchListVisible}
                    onClose={() => setIsWatchListVisible(false)}
                    signals={watchedSignals}
                    activeConversationId={activeConversationId}
                    autopilotResolutions={autopilotResolutions}
                    onToggleWatch={handleToggleWatch}
                    onOpenSignal={handleOpenWatchedSignal}
                    onConfirmAutopilot={(messageId, conversationId) => runWatchListAction(conversationId, { type: 'autopilot', messageId })}
                />
            </React.Suspense>
            {/* Activity drawer — the app's autonomous work that still exists:
                each skill's latest detached-eval verdict. Scheduled automations
                were removed on 2026-10-24. */}
            <React.Suspense fallback={null}>
                <JobsDrawer
                    open={isJobsDrawerVisible}
                    onClose={() => setIsJobsDrawerVisible(false)}
                />
            </React.Suspense>
            {/* The rail's Search row opens THIS drawer, not a second search
                surface. The query goes straight to the app's unified session
                search; a hit opens the conversation through the same route the
                rail's Recent rows use. */}
            {/* The unified Ctrl+K command bar — overlays mount OUTSIDE <main>. */}
            <CommandBarModal
                open={isCommandBarOpen}
                onClose={() => setIsCommandBarOpen(false)}
                items={commandBarItems}
                onExecute={executeCommandBarItem}
            />
            {isSearchOpen && (
                <div
                    data-testid="search-drawer"
                    role="dialog"
                    aria-label="Search conversations and sessions"
                    className="motion-popover-down fixed right-4 top-16 z-shield flex max-h-[70vh] w-[380px] max-w-[calc(100vw-32px)] flex-col rounded-xl border border-white/[0.08] bg-zinc-900 p-3 shadow-elevated"
                >
                    <div className="flex items-center justify-between gap-2">
                        <h2 className="text-ui-sm font-semibold text-zinc-100">Search</h2>
                        <button
                            type="button"
                            aria-label="Close search"
                            title="Close"
                            data-testid="search-close"
                            onClick={() => setIsSearchOpen(false)}
                            className="flex h-7 w-7 items-center justify-center rounded-control text-ui-caption text-zinc-500 transition-colors hover:bg-white/[0.06] hover:text-zinc-200"
                        >
                            ×
                        </button>
                    </div>
                    <input
                        autoFocus
                        value={searchQuery}
                        onChange={e => setSearchQuery(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Escape') setIsSearchOpen(false); }}
                        aria-label="Search conversations and sessions"
                        placeholder="Search conversations and sessions"
                        data-testid="search-input"
                        className="mt-2 w-full rounded-control border border-white/[0.08] bg-zinc-950 px-2.5 py-2 text-ui-caption text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
                    />
                    <div className="mt-2 min-h-0 max-h-80 space-y-1 overflow-y-auto custom-scrollbar" data-testid="search-results">
                        {searchMessage && <p className="px-1 text-ui-2xs text-zinc-600" role="status">{searchMessage}</p>}
                        {searchHits.map(hit => (
                            <button
                                key={`${hit.surface}-${hit.sessionId}-${hit.at}`}
                                type="button"
                                aria-label={`Open ${hit.title}`}
                                data-testid="search-hit"
                                onClick={() => {
                                    // Lands on the matched TURN, not just the chat;
                                    // a desk-only session opens in the dock.
                                    openSessionTurn({ surface: hit.surface, sessionId: hit.sessionId, ...(hit.turnId ? { turnId: hit.turnId } : {}) });
                                    setIsSearchOpen(false);
                                }}
                                className="block w-full rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-white/[0.05]"
                            >
                                <span className="block truncate font-mono text-ui-2xs uppercase tracking-wider text-zinc-600">
                                    {hit.surface}{hit.symbol ? ` · ${hit.symbol}` : ''} · {hit.title}
                                </span>
                                <span className="mt-0.5 block text-ui-caption leading-5 text-zinc-400">{hit.excerpt}</span>
                            </button>
                        ))}
                    </div>
                </div>
            )}
            {/* The trader's half of ask_user_input: a seat that parked its turn on
                a question renders here, above the composer, in BOTH homes. It owns
                no state of its own — the channel does. */}
            <AskUserInputCard />

            <TitleBar
                surface={surface}
                onSelectSurface={selectSurface}
                navRailExpanded={isNavRailOpen}
                onToggleNavRail={toggleNavRail}
            />

            {/* The shell: one navigation column beside the content, the way the
                reference draws it. The rail is the full height of the window and
                owns every route; the content bar names the thing being worked
                on. On the Agents surface the column is AgentsView's own richer
                sidebar, which carries the same mode switch and utility rows, so
                a mode hop moves the content and not the chrome. */}
            <div className="flex-1 flex flex-row min-h-0">
                {/* The rail is on EVERY surface, Agents included: the control
                    that changes the surface must not move across the hop, and
                    the Agents column is the same conversation column the mock
                    draws beside the rail. */}
                {isNavRailOpen && (
                    <ShellRail
                        surface={surface}
                        onSelectSurface={selectSurface}
                        onNewChat={() => startDeskChat()}
                        // Every profile is a workspace. The active one is first
                        // and expanded; the rest are a click to switch. The
                        // merged set guarantees the CURRENT profile always has
                        // a row, even on a profile whose name has not landed
                        // in the store list yet.
                        conversations={conversationHistory}
                        activeConversationId={activeConversationId}
                        onOpenConversation={openDeskConversation}
                        onDeleteConversation={handleDeleteConversationFromSidebar}
                        onClearConversation={(id) => { void handleClearChat(id); }}
                        activeUsername={activeUsername}
                        onOpenSettings={() => setIsSettingsMenuVisible(true)}
                        onOpenCustomize={() => {
                            setSettingsSection('memory');
                            setIsSettingsMenuVisible(true);
                        }}
                        onOpenWatches={() => setIsWatchListVisible(true)}
                        onOpenActivity={() => setIsJobsDrawerVisible(true)}
                        onRunDoctor={() => {
                            chatStore.queuePendingSlashCommand('/doctor');
                            if (surface !== 'trade' && surface !== 'agents') selectSurface('trade');
                            window.dispatchEvent(new CustomEvent('august:run-slash', { detail: { command: '/doctor' } }));
                        }}
                        onSwitchProfile={() => {
                            setSettingsSection('profile');
                            setIsSettingsMenuVisible(true);
                        }}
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
                <main className="flex-1 flex flex-col min-h-0 min-w-0 relative bg-zinc-950">
                    {/* The surface switch (extracted from App — plan O-105):
                        the one surface the route names. Every handler is
                        App's own; the switch only mounts. The content bar
                        died with ruling 1.3.1 — the dock header names the
                        thread, the bias row carries the session read. */}
                    <SurfaceOutlet
                        surface={surface}
                        onToggleNavRail={toggleNavRail}
                        navRailExpanded={isNavRailOpen}
                        isElectron={isElectronApp}
                        memoryEnabled={isGlobalMemoryEnabled}
                        strategiesEnabled={isStrategiesEnabled}
                        providers={providerConfigs}
                        selectedChatModel={selectedChatModel}
                        onSelectChatModel={setSelectedChatModel}
                        onRefreshModels={refreshModelCatalog}
                        tradeModeRequest={tradeModeRequest}
                        activeUsername={activeUsername}
                        onTradeModeChange={handleTradeModeChange}
                        botThreadRows={tradeBotThread}
                        onBotTurnCommit={commitDockBotTurn}
                        onSoloTurnCommit={commitSoloChatTurn}
                        onSyncConversation={ensureDockTurnConversation}
                        conversationRows={messages}
                        activeConversationId={activeConversationId}
                        onNewChat={startDockNewChat}
                        onNewGroup={() => setIsNewGroupOpen(true)}
                        verdict={chartVerdict}
                        bots={bots}
                        trades={loggedTrades}
                        groupTabs={groups.map(g => ({ id: g.id, name: groupDisplayName(g, bots) }))}
                        onRunAnalysisFromChat={handleRunAnalysisFromChat}
                        onAnalysisError={(message) => toast.error(message)}
                        onCancelAnalysis={handleCancelAnalysis}
                        getAnalysisMessage={getAnalysisMessage}
                        onLogProposedTrade={handleLogProposedTrade}
                        onRejectProposedTrade={handleRejectProposedTrade}
                        onUndoApproval={handleUndoApproval}
                        onConfirmRiskChange={handleConfirmRiskChange}
                        onDismissRiskChange={handleDismissRiskChange}
                        onRevertRiskChange={handleRevertRiskChange}
                        onConfirmAiSettingChange={handleConfirmAiSettingChange}
                        onDismissAiSettingChange={handleDismissAiSettingChange}
                        onRevertAiSettingChange={handleRevertAiSettingChange}
                        onConfirmStrategyActivation={handleConfirmStrategyActivation}
                        onDismissStrategyActivation={handleDismissStrategyActivation}
                        onRevertStrategyActivation={handleRevertStrategyActivation}
                        onConfirmSessionPlan={handleConfirmSessionPlan}
                        onDismissSessionPlan={handleDismissSessionPlan}
                        onRevertSessionPlan={handleRevertSessionPlan}
                        onConfirmRuleProposal={handleConfirmRuleProposal}
                        onDismissRuleProposal={handleDismissRuleProposal}
                        onRevertRuleProposal={handleRevertRuleProposal}
                        registerScrollToMessage={registerScrollToMessage}
                        onToggleWatch={handleToggleWatch}
                        onOpenWatchList={() => setIsWatchListVisible(true)}
                        onToggleUtilityRail={() => setUtilityRailOpen(v => !v)}
                        utilityRailOpen={utilityRailOpen}
                        /* The CHART AI dock's decision cards (audit P-6):
                           confirm settles the store's proposal, then applies
                           through the journal's own writers. */
                        onConfirmSettlementCorrection={confirmDockSettlementCorrection}
                        onDismissSettlementCorrection={dismissDockSettlementCorrection}
                        onVoidSettlementCorrection={voidDockSettlementCorrection}
                        onConfirmTradeAction={confirmDockTradeAction}
                        onDismissTradeAction={dismissDockTradeAction}
                        watchOpenCount={watchedSignals.filter(s => !s.outcome || s.outcome === TradeOutcome.PENDING).length}
                        watchOpenR={watchOpenR}
                        pinnedMessageIds={pinnedMessageIds}
                        renderGroupSurface={renderGroupSurface}
                    />
                </main>
                {/* The right utility rail sits BESIDE the chat/desk stage, not
                    inside it, so no surface's width geometry changes. It is
                    collapsed to a single quiet trigger by default. */}
                <UtilityRail
                    open={utilityRailOpen}
                    onOpenChange={setUtilityRailOpen}
                    onOpenChart={() => setSurface('trade')}
                    onOpenTradeLog={() => {
                        setSettingsSection('journal');
                        setIsSettingsMenuVisible(true);
                    }}
                    username={activeUsername}
                />


                </div>

            {/* New Bot / New Group Chat dialogs */}
            {isNewBotOpen && (
                <React.Suspense fallback={null}>
                    <NewBotDialog
                        open
                        onClose={() => setIsNewBotOpen(false)}
                        onCreate={createBot}
                        providers={providerConfigs}
                    />
                </React.Suspense>
            )}
            {isNewGroupOpen && (
                <React.Suspense fallback={null}>
                    <NewGroupDialog
                        open
                        onClose={() => { setIsNewGroupOpen(false); setGroupEditTarget(null); }}
                        onCreate={createGroup}
                        onUpdate={updateGroupMembers}
                        initialGroup={groupEditTarget}
                        bots={bots}
                    />
                </React.Suspense>
            )}
            {/* TeamDialog removed — teams merged into groups (one room
                concept; roles/instructions live on the member bots). */}

            {/* The command palette was deleted (stage 3): a fixed action list
                that duplicated chrome and could not search anything. Its
                sole-path actions were rehomed — StrategySearch onto the
                Studio, Saved Analyses into the Journal's Saved tab, the
                ensemble toggle into Settings → Analysis, clear-chat into the
                conversation row menu, jump-to-latest into the transcript's
                scroll-to-bottom pill. Every other entry was a duplicate. */}

            {/* The Strategy Studio is a SURFACE again (2026-11-08, v4 plan D2),
                mounted by the Skills surface (see `renderSkills` on LearnView
                above), reached from the rail's Skills row or Alt+3. No overlay
                state to manage either way. */}

        </div>
        </React.Suspense>
    );
};

export default App;