import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { ConfirmOptions } from '../components/shared/ConfirmDialog';
import { syncPatternMemory } from '../services/learning/notebook/patternMemoryNote';
import * as MemoryService from '../services/learning/MemoryService';
import { generateFinalSummary } from '../services/providers/GenericAnalysisService';
import { OutcomeAutopilotService } from '../services/ui/OutcomeAutopilotService';
import { recordIntentionalTradeCount } from '../services/validation/DataIntegrityService';
import type { LoggedTrade, TradeOutcome, TradeSummary } from '../types';
import type { ProviderConfig } from '../types/provider';
import { devLog } from '../utils/devLog';
import { sanitizeErrorText } from '../utils/runStatus';
import { withCorrectedOutcome } from '../utils/tradeCorrection';
import { insightTextForTrade } from '../utils/tradeInsightBrief';
import { MAX_TRADE_SUMMARIES } from './useRecentInsights';

interface UseTradeJournalActionsArgs {
    loggedTrades: LoggedTrade[];
    setLoggedTrades: Dispatch<SetStateAction<LoggedTrade[]>>;
    tradeSummaries: TradeSummary[];
    setTradeSummaries: Dispatch<SetStateAction<TradeSummary[]>>;
    finalTradeSummary: string | null;
    setFinalTradeSummary: Dispatch<SetStateAction<string | null>>;
    activeUsernameRef: MutableRefObject<string | null>;
    confirmDialog: (opts: ConfirmOptions) => Promise<boolean>;
    toast: {
        success: (title: string, message?: string) => void;
        error?: (title: string, message?: string) => void;
        info?: (title: string, message?: string) => void;
    };
    /** Runs the AI review again, a little later. */
    handleJournalAutoRefresh: () => void;
    /** Set here, because the refresh above is created before this hook. */
    regenerateFinalSummaryRef: MutableRefObject<() => void>;
    isSummaryInProgress: boolean;
    setIsSummaryInProgress: Dispatch<SetStateAction<boolean>>;
    memoryConfig: ProviderConfig | null;
    moderatorConfig: ProviderConfig;
    readyProviders: ProviderConfig[];
    /** Written by code and not by a model. */
    useAlgorithmicInsights: boolean;
    summaryCharLimit: number;
}

export interface UseTradeJournalActionsResult {
    handleDeleteTrades: (ids: string[]) => void;
    /** Undoes a delete. */
    handleRestoreTrades: (restored: LoggedTrade[]) => void;
    handleClearAllTrades: () => Promise<void>;
    handleManualInsightsUpdate: (ids: string[]) => Promise<void>;
    handleUpdateTradeOutcome: (id: string, outcome: TradeOutcome) => void;
    handleUpdateTradePnL: (id: string, pnl: { pnlAmount?: number; pnlPercent?: number }) => void;
    handleUpdateTradeEntry: (id: string, entry: number) => void;
    handleRegenerateFinalSummary: () => Promise<void>;
}

/**
 * Changes to the journal: delete and restore trades, correct them, and write their insights and the AI review. The review is
 * made from the trades, so it runs again after they change.
 */
