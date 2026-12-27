import React, { useState, useRef, useCallback, useEffect } from 'react';
import {
    Message, MessageRole, TradeOutcome, LoggedTrade, ImageMetadata,
    Conversation, TradeAnalysis, TradeSummary,
    GlobalMemory, CustomInstructionsMap,
} from '../types';

import { ProviderConfig } from '../types/provider';
import { readyProviderModels, isProviderReady } from '../utils/providerUtils';
import { holdUntilOpen } from '../services/trade/workspaceOpening';
import type { ReasoningEffort } from '../services/providers/reasoningControls';
import { getActiveUsername } from '../utils/activeUser';

// Analysis / validation / backtesting services
import type { HybridDataPacket } from '../services/analysis/HybridIntelligenceService';
import { extractSymbolFromPrompt } from '../services/analysis/MarketDataService';
import { LabeledMonteCarloResult, type MonteCarloResult } from '../services/analysis/MonteCarloService';
import type { LiveBacktestResult } from '../services/backtesting/LiveBacktestService';
import type { SLOptimization } from '../services/backtesting/StopLossOptimizerService';

// Utils
import { estimateCostUsd } from '../utils/tokenUsage';
import { offlineQueue } from '../services/infrastructure/OfflineQueueService';
import { splitThinkingFromOutput } from '../utils/thinkingSplit';
import { chatModelIdOf, computeChatModelFallback } from '../utils/providerUtils';
import { buildDecisionReflectionContext } from '../services/learning/DecisionReflectionService';
import { isDreamCommand, runDiagnosticCommand, runDreamCommand, type SlashCommandDeps } from './analysisPipeline/slashCommands';
import { useStreamThrottlers } from './analysisPipeline/streamThrottlers';
import { createDeltaCoalescer } from '../utils/streamCoalescerCore';
import { isNotebookQuickSaveRequest, runNotebookQuickSave } from './analysisPipeline/notebookQuickSave';
import { classifyRunFailure, mapRunFailureMessages, resolveQuotaFlaggedModel, sanitizeFallbackErrorMessage } from './analysisPipeline/runOutcome';
import {
    beginConversationRun,
    endConversationRunOwned,
    abortConversationRun,
    isConversationMemoryOff,
} from '../services/trade/chatStore';
import type { ToolTurnOutcome } from '../services/trade/toolTurn';
import { devLog } from '../utils/devLog';
import { threadForProvider } from '../utils/agentThreads';
import { extractDebateTemplate } from '../utils/debateTemplates';
import { parseComposerIntent, formatComposerSteer } from '../utils/composerMentions';
import { parseDmMarkers } from '../services/agents/botMailbox';
import { notify } from '../services/infrastructure/notify';

/** A packet older than this is fetched again, not reused. The real age is higher:
 *  `dataTimestamp` is the assembly time, and each cell adds its own REST cache window. */
const HYBRID_REUSE_MAX_AGE_MS = 60_000;

/** How long one 429 pauses sending, in every conversation (not per provider). */
const RATE_LIMIT_COOLDOWN_MS = 60_000;

// ─── Run Outcome ──────────────────────────────────────────────────────────────

/**
 * What `handleSendMessage` resolves with when a run ends. The offline queue
 * replays an item again only on `ok: false`.
 *
 * `ok: false`: no completed answer, worth retrying. Provider error, rate limit,
 * quota, or no provider ready.
 * `ok: true`: nothing left to retry. Completed, stopped by the trader, replaced
 * by a newer run, parked in the steering queue, handled as a command, or queued
 * again as a new offline item.
 */
export interface ChatRunOutcome {
    ok: boolean;
    /** No answer yet: stopped, or put off until online. */
    unanswered?: boolean;
}

// ─── Per-conversation run ownership ──────────────────────────────────────────

/** Registry key for a run with no conversation id. */
const NO_CONVERSATION_KEY = '__no_conversation__';

/** `null` and `undefined` share one key, so a run is never filed twice. */
const runKeyFor = (conversationId: string | null | undefined): string =>
    conversationId || NO_CONVERSATION_KEY;

/** One conversation's live run. The UI facts live here so that switching threads
 *  shows the other thread's state instead of clearing it. */
interface ConversationRun {
    controller: AbortController;
    /** Null for a run that owns no thread. */
    conversationId: string | null;
    /** The trader who started it. A run never writes into another trader's data. */
    owner: string;
    loadingMessage: string | null;
    inFlight: boolean;
}

// ─── Params Interface ──────────────────────────────────────────────────────────

interface UseAnalysisPipelineParams {
    // From conversations:
    messages: Message[];
    messagesRef: React.MutableRefObject<Message[]>;
    updateMessages: (updater: (prev: Message[]) => Message[], conversationId?: string | null) => void;
    activeConversation: Conversation | undefined;
    activeConversationId: string | null;

    // Models and providers:
    providerConfigs: ProviderConfig[];
    selectedOcrModel: string;
    moderatorConfig: ProviderConfig;
    moderatorModel: string;
    /** Settings → Memory model. Writes notebook notes and reviews. */
    memoryConfig?: ProviderConfig | null;

    // From memory/trade:
    finalTradeSummary: string | null;
    loggedTrades: LoggedTrade[];
    tradeSummaries: TradeSummary[];
    globalMemory: GlobalMemory | undefined;

    // From market data:
    currentHybridData: HybridDataPacket | null;
    setCurrentHybridData: (v: HybridDataPacket | null) => void;
    setLatestMonteCarloResult: (v: MonteCarloResult | null) => void;
    setLatestBacktestResult: (v: LiveBacktestResult | null) => void;
    setPerAIMonteCarloResults: React.Dispatch<React.SetStateAction<LabeledMonteCarloResult[]>>;
    setCurrentSlOptimization: (v: SLOptimization | null) => void;
    setCurrentSuggestedEntryPrice: (v: number | null) => void;
    setCurrentEntryTimingScore: (v: { score: number; timingQuality: string; suggestedEntry?: { price: number; reason: string } | null } | null) => void;
    setHybridConnectionStatus: React.Dispatch<React.SetStateAction<'disconnected' | 'connecting' | 'connected' | 'error'>>;

