import { useCallback, useEffect, useRef, useState } from 'react';
import * as dbService from '../services/infrastructure/dbService';
import { initNativeStatusBar } from '../services/infrastructure/NativeStatusBar';
import {
    initModelPerformanceService,
    syncFromTradeLog,
    syncRollingWindowFromTradeLog,
    syncConfidenceCalibrationFromTradeLog,
} from '../services/backtesting/ModelPerformanceService';
import { initPromptOverrides } from '../services/infrastructure/PromptOverrideService';
import { initStrategyDocs } from '../services/infrastructure/StrategyService';
import { initMemoryFiles } from '../services/learning/notebook/loadNotebook';
import { syncPatternMemory } from '../services/learning/notebook/patternMemoryNote';
import { syncProfileMemory } from '../services/learning/notebook/profileNote';
import { hydrateRegimeLedger } from '../services/learning/regimeLedger';
import { runWeeklyReviewIfDue } from '../services/learning/periodReviews/weeklyReview';
import { runMonthlyReportIfDue } from '../services/learning/periodReviews/monthlyReport';
import { setInsightsUser } from '../services/learning/insights/insightStore';
import { migrateInsightPreference, migrateProfileInsights } from '../services/learning/insights/migrateInsights';
import { resolveBootActiveConversation } from '../services/trade/activeConversationPointer';
import GlobalLearningService from '../services/learning/GlobalLearningService';
import { filterTradesBySimulationMode } from '../services/tracking/paperExecution';

import { storageService } from '../services/infrastructure/StorageService';
import { offlineQueue } from '../services/infrastructure/OfflineQueueService';
import { runMigrations, checkDataIntegrity, createStartupBackup, logIntegrityEvent } from '../services/validation/DataIntegrityService';
import { primeChatSessions } from '../services/trade/chatSessions';
import * as chatStore from '../services/trade/chatStore';
import { createNewConversation, LEGACY_LEVERAGE } from '../utils/conversationUtils';
import { recalculateAnalysisMetrics } from '../utils/analysisUtils';
import { settleMessageRow } from '../utils/rowSettlement';
import { getFirstReadyProvider } from '../utils/providerUtils';
import { withTradeSource } from '../utils/tradeSource';
import { DEFAULT_FRAMEWORKS } from '../constants/models';
import { MAX_TRADE_SUMMARIES } from './useRecentInsights';
import type { Conversation, LoggedTrade, CustomInstruction, CustomInstructionsMap, TradeSummary, UserProfile, GlobalMemory, ImageMetadata } from '../types';
import type { AutopilotResolution } from '../services/ui/autopilotResolution';
import type { ProviderConfig } from '../types/provider';
import { devLog } from '../utils/devLog';
import { PriceAlertService } from '../services/ui/PriceAlertService';
import { OutcomeAutopilotService } from '../services/ui/OutcomeAutopilotService';

interface UseUserProfileLoaderArgs {
    handleCancelAnalysis: () => void;

    providerConfigs: ProviderConfig[];

    setConversationHistory: React.Dispatch<React.SetStateAction<Conversation[]>>;
    setActiveConversationId: React.Dispatch<React.SetStateAction<string | null>>;

    setLoggedTrades: React.Dispatch<React.SetStateAction<LoggedTrade[]>>;
    setTradeSummaries: React.Dispatch<React.SetStateAction<TradeSummary[]>>;
    setFinalTradeSummary: React.Dispatch<React.SetStateAction<string | null>>;
    setGlobalMemory: React.Dispatch<React.SetStateAction<GlobalMemory | undefined>>;
    setIsGlobalMemoryEnabled: React.Dispatch<React.SetStateAction<boolean>>;
    setMemoryConfig: React.Dispatch<React.SetStateAction<ProviderConfig | null>>;
    setMemoryModel: React.Dispatch<React.SetStateAction<string>>;

    setActiveFrameworks: React.Dispatch<React.SetStateAction<string[]>>;
    setSummaryCharLimit: React.Dispatch<React.SetStateAction<number>>;
    setSummarizationProvider: React.Dispatch<React.SetStateAction<string>>;
    setSummarizationModel: React.Dispatch<React.SetStateAction<string>>;
    setVisionModel: React.Dispatch<React.SetStateAction<string>>;
    setUseAlgorithmicSummary: React.Dispatch<React.SetStateAction<boolean>>;
    setUseAlgorithmicInsights: React.Dispatch<React.SetStateAction<boolean>>;
    setIsStrategiesEnabled: React.Dispatch<React.SetStateAction<boolean>>;
    setCustomInstructions: React.Dispatch<React.SetStateAction<CustomInstructionsMap>>;
    setIsHybridIntelligenceEnabled: React.Dispatch<React.SetStateAction<boolean>>;
    setAutopilotResolutions: React.Dispatch<React.SetStateAction<Record<string, AutopilotResolution>>>;