export const useTradeJournalActions = (args: UseTradeJournalActionsArgs): UseTradeJournalActionsResult => {
    const {
        loggedTrades, setLoggedTrades, tradeSummaries, setTradeSummaries, finalTradeSummary, setFinalTradeSummary,
        activeUsernameRef, confirmDialog, toast, handleJournalAutoRefresh, regenerateFinalSummaryRef,
        isSummaryInProgress, setIsSummaryInProgress, memoryConfig, moderatorConfig, readyProviders,
        useAlgorithmicInsights, summaryCharLimit,
    } = args;
    const currentUser = (): string => activeUsernameRef.current || 'default';

    /** Null clears it. The trader hears about a failure, because the notebook would go on describing deleted trades. */
    const writePatternMemory = (review: string | null, trades?: LoggedTrade[]): void => {
        syncPatternMemory(review, currentUser(), trades).catch((err: unknown) => {
            console.error('[TraderNotebook] pattern-memory.md sync failed:', err);
            toast.error?.(
                'Pattern memory not updated',
                `The notebook's pattern memory could not be written, so it may still describe trades that no longer exist. ${sanitizeErrorText(err)}`.trim(),
            );
        });
    };

    const handleDeleteTrades = (ids: string[]) => {
        const idSet = new Set(ids);
        const deleted = loggedTrades.filter(t => idSet.has(t.id));
        const nextTrades = loggedTrades.filter(t => !idSet.has(t.id));
        setLoggedTrades(nextTrades);
        setTradeSummaries(tradeSummaries.filter(s => !idSet.has(s.id)));
        if (nextTrades.length === 0) {
            setFinalTradeSummary(null);
            writePatternMemory(null);
        } else if (deleted.length > 0) {
            handleJournalAutoRefresh();
        }
        // The saved count finds rows that got lost, so it moves only when rows were really deleted.
        if (deleted.length > 0) void recordIntentionalTradeCount(currentUser(), nextTrades.length);
        // Otherwise the result of a deleted trade would be found and logged again.
        deleted.forEach(t => OutcomeAutopilotService.unregister(t.id));
    };

    const handleRestoreTrades = (restored: LoggedTrade[]): void => {
        const existingIds = new Set(loggedTrades.map(t => t.id));
        const missing = (restored || []).filter(t => !existingIds.has(t.id));
        if (missing.length === 0) return;
        const nextTrades = [...loggedTrades, ...missing].sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
        setLoggedTrades(nextTrades);
        void recordIntentionalTradeCount(currentUser(), nextTrades.length);
        handleJournalAutoRefresh();
    };

    const handleClearAllTrades = async () => {
        const prevTrades = loggedTrades;
        const prevSummaries = tradeSummaries;
        const prevFinalSummary = finalTradeSummary;
        const username = currentUser();
        let restored = false;
        const ok = await confirmDialog({
            title: 'Delete all trade history?',
            message: `This will remove ${loggedTrades.length} logged trade(s) and their insights. You can undo this for 5 seconds.`,
            confirmLabel: 'Delete All',
            destructive: true,
            onUndo: () => {
                restored = true;
                setLoggedTrades(prevTrades);
                setTradeSummaries(prevSummaries);
                setFinalTradeSummary(prevFinalSummary);
                if (prevTrades.length > 0) void recordIntentionalTradeCount(username, prevTrades.length);
                toast.success('Trade history restored');
            },
        });
        if (ok) {
            setLoggedTrades([]);
            setTradeSummaries([]);
            setFinalTradeSummary(null);
            if (prevTrades.length > 0) void recordIntentionalTradeCount(username, 0);
            void writePatternMemory(null);
            // Not before the time to undo is over.
            window.setTimeout(() => {
                if (restored || prevTrades.length === 0) return;
                prevTrades.forEach(t => OutcomeAutopilotService.unregister(t.id));
            }, 5500);
        }
    };

    /** Writes the missing insights of the picked trades. */
    const handleManualInsightsUpdate = async (ids: string[]) => {
        const existingIds = new Set(tradeSummaries.map(s => s.id));
        const newTrades = loggedTrades.filter(t => ids.includes(t.id) && !existingIds.has(t.id));
        if (newTrades.length === 0) {
            devLog('[ManualInsights] All selected trades are already in Recent Insights');
            return;
        }
        setIsSummaryInProgress(true);
        try {
            const added: TradeSummary[] = [];
            for (const trade of newTrades) {
                const summaryText = insightTextForTrade(trade)
                    || await MemoryService.summarizeTrade(trade, memoryConfig?.selectedModel || '', memoryConfig || moderatorConfig, useAlgorithmicInsights);
                added.push({ id: trade.id, summaryText, timestamp: new Date().toISOString() });
            }
            setTradeSummaries(prev => {
                // Another insight may have arrived while these were written.
                const prevIds = new Set(prev.map(s => s.id));
                return [...prev, ...added.filter(s => !prevIds.has(s.id))].slice(-MAX_TRADE_SUMMARIES);
            });
            devLog(`[ManualInsights] Processed ${added.length} trades for insights.`);
        } catch (e) {
            console.error('[ManualInsights] Failed to generate summaries:', e);
        } finally {
            setIsSummaryInProgress(false);
            handleJournalAutoRefresh();
        }
    };

    /** The row keeps the result it had before. */
    const handleUpdateTradeOutcome = useCallback((id: string, outcome: TradeOutcome) => {
        const correctedAt = new Date().toISOString();
        setLoggedTrades(prev => prev.map(t => (t.id === id ? withCorrectedOutcome(t, outcome, correctedAt) : t)));
    }, [setLoggedTrades]);

    const handleUpdateTradeEntry = useCallback((id: string, entry: number) => {
        const correctedAt = new Date().toISOString();
        setLoggedTrades(prev => prev.map(t => {
            if (t.id !== id) return t;
            const points = Array.isArray(t.analysis?.entryPoints) && t.analysis.entryPoints.length > 0
                ? t.analysis.entryPoints.map((pt, i) => (i === 0 ? { ...pt, price: String(entry) } : pt))
                : [{ price: String(entry), description: 'corrected from the tape' }];
            return {
                ...t,
                analysis: t.analysis ? { ...t.analysis, entryPoints: points } : t.analysis,
                correctedAt,
                resolutionSource: 'correction' as const,
            };
        }));
    }, [setLoggedTrades]);

    const handleUpdateTradePnL = useCallback((id: string, pnl: { pnlAmount?: number; pnlPercent?: number }) => {
        setLoggedTrades(prev => prev.map(t => t.id === id ? { ...t, ...pnl } : t));
    }, [setLoggedTrades]);

    const handleRegenerateFinalSummary = async () => {
        // The button and the automatic refresh both end here, and one run is enough.
        if (isSummaryInProgress) return;
        setIsSummaryInProgress(true);
        try {
            if (loggedTrades.length === 0) {
                setFinalTradeSummary(null);
                toast.info?.('Nothing to synthesize yet', 'Log a closed trade first — pattern memory is written from the journal.');
                writePatternMemory(null);
                return;
            }
            const config = memoryConfig || readyProviders[0];
            const summary = config ? await generateFinalSummary(config, tradeSummaries, summaryCharLimit) : '';
            setFinalTradeSummary(summary);
            writePatternMemory(summary || null, loggedTrades);
        } catch (e) {
            console.error('Summary regeneration failed', e);
        } finally {
            setIsSummaryInProgress(false);
        }
    };
    regenerateFinalSummaryRef.current = () => { void handleRegenerateFinalSummary(); };

    return {
        handleDeleteTrades,
        handleRestoreTrades,
        handleClearAllTrades,
        handleManualInsightsUpdate,
        handleUpdateTradeOutcome,
        handleUpdateTradePnL,
        handleUpdateTradeEntry,
        handleRegenerateFinalSummary,
    };
};