    // From UI state:
    isAnalysisInProgress: boolean;
    setIsAnalysisInProgress: (v: boolean) => void;
    isHybridLoading: boolean;
    setIsHybridLoading: (v: boolean) => void;
    isRateLimited: boolean;
    setIsRateLimited: (v: boolean) => void;

    // Settings:
    isGlobalMemoryEnabled: boolean;
    /** Master switch for uploaded strategy books (Settings → Strategies). */
    isStrategiesEnabled: boolean;
    customInstructions: CustomInstructionsMap;
    isHybridIntelligenceEnabled: boolean;
    activeFrameworks: string[];
    /** Empty or stale: the first ready provider's model answers. */
    selectedChatModel: string;
    /** The bot whose 1:1 thread is open, or null. Sends in that thread run as the
     *  bot. A getter, because App declares the roster after this hook. */
    getActiveBot?: () => {
        id: string;
        name: string;
        providerId: string;
        modelId: string;
        systemPrompt: string;
    } | null;
    /** Called when a bot's reply settles. `rawText` still has its `[[dm:@…]]`
     *  markers, which the mailbox needs for routing. */
    onBotReply?: (messageId: string, rawText: string) => void;

    // Toast:
    toast: {
        warning: (t: string, m?: string) => void;
        error: (t: string, m?: string) => void;
        success?: (t: string, m?: string) => void;
    };
    /** Styled replacement for `window.confirm`. */
    confirmDialog?: (opts: {
        title: string;
        message?: string;
        confirmLabel?: string;
        cancelLabel?: string;
        destructive?: boolean;
        undoGraceMs?: number;
        onUndo?: () => void | Promise<void>;
    }) => Promise<boolean>;
}

// ─── Hook ──────────────────────────────────────────────────────────────────────