    setInput: React.Dispatch<React.SetStateAction<string>>;
    setImages: React.Dispatch<React.SetStateAction<ImageMetadata[]>>;
    setIsLoading: React.Dispatch<React.SetStateAction<boolean>>;

    setActiveUsername: (u: string) => void;
    setExistingUsernames: React.Dispatch<React.SetStateAction<string[]>>;
    setIsUserModalOpen: (open: boolean) => void;
    /** The three tones this hook actually uses, from `useToastActions()`.
     *  `warning` carries the data-loss alert: a title + body pair, because the
     *  title slot renders bold at body size. */
    toast: {
        info: (msg: string) => void;
        error: (title: string, message?: string) => void;
        warning: (title: string, message?: string, durationMs?: number) => void;
    };
    /** Owned by the caller because the autosave hook is constructed BEFORE
     *  this one and must read the same flag. Set true only once a profile's
     *  data has actually loaded; the autosave refuses to write otherwise. */
    profileReadyRef: React.MutableRefObject<boolean>;
}

interface UseUserProfileLoaderResult {
    loadUserData: (username: string) => Promise<void>;
    resetAppState: (usernameToSave?: string | null) => Promise<void>;
    profileReady: boolean;
    profileSelectionStartedRef: React.MutableRefObject<boolean>;
}

export const useUserProfileLoader = (args: UseUserProfileLoaderArgs): UseUserProfileLoaderResult => {
    const {
        handleCancelAnalysis,
        providerConfigs,
        setConversationHistory, setActiveConversationId,
        setLoggedTrades, setTradeSummaries, setFinalTradeSummary,
        setGlobalMemory, setIsGlobalMemoryEnabled, setMemoryConfig, setMemoryModel,
        setActiveFrameworks, setSummaryCharLimit,
        setSummarizationProvider, setSummarizationModel, setVisionModel,
        setUseAlgorithmicSummary, setUseAlgorithmicInsights,
        setIsStrategiesEnabled,
        setCustomInstructions,
        setIsHybridIntelligenceEnabled,
        setAutopilotResolutions,
        setInput, setImages,
        setIsLoading, setActiveUsername, setExistingUsernames, setIsUserModalOpen,
        toast, profileReadyRef,
    } = args;

    const [profileReady, setProfileReady] = useState(false);
    const profileSelectionStartedRef = useRef(false);
    // Goes up with every load. After each `await` a load checks whether it is still the newest. Otherwise it would
    // write one profile's data into another.
    const loadSeqRef = useRef(0);

    /** Everything that a change of profile replaces. All of it is written at once, with no `await` in between. */
    const applyLoadedProfile = useCallback((profile: UserProfile): void => {
        setTradeSummaries((profile.tradeSummaries || []).slice(-MAX_TRADE_SUMMARIES));
        setFinalTradeSummary(profile.finalTradeSummary || null);
        setGlobalMemory(profile.globalMemory);
        setActiveFrameworks(profile.settings?.activeFrameworks || DEFAULT_FRAMEWORKS);
        setSummaryCharLimit(profile.settings?.summaryCharLimit || 4000);

        const firstReadyProvider = getFirstReadyProvider(providerConfigs);
        setSummarizationProvider(profile.settings?.summarizationProvider || firstReadyProvider?.id || '');
        setSummarizationModel(profile.settings?.summarizationModel || firstReadyProvider?.selectedModel || '');
        setVisionModel(profile.settings?.visionModel || '');
        setUseAlgorithmicSummary(profile.settings?.useAlgorithmicSummary ?? false);
        setUseAlgorithmicInsights(profile.settings?.useAlgorithmicInsights ?? false);
        // On, unless the trader turned it off.
        setIsGlobalMemoryEnabled(profile.settings?.isGlobalMemoryEnabled ?? true);
        // On, unless the trader turned it off. Each strategy also has its own switch.
        setIsStrategiesEnabled(profile.settings?.isStrategiesEnabled ?? true);

        // Accuracy mode is gone: its two instruction lists fold into Standard on
        // load so typed rules survive instead of vanishing from the notebook.
        const loadedInstructions = profile.settings?.customInstructions as
            { general?: CustomInstruction[] | string; accuracyOriginal?: CustomInstruction[] | string; accuracyPure?: CustomInstruction[] | string } | undefined;
        const merged: CustomInstructionsMap = { general: [] };
        const absorb = (list: CustomInstruction[] | string | undefined, title: string) => {
            if (!list) return;
            if (typeof list === 'string') {
                if (list.trim()) merged.general.push({ id: 'migrated-' + title, title, content: list, isActive: true });
                return;
            }
            list.forEach(inst => { if (!merged.general.some(g => g.id === inst.id)) merged.general.push(inst); });
        };
        absorb(loadedInstructions?.general, 'Legacy General');
        absorb(loadedInstructions?.accuracyOriginal, 'Legacy Accuracy');
        absorb(loadedInstructions?.accuracyPure, 'Legacy Pure');
        setCustomInstructions(merged);

        setIsHybridIntelligenceEnabled(profile.settings?.isHybridIntelligenceEnabled ?? false);

        const loadedMemoryConfig = providerConfigs.find(p => p.id === profile.settings?.memoryProvider) || null;
        setMemoryConfig(loadedMemoryConfig);
        setMemoryModel(profile.settings?.memoryModel || loadedMemoryConfig?.selectedModel || getFirstReadyProvider(providerConfigs)?.selectedModel || '');
    }, [
        providerConfigs,
        setTradeSummaries, setFinalTradeSummary, setGlobalMemory,
        setActiveFrameworks, setSummaryCharLimit, setSummarizationProvider,
        setSummarizationModel, setVisionModel, setUseAlgorithmicSummary,
        setUseAlgorithmicInsights, setIsGlobalMemoryEnabled, setIsStrategiesEnabled,
        setCustomInstructions,
        setIsHybridIntelligenceEnabled,
 setMemoryConfig, setMemoryModel,
    ]);

    const resetAppState = useCallback(async (usernameToSave?: string | null) => {
        handleCancelAnalysis();
        const newConv = createNewConversation();
        setConversationHistory([newConv]);
        setActiveConversationId(newConv.id);
        setLoggedTrades([]);
        setTradeSummaries([]);
        setFinalTradeSummary(null);
        setGlobalMemory(undefined);
        // The default is on.
        setIsGlobalMemoryEnabled(true);
        setMemoryConfig(null);
        setMemoryModel('');
        setCustomInstructions({ general: [] });
        setIsHybridIntelligenceEnabled(false);
        setActiveFrameworks(DEFAULT_FRAMEWORKS);
        setSummaryCharLimit(4000);
        const firstReady = getFirstReadyProvider(providerConfigs);
        setSummarizationProvider(firstReady?.id || '');
        setSummarizationModel(firstReady?.selectedModel || '');
        setInput('');
        setImages([]);

        if (usernameToSave) {
            await dbService.saveUserProfile(usernameToSave, {
                conversations: [newConv],
                tradeLog: [],
                tradeSummaries: [],
                finalTradeSummary: null,
                globalMemory: undefined,
                settings: {
                    activeFrameworks: DEFAULT_FRAMEWORKS,
                    summaryCharLimit: 4000,
                    summarizationProvider: firstReady?.id || '',
                    summarizationModel: firstReady?.selectedModel || '',
                    visionModel: '',
                    isGlobalMemoryEnabled: false,
                    customInstructions: { general: [] },
                    isHybridIntelligenceEnabled: false,
                    useAlgorithmicSummary: false,
                    useAlgorithmicInsights: false,
                    memoryProvider: '',
                    memoryModel: '',
                },
                lastActiveConversationId: newConv.id,
            });
        }
    }, [
        handleCancelAnalysis, providerConfigs, setActiveConversationId,
        setActiveFrameworks, setConversationHistory,
        setCustomInstructions, setFinalTradeSummary,
        setGlobalMemory, setImages, setInput,
        setIsGlobalMemoryEnabled, setIsHybridIntelligenceEnabled,
        setLoggedTrades, setMemoryConfig,
        setMemoryModel, setSummarizationModel,
        setSummarizationProvider, setSummaryCharLimit, setTradeSummaries,
    ]);

    const loadUserData = useCallback(async (username: string): Promise<void> => {
        const seq = ++loadSeqRef.current;
        const isStale = (): boolean => loadSeqRef.current !== seq;

        handleCancelAnalysis();
        setIsLoading(true);
        // No profile may be saved while another is loading, or its data would end up under the wrong name. Set again
        // once the data and the name belong together.
        profileReadyRef.current = false;

        // These run for the whole app and must stop working for the old profile. `watchService` and `levelWatchService`
        // do that themselves.
        const { resetTracker } = await import('../services/tracking/trackerService');
        OutcomeAutopilotService.reset();
        resetTracker();
        PriceAlertService.reset();
        offlineQueue.setActiveUser(username);

        setAutopilotResolutions({});

        try {
            await dbService.initDatabase();
            await initNativeStatusBar();
            await initModelPerformanceService();
            // The next three each write data for one profile that the whole app shares, so the check runs before and
            // between them.
            if (isStale()) return;
            await initPromptOverrides(username);
            if (isStale()) return;
            await initStrategyDocs(username);
            if (isStale()) return;
            await initMemoryFiles(username);
            void import('../services/learning/sharedMemory/readMemories').then(async m => {
                await m.readGlobalMemories(); // prompts read the copy this keeps
                await m.syncExtMemoriesToActiveNotebook(username);
            }).catch(() => {});
            if (isStale()) return;

            // Moves old facts into the notebook, before anything reads them. The old copy stays until all of them are
            // saved.
            const { migrateProfileMemoryToFacts } = await import('../services/learning/facts/migrateFacts');
            await migrateProfileMemoryToFacts(username);
            if (isStale()) return;

            const { seedBundledSkills } = await import('../services/learning/bundledSkills');
            await seedBundledSkills(username);
            if (isStale()) return;

            // Reads the memory files that every prompt needs, and then takes over the old notebook. Nothing old is
            // deleted.
            const {
                migrateLegacyNotebookToCuratedMemory,
            } = await import('../services/learning/curatedMemory/migrateNotebookMemory');
            const { primeCuratedMemorySnapshot } = await import('../services/learning/curatedMemory/promptSnapshot');
            // Runs next to the reads below. The order inside stays: first the files, then the old notebook.
            const curatedReady = (async () => {
                await primeCuratedMemorySnapshot(username);
                if (isStale()) return;
                await migrateLegacyNotebookToCuratedMemory(username);
            })();
            // Skills by the agent that weren't used for 14 days are marked, and after 30 days archived. Both can be
            // undone.
            const { primeSkillMetaCache } = await import('../services/learning/skills/skillStatus');
            const { runSkillCurator } = await import('../services/learning/skills/skillTrust');
            await primeSkillMetaCache(username);
            if (isStale()) return;
            // The name must be passed, because the active user is still the old one here.
            void runSkillCurator({ username }).catch(() => { /* best-effort */ });

            // Captured, not fired: the regime ledger's cache is read by the
            // settlement path's regime resolution, so it must be hydrated
            // before anything asks it a question.
            void hydrateRegimeLedger(username)
                .catch(() => { /* ledger is best-effort */ });

            // Monitoring/autopilot singletons take the INCOMING username
            // explicitly (the `last_active_user` marker still points at the
            // outgoing profile until this load's tail commits it).
            if (isStale()) return;
            await PriceAlertService.init(username);
            if (isStale()) return;
            await OutcomeAutopilotService.init(username);
            if (isStale()) return;
            const { initTracker } = await import('../services/tracking/trackerService');
            await initTracker(username);
            if (isStale()) return;
            // The background work. Imported here so the app starts without loading it.
            await import('../services/trade/autonomySettings').then(m => m.initAutonomy(username));
            await import('../services/trade/autonomyEngine').then(m => m.ensureBackgroundLoops());
            if (isStale()) return;
            await migrateInsightPreference();
            if (isStale()) return;
            await GlobalLearningService.setActiveUser(username);
            if (isStale()) return;
            setInsightsUser(username);
            if (isStale()) return;

            // Must run before the profile is shown, or the old fields would be saved again. When it fails, the next
            // start tries again.
            await migrateProfileInsights(username);
            if (isStale()) return;

            const profile = await dbService.getUserProfile(username);
            if (isStale()) return;
            // Removes an old setting that nothing reads.
            if (profile?.settings && 'isEnsembleEnabled' in profile.settings) {
                delete (profile.settings as Record<string, unknown>).isEnsembleEnabled;
                await dbService.saveUserProfile(username, profile);
            }
            if (profile) {
                try {
                    await syncProfileMemory(profile, username);
                    await syncPatternMemory(profile.finalTradeSummary, username, profile.tradeLog || []);
                } catch (e) {
                    console.warn('[TraderNotebook] Initial sync failed:', e);
                }
                if (isStale()) return;

                const correctedConvs = (profile.conversations || []).map(conv => {
                    const leverage = conv.leverage || LEGACY_LEVERAGE;
                    const correctedMessages = (conv.messages || []).map(msg => {
                        const next = msg.analysis
                            ? { ...msg, analysis: recalculateAnalysisMetrics(msg.analysis, leverage) }
                            : msg;
                        // The run ended with the app, so the message must not look as if it were still being written.
                        return next.isStreaming ? settleMessageRow(next, 'interrupted') : next;
                    });
                    return { ...conv, leverage, messages: correctedMessages };
                });

                const convs = correctedConvs.length > 0 ? correctedConvs : [createNewConversation()];
                setConversationHistory(convs);

                const loadedTrades = (profile.tradeLog || []).map(t => withTradeSource({ ...t, leverage: t.leverage || LEGACY_LEVERAGE }));
                setLoggedTrades(loadedTrades);
                // Links the saved cards to their data, so that decided ones look decided.
                try {
                    const { hydrateCardsFromMessages } = await import('../services/trade/cardHydration');
                    hydrateCardsFromMessages(convs.flatMap(c => c.messages), loadedTrades, {
                        hybridIntelligenceEnabled: (profile?.settings as { isHybridIntelligenceEnabled?: boolean } | undefined)?.isHybridIntelligenceEnabled,
                    });
                } catch { /* The cards then stay as they were saved. */ }

                void runWeeklyReviewIfDue(username, loadedTrades).then(res => {
                    if (res) devLog('[WeeklyReview] digest generated:', res.impulse.slice(0, 80));
                }).catch(e => {
                    console.warn('[WeeklyReview] boot pass failed:', e instanceof Error ? e.message : e);
                });

                void runMonthlyReportIfDue(username, loadedTrades).then(res => {
                    if (res) devLog('[MonthlyReport] card generated for period ending', res.generatedAt.slice(0, 10));
                }).catch(e => {
                    console.warn('[MonthlyReport] boot pass failed:', e instanceof Error ? e.message : e);
                });

                // The regular cleanup of the memories.
                void import('../services/learning/memoryHygiene')
                    .then(m => m.runMemoryHygieneIfDue(username))
                    .catch(e => {
                        console.warn('[MemoryHygiene] boot pass failed:', e instanceof Error ? e.message : e);
                    });

                applyLoadedProfile(profile);

                if (profile.learningRules && (profile.learningRules.rules?.length ?? 0) > 0) {
                    const localRules = storageService.loadLearningRules();
                    if ((localRules.rules?.length ?? 0) === 0) {
                        storageService.saveLearningRules({
                            rules: profile.learningRules.rules,
                            lastUpdated: profile.learningRules.lastUpdated,
                            version: 2,
                        });
                    }
                }

                const tradeLogData = (profile.tradeLog || []).map(t => withTradeSource({ ...t, leverage: t.leverage || LEGACY_LEVERAGE }));
                // Paper rows are simulated experiments, not live accuracy evidence.
                // One filter at the boot boundary keeps every live model bucket
                // (weights, rolling window, confidence calibration) real-only.
                const liveTradeLog = filterTradesBySimulationMode(tradeLogData, 'real');
                syncFromTradeLog(liveTradeLog);
                syncRollingWindowFromTradeLog(liveTradeLog);
                // The confidence buckets are counters with no entry log, so a
                // re-settled trade never un-counted; rebuild them from the same
                // rows (legacy-only providers are preserved, not dropped).
                syncConfidenceCalibrationFromTradeLog(liveTradeLog);

                // The profile's own pointer goes first. The older one of the chat is read only when that one leads
                // nowhere.
                const resolvedActive = resolveBootActiveConversation(
                    profile.lastActiveConversationId,
                    convs.map(c => c.id),
                    username,
                );
                const lastActive = (resolvedActive.conversationId
                    ? convs.find(c => c.id === resolvedActive.conversationId)
                    : undefined) || convs[0];
                setActiveConversationId(lastActive.id);

                // Upkeep that nothing on screen waits for.
                void (async () => {
                    try {
                        await runMigrations(username);
                        if (isStale()) return;
                        const tradeCount = (profile.tradeLog || []).length;
                        createStartupBackup(username).catch(err =>
                            console.warn('[DataIntegrity] Startup backup failed:', err)
                        );
                        void import('../services/infrastructure/BackupService').then(m => m.startAutoBackup(username));
                        const integrityCheck = await checkDataIntegrity(username, tradeCount);
                        if (isStale() || !integrityCheck.valid || !integrityCheck.tradeCountChanged || !integrityCheck.newLossAlert) return;
                    logIntegrityEvent('DATA_LOSS_DETECTED', integrityCheck);
                    // The title is bold, so the details go into the text. The same loss is reported only once.
                    const counts = `Your trade log has fewer trades than before (${integrityCheck.previousTradeCount} → ${integrityCheck.currentTradeCount}).`;
                    toast.warning('Data issue detected', integrityCheck.recoveryBackup
                        ? `${counts} A backup with ${integrityCheck.recoveryBackup.tradeCount} trades from ${new Date(integrityCheck.recoveryBackup.timestamp).toLocaleString()} is available — open Settings → Data to restore it.`
                        : `${counts} No backup holds more trades, so export your data regularly to prevent future loss.`, 15_000);
                    } catch (e) {
                        console.warn('[Boot] deferred maintenance failed:', e);
                    }
                })();
            } else {
                await resetAppState(username);
            }

            if (isStale()) return;
            await primeChatSessions(username);
            // The frozen system prefix must see this profile's snapshot on
            // the FIRST send. It was read in parallel with everything above;
            // joining it here keeps correctness without a serial boot.
            await curatedReady;
            if (isStale()) return;
            setActiveUsername(username);
            sessionStorage.setItem('activeUsername', username);
            localStorage.setItem('last_active_user', username);
            chatStore.resetForUserSwitch();
            profileSelectionStartedRef.current = true;
            setIsUserModalOpen(false);
            setIsLoading(false);
            setProfileReady(true);
            profileReadyRef.current = true;
        } catch (error) {
            console.error('App: failed to load user data', error);
            // The newer load decides what is shown.
            if (isStale()) return;
            // The profile wasn't loaded, so the app still holds the old one's data. Changing the name now would save
            // that data under the wrong profile.
            setIsLoading(false);
            setIsUserModalOpen(false);
            setProfileReady(false);
            profileReadyRef.current = false;
            toast.error(
                'Could not load that profile',
                `${username} was not opened because its data failed to load, so nothing was overwritten. `
                + 'Your previous session is unchanged — try again, or restore from a backup in Settings → Data.',
            );        }
    }, [
        // Brings its own setters along.
        applyLoadedProfile,
        handleCancelAnalysis,
        resetAppState, setActiveConversationId, setActiveUsername,
        setAutopilotResolutions, setConversationHistory, setIsLoading,
        setIsUserModalOpen, setLoggedTrades, toast, profileReadyRef,
    ]);

    // Runs once at the start. The function changes with some settings, and a second run would reload the profile and
    // lose unsaved work.
    const loadUserDataRef = useRef(loadUserData);
    loadUserDataRef.current = loadUserData;

    useEffect(() => {
        let isMounted = true;
        const openWorkspaceIfNeeded = async (): Promise<void> => {
            try {
                const users = await dbService.getAllUsernames();
                if (!isMounted) return;
                setExistingUsernames(users);
                // Resume the active/last user; show the chooser on first run or deleted profile.
                const remembered = sessionStorage.getItem('activeUsername')
                    || localStorage.getItem('last_active_user');
                if (remembered && users.includes(remembered)) {
                    void loadUserDataRef.current(remembered);
                } else if (!profileSelectionStartedRef.current) {
                    setIsUserModalOpen(true);
                }
            } catch (error) {
                console.error('App: initialization failed', error);
                if (!isMounted) return;
                if (!profileSelectionStartedRef.current) setIsUserModalOpen(true);
            }
        };
        void openWorkspaceIfNeeded();
        const onSwitch = (ev: Event): void => {
            const u = (ev as CustomEvent<{ username?: string }>).detail?.username;
            if (typeof u === 'string' && u.trim()) void loadUserDataRef.current(u.trim());
        };
        window.addEventListener('august:switch-profile', onSwitch);
        return () => { isMounted = false; window.removeEventListener('august:switch-profile', onSwitch); };
    }, [setExistingUsernames, setIsUserModalOpen]);

    return {
        loadUserData,
        resetAppState,
        profileReady,
        profileSelectionStartedRef,
    };
};