export function useAnalysisPipeline(params: UseAnalysisPipelineParams) {
    const {
        messages, messagesRef, updateMessages, activeConversation, activeConversationId,
        providerConfigs,
        selectedOcrModel,
        moderatorConfig, moderatorModel,
        memoryConfig,
        finalTradeSummary, loggedTrades, tradeSummaries,
        globalMemory,
        currentHybridData, setCurrentHybridData,
        isAnalysisInProgress, setIsAnalysisInProgress,
        setIsHybridLoading,
        isRateLimited, setIsRateLimited,
        isGlobalMemoryEnabled, isStrategiesEnabled, customInstructions,
        isHybridIntelligenceEnabled, activeFrameworks,
        selectedChatModel,
        getActiveBot,
        onBotReply,
        toast,
        confirmDialog,
    } = params;

    const [input, setInput] = useState('');
    const [images, setImages] = useState<ImageMetadata[]>([]);
    const [loadingMessage, setLoadingMessage] = useState<string | null>(null);
    /** The journal, for callbacks that must not depend on it. */
    const loggedTradesRef = useRef<LoggedTrade[]>(loggedTrades);
    useEffect(() => { loggedTradesRef.current = loggedTrades; }, [loggedTrades]);
    /** Counts 429s. Only the timer armed by the latest one may end the cooldown.
     *  Do not tie it to the run: the run is released long before the timer fires. */
    const rateLimitEpochRef = useRef(0);
    /** Messages typed during a run, per conversation. Kept outside the run record
     *  because they are sent after that run ends. */
    const steeringRef = useRef<Map<string, string[]>>(new Map());
    const [steeringNotes, setSteeringNotes] = useState<string[]>([]);
    /** Per-seat steering: seat name → one queued note. */
    const seatSteeringRef = useRef<Record<string, string>>({});
    /** Seats stopped by the trader for the rest of this run. */
    const stoppedSeatsRef = useRef<Set<string>>(new Set());
    const [currentVisionData, setCurrentVisionData] = useState<string[]>([]);
    const [isDeepAnalysis, setIsDeepAnalysis] = useState<boolean>(false);

    // ─── Refs ──────────────────────────────────────────────────────────────
    /** The live run of each conversation. Switching conversations changes the view
     *  only; the run keeps going and answers in the thread it started in. */
    const runsRef = useRef<Map<string, ConversationRun>>(new Map());
    /** The conversation on screen, for async code whose closure is stale.
     *  Written during render on purpose (docs/engineering/conventions.md). */
    const activeConversationIdRef = useRef<string | null>(activeConversationId);
    activeConversationIdRef.current = activeConversationId;
    /** The latest `handleSendMessage`, for the effect that sends queued messages. */
    const drainSendRef = useRef<((text?: string, images?: ImageMetadata[], hidden?: string, options?: object) => Promise<ChatRunOutcome>) | null>(null);
    const { throttledCasualStream } = useStreamThrottlers({ updateMessages });

    /** Record a run's loading line in its own conversation. React state mirrors it
     *  only while that conversation is on screen. */
    const setLoadingFor = useCallback((conversationId: string | null, msg: string | null): void => {
        const key = runKeyFor(conversationId);
        const run = runsRef.current.get(key);
        if (run) run.loadingMessage = msg;
        if (key === runKeyFor(activeConversationIdRef.current)) setLoadingMessage(msg);
    }, []);

    const setSteeringFor = useCallback((conversationId: string | null, queue: string[]): void => {
        const key = runKeyFor(conversationId);
        steeringRef.current.set(key, queue);
        if (key === runKeyFor(activeConversationIdRef.current)) setSteeringNotes(queue);
    }, []);

    /** The parked messages of one conversation. */
    const steeringFor = useCallback((conversationId: string | null): string[] =>
        steeringRef.current.get(runKeyFor(conversationId)) ?? [], []);

    /** `isAnalysisInProgress` means the conversation on screen is running. A
     *  background run must not turn this thread's Send button into Stop. */
    const syncProgressFlag = useCallback((): void => {
        const activeKey = runKeyFor(activeConversationIdRef.current);
        const activeRun = runsRef.current.get(activeKey);
        setIsAnalysisInProgress(Boolean(activeRun?.inFlight));
    }, []);

    /** On a conversation switch, show that conversation's state. Never abort here. */
    useEffect(() => {
        const key = runKeyFor(activeConversationId);
        const run = runsRef.current.get(key);
        setLoadingMessage(run?.loadingMessage ?? null);
        setSteeringNotes(steeringRef.current.get(key) ?? []);
        setIsAnalysisInProgress(Boolean(run?.inFlight));
    }, [activeConversationId]);

    /** Abort one run and release everything it owns. The only place a run is cancelled. */
    const cancelRunAt = (key: string): void => {
        const run = runsRef.current.get(key);
        if (!run) {
            // The Chart AI dock may have started the run. It registers under the same
            // conversation id, so Stop still reaches it.
            if (key && key !== NO_CONVERSATION_KEY) abortConversationRun(key);
            return;
        }
        run.controller.abort();
        run.inFlight = false;
        run.loadingMessage = null;
        runsRef.current.delete(key);
        if (run.conversationId) abortConversationRun(run.conversationId);
        if (run.conversationId) endConversationRunOwned(run.conversationId, run.controller);
        setLoadingFor(run.conversationId, null);
        syncProgressFlag();
    };

    // ─── Custom instructions ───────────────────────────────────────────────
    const getActiveCustomInstructions = () => {
        const instructionsList = customInstructions.general;

        return instructionsList
            .filter(inst => inst.isActive)
            .map(inst => `[${inst.title}]\n${inst.content}`)
            .join('\n\n');
    };

    // ─── Send ──────────────────────────────────────────────────────────────
    const handleSendMessage = useCallback(async (customPrompt?: string, customImages?: ImageMetadata[], hiddenContext?: string, options?: {
        isUpdate?: boolean;
        updateInterval?: string;
        /** The plan this update revises. */
        priorAnalysis?: TradeAnalysis;
        priorMessageId?: string;
        presetHybridData?: HybridDataPacket | null;
        /** Continue an interrupted debate from its saved turns. */
        resumeMessageId?: string;
        /** Follow-up on an earlier message: reuse its OCR and ignore composer charts. */
        followUpFromMessageId?: string;
        /** The coin the surface shows. Used only when the prompt names none. */
        symbol?: string;
        interval?: string;
        /** The composer's thinking tier. `'auto'` or omitted means the task default. */
        reasoningEffort?: ReasoningEffort;
        /** The trader pressed Full analysis, so the turn must use its tools. */
        fullAnalysis?: boolean;
    }): Promise<ChatRunOutcome> => {
        const again = (): Promise<ChatRunOutcome> => (drainSendRef.current ?? handleSendMessage)(customPrompt, customImages, hiddenContext, options);
        const waiting = holdUntilOpen('chat', customPrompt ?? '', again);
        if (waiting) return waiting;
        // Captured before the first await, so the run uses the market data the
        // trader saw at send time. A ref would read whatever streamed in later.
        const composerInput = input;
        const composerImages = images;
        const hybridAtSend = currentHybridData;

        const isSummarizing = composerImages.some(img => img.isLoading);

        // Only a run in this conversation blocks the send.
        const activeRunKey = runKeyFor(activeConversationId);
        const activeRunInFlight = runsRef.current.get(activeRunKey)?.inFlight === true;
        if (isAnalysisInProgress || activeRunInFlight) {
            // Park the draft instead of dropping it. It shows as a queued bubble and
            // is sent when the run ends (see the drain effect below).
            const draft = typeof customPrompt === 'string' ? customPrompt : composerInput;
            if (draft.trim()) {
                const intent = parseComposerIntent(draft.trim());
                setSteeringFor(activeConversationId, [
                    ...steeringFor(activeConversationId),
                    formatComposerSteer(intent) || draft.trim(),
                ]);
                setInput('');
            }
            // Parked, so there is nothing to retry.
            return { ok: true };
        }

        // One entry per ready provider, with its selected model.
        const enabledProviders = readyProviderModels(providerConfigs);

        let effectiveInput = '';
        if (typeof customPrompt === 'string') {
            effectiveInput = customPrompt;
        } else if (typeof composerInput === 'string') {
            effectiveInput = composerInput;
        }
        // Strip a template marker such as [[Scalp check]] before the model sees it.
        const extracted = extractDebateTemplate(effectiveInput);
        if (extracted.template) effectiveInput = extracted.cleanText;
        if (effectiveInput.trim()) {
            const intent = parseComposerIntent(effectiveInput);
            const steered = formatComposerSteer(intent);
            if (steered) effectiveInput = steered;
        }

        // A follow-up reuses its source message's charts.
        const followSource = options?.followUpFromMessageId
            ? (messagesRef.current.find(m => m.id === options.followUpFromMessageId)
                || messages.find(m => m.id === options.followUpFromMessageId))
            : undefined;
        const imagesToUse = followSource ? [] : (customImages || composerImages);

        // Nothing ran. `ok: false` keeps an offline replay in the queue.
        if (loadingMessage || isSummarizing || (!effectiveInput.trim() && imagesToUse.length === 0) || isRateLimited) return { ok: false };

        // Explain a setup problem in the chat, where it stays visible.
        const appendBlockedRunNotice = (reason: string): void => {
            updateMessages(prev => [...prev, {
                id: `user-${Date.now()}`,
                role: MessageRole.USER,
                text: effectiveInput,
                createdAt: new Date().toISOString(),
                images: imagesToUse.map(meta => meta.dataURL),
                imageSummaries: imagesToUse.map(meta => meta.summary).filter(Boolean) as string[],
            }, {
                id: `blocked-${Date.now()}`,
                role: MessageRole.AI,
                text: reason,
                createdAt: new Date().toISOString(),
            }], activeConversationId);
        };

        let trimmedCmd = effectiveInput.trim();
        // `/plan <request>` runs one read-only turn: no orders, watches or memory
        // writes. A bare `/plan` is still being typed, so the draft stays.
        let planThisTurn = false;
        if (/^\/plan\b/i.test(trimmedCmd)) {
            const { parsePlanSlashArgs } = await import('../utils/composerRefs');
            const parsed = parsePlanSlashArgs(trimmedCmd.slice('/plan'.length));
            if (parsed.action === 'empty') return { ok: true };
            planThisTurn = true;
            effectiveInput = parsed.request;
            trimmedCmd = parsed.request;
        }

        const commandDeps: SlashCommandDeps = {
            readyConfigs: enabledProviders.map(p => p.config),
            messagesRef,
            updateMessages,
            activeConversationId,
            clearComposer: () => setInput(''),
            isGlobalMemoryEnabled,
            isStrategiesEnabled,
        };
        if (await runDiagnosticCommand(trimmedCmd, commandDeps)) return { ok: true };

        if (enabledProviders.length === 0) {
            appendBlockedRunNotice(
                'No AI models are ready yet. Add an API key and enable at least one provider in Settings → AI Models, then send this again.'
            );
            return { ok: false };
        }

        if (isDreamCommand(effectiveInput.trim())) {
            await runDreamCommand(commandDeps);
            return { ok: true };
        }

        // "Save this to the notebook" writes a note and skips the analysis.
        if (isNotebookQuickSaveRequest(effectiveInput)) {
            await runNotebookQuickSave(effectiveInput, {
                provider: memoryConfig || enabledProviders[0]?.config,
                setLoadingMessage,
                messagesRef,
                updateMessages,
                activeConversationId,
            });
            // Done, or its failure is already in the chat. Not an analysis to retry.
            return { ok: true };
        }

        setIsRateLimited(false);
        // A second send replaces this conversation's run and no other.
        const requestConversationId = activeConversationId;
        /** Memory needs both the Settings switch and the chat's own choice. Read once,
         *  so the answer cannot change mid-run. */
        const runMemoryEnabled = isGlobalMemoryEnabled !== false && !isConversationMemoryOff(requestConversationId);
        const requestRunKey = runKeyFor(activeConversationId);
        const previousRun = runsRef.current.get(requestRunKey);
        previousRun?.controller.abort();
        const currentAbortController = new AbortController();
        const runOwner = getActiveUsername();
        runsRef.current.set(requestRunKey, {
            controller: currentAbortController,
            conversationId: requestConversationId,
            owner: runOwner,
            loadingMessage: null,
            inFlight: true,
        });
        beginConversationRun(requestConversationId ?? '', currentAbortController);
        setSteeringFor(requestConversationId, []);
        seatSteeringRef.current = {};
        stoppedSeatsRef.current = new Set();
        // Writes go to the conversation that started the run, even after a switch.
        const updateRequestMessages = (updater: (prevMessages: Message[]) => Message[]): void => {
            // The profile switch cancels runs before the username changes, so it can
            // miss one. This check is what keeps an answer out of another profile.
            if (runOwner !== getActiveUsername()) {
                currentAbortController.abort();
                return;
            }
            updateMessages(updater, requestConversationId);
        };
        const isCurrentRequest = (): boolean =>
            runsRef.current.get(requestRunKey)?.controller === currentAbortController
            && !currentAbortController.signal.aborted;

        // Throw instead of returning early: the catch block settles the streaming
        // bubble, which would otherwise stay on "thinking".
        const assertCurrentRequest = (): void => {
            if (!isCurrentRequest()) {
                const abortError = new Error('Analysis aborted');
                abortError.name = 'AbortError';
                throw abortError;
            }
        };

        if (imagesToUse.length > 0) {
            const visionData = imagesToUse.map(img => img.fullAnalysisText || `Chart ${imagesToUse.indexOf(img) + 1}: No analysis text available.`);
            setCurrentVisionData(visionData);
        }

        const dataURLs = imagesToUse.map(meta => meta.dataURL);
        // The chat shows the trader's own words; the model also gets the hidden context.
        const originalPrompt = effectiveInput;
        const promptToSend = hiddenContext ? `${hiddenContext}\n\nUser Input: "${effectiveInput}"` : effectiveInput;

        const ocrModelsUsed = [...new Set(imagesToUse.map(meta => meta.ocrModelUsed).filter(Boolean) as string[])];

        const resumeTarget = options?.resumeMessageId
            ? (messagesRef.current.find(m => m.id === options.resumeMessageId) || messages.find(m => m.id === options.resumeMessageId))
            : undefined;
        const canResume = Boolean(resumeTarget && !resumeTarget.analysis && (resumeTarget.debateTurns?.length || 0) > 0);

        // Suggest a coin, unless the surface already supplies one.
        if (imagesToUse.length === 0 && !canResume
            && !extractSymbolFromPrompt(effectiveInput) && !options?.symbol) {
            toast.warning('Tip: include a coin', 'For a full analysis add a symbol like BTC, SOL or ETH — e.g. “analyze BTC”.');
        }

        const userMessage: Message = {
            id: `user-${Date.now()}`,
            role: MessageRole.USER,
            text: originalPrompt,
            createdAt: new Date().toISOString(),
            images: dataURLs,
            imageSummaries: imagesToUse.map(meta => meta.summary).filter(Boolean) as string[],
            ocrModelUsed: ocrModelsUsed.join(','),
            ocrCache: (() => {
                const texts = [
                    ...imagesToUse.map(meta => meta.fullAnalysisText).filter((t): t is string => Boolean(t)),
                    ...(resumeTarget?.ocrCache?.texts ?? []),
                    ...(followSource?.ocrCache?.texts ?? []),
                ];
                const unique = [...new Set(texts)];
                return unique.length > 0 ? { texts: unique } : undefined;
            })(),
        };

        updateRequestMessages(prev => [...prev, userMessage]);
        setInput('');
        setImages([]);

        // A coin named in the prompt wins over the one the surface shows. Cached
        // market data is reused only for the same coin, and only while fresh.
        const detectedSymbol = extractSymbolFromPrompt(effectiveInput) ?? options?.symbol ?? null;
        const cachedHybridAgeMs = hybridAtSend
            ? Date.now() - new Date(hybridAtSend.dataTimestamp).getTime()
            : Number.POSITIVE_INFINITY;
        const cachedHybridData = hybridAtSend
            && detectedSymbol
            && hybridAtSend.symbol === detectedSymbol
            && Number.isFinite(cachedHybridAgeMs)
            && cachedHybridAgeMs <= HYBRID_REUSE_MAX_AGE_MS
            ? hybridAtSend
            : null;
        // Only data already fetched joins the prompt. The model asks its tools for the rest.
        let freshHybridData: HybridDataPacket | null = cachedHybridData;
        if (options?.presetHybridData) {
            setCurrentHybridData(options.presetHybridData);
            freshHybridData = options.presetHybridData;
            setIsHybridLoading(false);
        }

        /** The streaming bubble, so the catch block can settle it. */
        let casualMessageId: string | null = null;
        /** The provider tried, so an error shows inside that bot's thread. */
        let casualErrorAttribution: Record<string, string> | undefined;
        try {
            const currentMessages = [...messagesRef.current, userMessage];

            
            devLog('[Hybrid Intelligence] ======= START =======');
            devLog('[Hybrid Intelligence] Enabled:', isHybridIntelligenceEnabled);
            devLog('[Hybrid Intelligence] HasPresetData:', !!options?.presetHybridData);
            devLog('[Hybrid Intelligence] User prompt:', effectiveInput);

            const { assemblePipelineMemoryContext, formatLossPrimingContext } = await import('./analysisPipeline/memoryContext');
            // A full analysis reads the whole memory bundle; an ordinary question reads
            // the smaller 'scan' recipe. The recipe is recorded with the answer.
            const taskContext: 'scan' | 'plan' = options?.fullAnalysis === true ? 'plan' : 'scan';
            const {
                detectedLearningCoin,
                pendingPattern,
                memoryFilesContext,
                similarSetupsContext,
                regimeWeightingContext,
                lossPrimingRows,
                recipe: sliceRecipe,
            } = await assemblePipelineMemoryContext(
                effectiveInput,
                loggedTrades,
                freshHybridData ?? null,
                userMessage.id,
                undefined,
                // The memory model's own window sets the budget.
                memoryConfig?.contextWindowTokens,
                runMemoryEnabled,
                taskContext,
            );

            // Each provider's past accuracy. Needs at least 3 closed trades, so a new
            // install gets a clean prompt.
            let learningInjection = '';

            const closedSample = loggedTrades.filter(
                t => t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS,
            ).length;
            if (closedSample >= 3 && enabledProviders.length > 0) {
                try {
                    // Lazy: keeps the analysis engine out of the startup bundle.
                    const perfModule = await import('../services/backtesting/ModelPerformanceService');
                    learningInjection = perfModule.generateWeightedVotingContext(
                        enabledProviders.map(p => p.config.id),
                        pendingPattern || undefined,
                    );
                    if (learningInjection) {
                        devLog('[AI Learning] Weighted-voting context generated:', learningInjection.length, 'chars');
                    }
                } catch (learningError) {
                    console.error('[AI Learning] Failed to generate weighted-voting context:', learningError);
                }
            }

            // Background for the desk turn, most relevant first. The turn cuts from the
            // end when it runs out of room, so order decides what survives. Bot threads
            // do not receive it.
            const contextParts: string[] = [];
            // 1. Recent lessons for this coin and direction.
            if (lossPrimingRows.length > 0) {
                contextParts.push(formatLossPrimingContext(lossPrimingRows));
            }
            // 2. The coin's last post-mortem. A failed read only skips this block.
            if (detectedLearningCoin && sliceRecipe.includeDiagnosisBrief) {
                const { diagnosisBriefBlock } = await import('../services/tracking/diagnosisBrief');
                const briefCoin = /USDT?$/i.test(detectedLearningCoin)
                    ? detectedLearningCoin.toUpperCase()
                    : `${detectedLearningCoin.toUpperCase()}USDT`;
                const briefBlock = await diagnosisBriefBlock(briefCoin);
                if (briefBlock) contextParts.push(briefBlock);
            }
            // 3. The journal's record for this setup.
            if (sliceRecipe.includeSimilarSetups && similarSetupsContext) contextParts.push(similarSetupsContext);
            // 4. The model's record in the current market regime.
            if (sliceRecipe.includeRegimeWeighting && regimeWeightingContext) contextParts.push(regimeWeightingContext);
            // 5. Notebook: skills and bot memory.
            if (memoryFilesContext) contextParts.push(memoryFilesContext);
            // 6. Provider accuracy. The least specific block, so it is cut first.
            if (sliceRecipe.includeLearningInjection && learningInjection) contextParts.push(learningInjection);
            // Do not detect the coin again here: a second scan once turned "what" into WHATUSDT.
            const finalSymbol = detectedSymbol;

            // Closed trades and their lessons go to the front, so they are never cut.
            try {
                const reflectionBlock = buildDecisionReflectionContext(loggedTrades, finalSymbol);
                if (reflectionBlock) {
                    contextParts.unshift(reflectionBlock);
                }
            } catch { /* reflection is best-effort */ }

            const extraContext = contextParts.filter(Boolean).join('\n\n');
            // Which memory recipe the answer had, and its size. Saved on the answer and
            // on each signal, so results can be compared by recipe.
            const memoryRecipeFootprint = {
                id: sliceRecipe.id,
                chars: extraContext.length,
                blocks: [
                    'reflections',
                    ...(lossPrimingRows.length > 0 ? ['loss-priming'] : []),
                    ...(detectedLearningCoin && sliceRecipe.includeDiagnosisBrief ? ['diagnosis-brief'] : []),
                    ...(sliceRecipe.includeSimilarSetups && similarSetupsContext ? ['similar-setups'] : []),
                    ...(sliceRecipe.includeRegimeWeighting && regimeWeightingContext ? ['regime-weighting'] : []),
                    ...(memoryFilesContext ? ['notebook-slice'] : []),
                    ...(sliceRecipe.includeLearningInjection && learningInjection ? ['provider-weighting'] : []),
                ],
            } as const;
            devLog('[Hybrid Intelligence] Retrieved context length:', extraContext.length, 'recipe:', sliceRecipe.id);
            devLog('[AI Learning] Has learning injection:', learningInjection.length > 0);
            devLog('[Hybrid Intelligence] ======= END =======');

            // In a bot's thread the bot answers with its own model and persona.
            // Elsewhere the selected chat model answers, or the first ready provider.
            const activeBot = getActiveBot?.() ?? null;
            const botProvider = activeBot
                ? providerConfigs.find(c => c.id === activeBot.providerId && isProviderReady(c) && c.models.includes(activeBot.modelId))
                : undefined;
            const useBotThread = Boolean(activeBot && botProvider);
            // The selection is `providerId::modelId`, because two providers can offer
            // the same model. Older saved values hold only the model id.
            const chosen = useBotThread && activeBot && botProvider
                ? botProvider
                : (selectedChatModel && computeChatModelFallback(providerConfigs, selectedChatModel).provider) || undefined;
            const chatModel = useBotThread && activeBot ? activeBot.modelId : chosen?.selectedModel || chatModelIdOf(selectedChatModel);
            const provider = chosen
                ? { config: { ...chosen, selectedModel: chatModel }, name: chosen.name, model: chatModel, useImages: false, thoughtsKey: chosen.id }
                : enabledProviders[0];
            setLoadingFor(requestConversationId, "Thinking...");
            syncProgressFlag();
            const streamingMessageId = `ai-${Date.now()}`;
            casualMessageId = streamingMessageId;
            casualErrorAttribution = { [provider.config.id]: provider.model };
            updateRequestMessages(prev => [...prev, {
                id: streamingMessageId,
                role: MessageRole.AI,
                text: '',
                createdAt: new Date().toISOString(),
                modelsUsed: { [provider.config.id]: provider.model },
                isStreaming: true,
            }]);
            let reasoningContent = '';
            let visibleContent = '';
            // Joins text and reasoning chunks into one update per frame. Flushed before
            // tool events, on abort and at the end of the turn.
            const chatDeltaCoalescer = createDeltaCoalescer({
                onFlush: batch => {
                    const nextText = batch.text ?? visibleContent;
                    const nextThinking = batch.reasoningFull ?? reasoningContent;
                    throttledCasualStream(requestConversationId, streamingMessageId, nextText, nextThinking, provider.config.id, true);
                    throttledCasualStream.flush();
                },
            });
            const paint = (text: string, thinking: string): void => {
                visibleContent = text;
                reasoningContent = thinking;
                chatDeltaCoalescer.setText(text);
                chatDeltaCoalescer.setReasoning(thinking);
            };
            const onChatAbortFlush = (): void => { chatDeltaCoalescer.flush(); };
            currentAbortController.signal.addEventListener('abort', onChatAbortFlush, { once: true });
            // One start time, so every ending reports the same duration.
            const turnStartedAt = Date.now();
            let toolTurn: ToolTurnOutcome | null = null;
            let responseText = '';
            try {
                if (useBotThread && activeBot) {
                    // Bots are chat only: no desk tools and no `extraContext`.
                    (globalThis as { __sq?: unknown }).__sq = undefined;
                    const quick = await import('../services/providers/GenericAnalysisService');
                    responseText = await quick.streamQuickResponse(
                        provider.config,
                        promptToSend,
                        // Only this bot's own thread.
                        threadForProvider(currentMessages, activeBot.providerId, activeBot.modelId, activeBot.id),
                        activeBot.systemPrompt,
                        currentAbortController.signal,
                        reasoning => {
                            reasoningContent += reasoning;
                            paint(visibleContent, reasoningContent);
                        },
                        delta => {
                            visibleContent += delta;
                            paint(visibleContent, reasoningContent);
                        },
                        options?.reasoningEffort,
                        () => {
                            visibleContent = '';
                            paint(visibleContent, reasoningContent);
                        },
                    );
                } else {
                    // The same tool executor as the Chart AI dock, writing to this message.
                    const [{ runChatSurfaceTurn }, { shouldRequireTools }] = await Promise.all([import('../services/trade/chatSurfaceTurn'), import('../services/trade/chatSurface/grounding')]);
                    toolTurn = await runChatSurfaceTurn({
                        ...(planThisTurn ? { planMode: true } : {}),
                        config: provider.config,
                        history: currentMessages,
                        prompt: promptToSend,
                        // Summary of the older turns that no longer fit.
                        threadSummary: activeConversation?.threadSummary,
                        memoryEnabled: runMemoryEnabled,
                        strategiesEnabled: isStrategiesEnabled !== false,
                        extraContext,
                        memoryRecipe: memoryRecipeFootprint,
                        image: dataURLs[0],
                        symbol: finalSymbol ?? options?.symbol ?? null,
                        interval: options?.interval,
                        trades: loggedTrades,
                        effort: options?.reasoningEffort,
                        requireTools: shouldRequireTools(promptToSend, options?.fullAnalysis === true),
                        // Sent apart from `requireTools`, so the notice can tell a pressed
                        // button from a detected market question.
                        fullAnalysis: options?.fullAnalysis === true,
                        // Lets the learning pass record where a lesson came from.
                        sessionId: requestConversationId ?? undefined,
                        signal: currentAbortController.signal,
                        startedAt: turnStartedAt,
                        patch: fn => {
                            chatDeltaCoalescer.flush();
                            updateMessages(
                                prev => prev.map(m => (m.id === streamingMessageId ? fn(m) : m)),
                                requestConversationId,
                            );
                        },
                        paint,
                    });
                    responseText = toolTurn.text;
                }
            } finally {
                currentAbortController.signal.removeEventListener('abort', onChatAbortFlush);
                chatDeltaCoalescer.flush();
            }
            if (!isCurrentRequest()) assertCurrentRequest();
            // Reasoning goes to the Thinking row. A tool turn has already split it.
            const casualSplit = toolTurn
                ? { output: toolTurn.text, thinking: toolTurn.reasoning }
                : splitThinkingFromOutput(reasoningContent, responseText);
            // Strip DM markers before the first saved update. The mailbox gets the raw
            // text below.
            const casualClean = parseDmMarkers(casualSplit.output).clean.trim();
            // Flush before settling. A late flush would mark the finished message as
            // streaming again.
            throttledCasualStream.flush();
            updateMessages(prev => prev.map(m => m.id === streamingMessageId ? {
                ...m,
                // Stop keeps the partial answer on screen.
                text: toolTurn?.interrupted ? (m.text || casualClean) : casualClean,
                isStreaming: false,
                modelsUsed: { [provider.config.id]: provider.model },
                thoughtProcesses: casualSplit.thinking ? { [provider.config.id]: casualSplit.thinking } : undefined,
                ...(toolTurn && !toolTurn.interrupted ? {
                    runStats: {
                        runId: `desk-${streamingMessageId}`,
                        startedAt: new Date(turnStartedAt).toISOString(),
                        finishedAt: new Date(turnStartedAt + toolTurn.workedMs).toISOString(),
                        durationMs: toolTurn.workedMs,
                        // The tier actually sent, as reported by the executor.
                        effort: toolTurn.effort,
                        promptTokens: toolTurn.usage.promptTokens,
                        completionTokens: toolTurn.usage.completionTokens,
                        analystCount: 1,
                        costUsd: estimateCostUsd(toolTurn.usage, provider.config),
                        memoryRecipe: memoryRecipeFootprint,
                    },
                } : {}),
                // Kept in the transcript, because a toast disappears.
                ...(toolTurn?.notice ? {
                    liveToolEvents: {
                        ...m.liveToolEvents,
                        desk: [m.liveToolEvents?.desk, toolTurn.notice].filter(Boolean).join('\n'),
                    },
                } : {}),
                // What was actually sent, so the row can explain a missing trace.
                ...(toolTurn?.wireAudit?.length ? { wireAudit: toolTurn.wireAudit } : {}),
            } : m), requestConversationId);
            // Notify only for a requested full analysis that was not stopped.
            if (options?.fullAnalysis === true && toolTurn && !toolTurn.interrupted) {
                void notify(
                    'Analysis complete',
                    `${provider.config.name} · ${provider.model} answered in `
                        + `${(toolTurn.workedMs / 1000).toFixed(1)}s — open the app to read it.`,
                    { tag: streamingMessageId },
                );
            }
            // The mailbox delivers the DMs. It must never break the reply.
            if (useBotThread && activeBot && onBotReply) {
                try { onBotReply(streamingMessageId, casualSplit.output || responseText); } catch { /* mailbox must never break the reply */ }
            }
            return { ok: true };
        } catch (error: unknown) {
            // Read this run's own signal. `isCurrentRequest()` is also false after a
            // newer run takes over, which would hide a real error as a cancel.
            const cancelled = currentAbortController.signal.aborted;
            // Flush before settling, as on the success path.
            throttledCasualStream.flush();
            updateRequestMessages(prev => mapRunFailureMessages(prev, { casualMessageId, cancelled }));

            // The trader stopped it: no error bubble and no retry.
            if (cancelled) return { ok: true, unanswered: true };

            const failureKind = classifyRunFailure(error);
            // Check rate limits first: a quota error can also carry status 429.
            if (failureKind === 'rate-limit') {
                // See `rateLimitEpochRef`.
                const epoch = rateLimitEpochRef.current + 1;
                rateLimitEpochRef.current = epoch;
                setIsRateLimited(true);
                window.setTimeout(() => {
                    if (rateLimitEpochRef.current === epoch) setIsRateLimited(false);
                }, RATE_LIMIT_COOLDOWN_MS);
                return { ok: false };
            }

            if (failureKind === 'quota') {
                const flaggedModel = resolveQuotaFlaggedModel(error, providerConfigs, enabledProviders);
                updateRequestMessages(prev => [...prev, { id: `err-${Date.now()}`, role: MessageRole.SYSTEM, createdAt: new Date().toISOString(), text: `Model "${flaggedModel || 'an enabled AI'}" has exceeded its usage quota.` }]);
                return { ok: false };
            }

            // Queue an offline send and replay it on reconnect. The username is passed
            // here so the item is stamped with the right profile.
            if (typeof navigator !== 'undefined' && !navigator.onLine) {
                try {
                    await offlineQueue.add({ type: 'analysis', username: getActiveUsername(), payload: { prompt: effectiveInput, images: imagesToUse.map(img => img.dataURL) } });
                    updateRequestMessages(prev => [...prev, { id: `err-${Date.now()}`, role: MessageRole.SYSTEM, createdAt: new Date().toISOString(), text: "You're offline — this analysis was queued and will run automatically when you're back online." }]);
                    // Queued as a new item, so this attempt is finished.
                    return { ok: true, unanswered: true };
                } catch (queueErr) {
                    console.warn('[Pipeline] Failed to queue offline request:', queueErr);
                }
            }

            // Never show a key or an unbounded SDK error.
            const safeMessage = sanitizeFallbackErrorMessage(error instanceof Error ? error.message : "An unknown error occurred.");
            // `retryOf` lets the bubble resend the same prompt and charts. The row
            // renders `error`; `text` repeats it for the export.
            updateRequestMessages(prev => [...prev, { id: `err-${Date.now()}`, role: MessageRole.SYSTEM, createdAt: new Date().toISOString(), text: safeMessage, error: safeMessage, retryOf: { userMessageId: userMessage.id }, modelsUsed: casualErrorAttribution }]);

            return { ok: false };
        } finally {
            // Release only this run. A newer run in the conversation owns its own state.
            if (runsRef.current.get(requestRunKey)?.controller === currentAbortController) {
                const run = runsRef.current.get(requestRunKey);
                if (run) run.inFlight = false;
                runsRef.current.delete(requestRunKey);
                if (run?.conversationId) endConversationRunOwned(run.conversationId, currentAbortController);
                // A cancel during the fetch skips the normal reset.
                setIsHybridLoading(false);
                setLoadingFor(requestConversationId, null);
                syncProgressFlag();
            }
        // Queued messages are sent by the drain effect, which has a fresh closure.
        }
    }, [loadingMessage, finalTradeSummary, activeFrameworks, isRateLimited, providerConfigs, isDeepAnalysis, selectedOcrModel, updateMessages, moderatorConfig, moderatorModel, memoryConfig, activeConversationId, activeConversation, isAnalysisInProgress, globalMemory, isGlobalMemoryEnabled, customInstructions, isHybridIntelligenceEnabled, selectedChatModel, loggedTrades, tradeSummaries, isStrategiesEnabled, confirmDialog, toast, setLoadingFor, setSteeringFor, steeringFor, syncProgressFlag]);

    // ─── Cancel Analysis ───────────────────────────────────────────────────
    /**
     * Stop a run: the given conversation's, or the one on screen. Other
     * conversations keep running, except runs of another trader, which always stop.
     */
    const handleCancelAnalysis = (conversationId?: string): void => {
        if (conversationId !== undefined) {
            cancelRunAt(runKeyFor(conversationId));
            return;
        }
        cancelRunAt(runKeyFor(activeConversationIdRef.current));
        const currentUser = getActiveUsername();
        for (const [key, run] of [...runsRef.current]) {
            if (run.owner !== currentUser) cancelRunAt(key);
        }
    };

    /** After a profile switch, stop the previous trader's runs. Runs on every render
     *  because the active username is not React state. */
    useEffect(() => {
        const currentUser = getActiveUsername();
        for (const [key, run] of [...runsRef.current]) {
            if (run.owner !== currentUser) cancelRunAt(key);
        }
    });

    // ─── Chat Management ───────────────────────────────────────────────────
    const handleClearChat = async (conversationId?: string) => {
        const ok = confirmDialog
            ? await confirmDialog({ title: 'Clear chat?', message: 'Clear current chat messages?', destructive: true })
            : confirm('Clear current chat messages?');
        // With an id, clears that conversation without opening it.
        if (ok) updateMessages(() => [], conversationId ?? null);
    };

    const handleDeleteMessages = async (ids: string[]) => {
        const prevMessages = messagesRef.current;
        const ok = confirmDialog
            ? await confirmDialog({
                title: 'Delete messages?',
                message: `Delete ${ids.length} messages?`,
                destructive: true,
                undoGraceMs: 5000,
                onUndo: () => {
                    updateMessages(() => [...prevMessages]);
                    toast.success?.('Messages restored');
                },
            })
            : confirm(`Delete ${ids.length} messages?`);
        if (ok) updateMessages(prev => prev.filter(m => !ids.includes(m.id)));
    };

    // ─── Queued messages ───────────────────────────────────────────────────
    // When a run ends for any reason, the messages parked in its conversation are
    // sent as one turn. A trader can therefore type a correction and press Stop.
    drainSendRef.current = handleSendMessage;
    /** Conversations that had a live run, so the effect knows whose queue to send. */
    const wasRunActiveRef = useRef<Set<string>>(new Set());
    useEffect(() => {
        const key = runKeyFor(activeConversationId);
        const live = runsRef.current.get(key)?.inFlight === true;
        if (live) {
            wasRunActiveRef.current.add(key);
            return;
        }
        if (!wasRunActiveRef.current.has(key)) return;
        wasRunActiveRef.current.delete(key);
        const queuedDrain = steeringRef.current.get(key) ?? [];
        if (queuedDrain.length === 0) return;
        steeringRef.current.set(key, []);
        setSteeringFor(activeConversationId, []);
        void drainSendRef.current?.(queuedDrain.join('\n'));
    }, [activeConversationId, isAnalysisInProgress]);

    useEffect(() => {
        const onUndoCompact = (ev: Event): void => {
            const detail = (ev as CustomEvent<{ targetId?: string; messages?: Message[] }>).detail;
            if (!detail || !Array.isArray(detail.messages)) return;
            const targetId = detail.targetId || activeConversationIdRef.current;
            if (!targetId) return;
            updateMessages(() => detail.messages!, targetId);
        };
        window.addEventListener('august:undo-compact', onUndoCompact);
        return () => window.removeEventListener('august:undo-compact', onUndoCompact);
    }, [updateMessages]);

    return {
        // State
        input, setInput,
        images, setImages,
        loadingMessage, setLoadingMessage,
        currentVisionData, setCurrentVisionData,
        isDeepAnalysis, setIsDeepAnalysis,

        // Handlers
        handleSendMessage,
        handleCancelAnalysis,
        handleClearChat,
        handleDeleteMessages,
        getActiveCustomInstructions,
        steeringNotes,
        handleRemoveSteeringNote: (index: number) => {
            const key = runKeyFor(activeConversationIdRef.current);
            const queue = steeringRef.current.get(key) ?? [];
            const next = queue.filter((_, i) => i !== index);
            steeringRef.current.set(key, next);
            setSteeringFor(activeConversationIdRef.current, next);
        },
        // Steer or stop one seat during a debate.
        handleSteerSeat: (seatName: string, note: string) => {
            seatSteeringRef.current[seatName] = note;
            toast.success?.(`Queued for ${seatName}`, 'Applied at that seat\'s next turn.');
        },
        handleStopSeat: (seatName: string) => {
            stoppedSeatsRef.current.add(seatName);
            toast.success?.(`${seatName} stopped`, 'The debate continues without them at the next round.');
        },
    };
}
