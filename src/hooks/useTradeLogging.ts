/**
 * The trade log. Every way to log a trade ends here: the trader's own result, a result August detected, and the position
 * tracker's.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { HybridDataPacket } from '../services/analysis/HybridIntelligenceService';
import type { SLOptimizationData } from '../services/backtesting/StopLossOptimizerService';
import {
    buildEntryNotHitRow, buildPendingRow, buildSettledRow, type JournalRowContext, type SettlementFeedback,
} from '../services/tracking/journalRow';
import { mergePendingJournalRow, trackedPositionFromJournalTrade } from '../services/tracking/journalTracking';
import { creditModels, recordConfidenceOutcome, reviewClosedTrade } from '../services/tracking/settlementLearning';
import * as chatStore from '../services/trade/chatStore';
import { TradeOutcome, type LoggedTrade, type Message } from '../types';
import type { ProviderConfig } from '../types/provider';
import { getActiveUsername } from '../utils/activeUser';
import { defaultLeverage } from '../utils/conversationUtils';
import { appendWatchEpisode } from '../utils/watchList';
import { useJournalBridge } from './useJournalBridge';
import { useOutcomeCapture } from './useOutcomeCapture';
import { useRecentInsights } from './useRecentInsights';

interface UseTradeLoggingParams {
    /** A ref, because the messages change with every streamed word and would rebuild every handler. */
    messagesRef: { current: Message[] };
    updateMessages: (updater: (prev: Message[]) => Message[], conversationId?: string) => void;
    activeConversationLeverage?: number;
    moderatorProviderId: string;
    moderatorModel: string;
    memoryModel: string;
    memoryConfig: ProviderConfig;
    useAlgorithmicInsights: boolean;
    /** A trade and its insight are done, so the AI review can run again. */
    onJournalAutoRefresh?: () => void;
    setIsAutoCaptureBusy: (v: boolean) => void;
    setIsHybridLoading: (v: boolean) => void;
    setIsEntryNotHitCaptureBusy: (v: boolean) => void;
    /** Ask the trader for the result in dollars before a detected result is logged. */
    isAutoCapturing?: boolean;
    setIsInsightGenerating: (v: boolean) => void;
    setCurrentHybridData: (v: HybridDataPacket | null) => void;
    toast: { error: (title: string, msg?: string) => void; success: (title: string, msg?: string) => void };
}

/** Tells the chat that presented the plan how the trade was logged, so its model can follow up on its own call. */
const tellChatTradeLogged = (message: Message, trade: LoggedTrade, leverage: number): void => {
    const { analysis, userPriorCall } = message;
    if (!analysis) return;
    const entry = (analysis.entryPoints || []).map(e => e.price).filter(Boolean).join(' / ') || '—';
    const takeProfits = (analysis.takeProfit || []).map(t => t.price).filter(Boolean);
    const symbol = analysis.coinName || '—';
    const direction = String(analysis.direction || '');
    const simulated = trade.simulated ? ' · Simulated — nothing executed on any exchange' : '';
    const ownCall = userPriorCall ? ` (user-prior: ${userPriorCall.direction} @ ${userPriorCall.confidencePct}%)` : '';
    // The plan's chat entry has the same id as the message. An unknown id falls back to the open chat.
    const sessionId = chatStore.findSessionByEntryId(message.id) || undefined;
    chatStore.addOpenTrade({
        tradeId: trade.id,
        symbol,
        direction,
        entry,
        stopLoss: analysis.stopLoss || '',
        takeProfits,
        openedAt: trade.timestamp,
    }, sessionId);
    chatStore.addChatSystemEntry(
        `[HARNESS] Trade logged: ${symbol} ${direction} @ ${entry}, SL ${analysis.stopLoss || '—'}, TP ${takeProfits.join(' / ') || '—'}, leverage ${leverage}x · ${trade.outcome}${simulated}${ownCall}`,
        sessionId,
    );
};

/** Tells the chat that presented the plan that the trade is closed. */
const tellChatTradeClosed = (tradeId: string, trade: LoggedTrade | undefined, outcome: TradeOutcome, pnlPercent?: number): void => {
    const sessionId = chatStore.findSessionByEntryId(tradeId) ?? undefined;
    if (!sessionId) return;
    chatStore.removeOpenTrade(tradeId, sessionId);
    const direction = trade?.analysis?.direction ? ` ${trade.analysis.direction}` : '';
    const pnl = typeof pnlPercent === 'number' && Number.isFinite(pnlPercent)
        ? ` at ${pnlPercent >= 0 ? '+' : ''}${pnlPercent.toFixed(1)}%`
        : '';
    chatStore.addChatSystemEntry(`[HARNESS] Trade closed: ${trade?.analysis?.coinName || '—'}${direction} ${outcome}${pnl}`, sessionId);
};

export const useTradeLogging = (params: UseTradeLoggingParams) => {
    const {
        messagesRef, updateMessages, activeConversationLeverage, moderatorProviderId, moderatorModel,
        memoryModel, memoryConfig, useAlgorithmicInsights, onJournalAutoRefresh,
        setIsAutoCaptureBusy, setIsHybridLoading, setIsEntryNotHitCaptureBusy,
        isAutoCapturing, setIsInsightGenerating, setCurrentHybridData, toast,
    } = params;

    const [loggedTrades, setLoggedTrades] = useState<LoggedTrade[]>([]);
    /** The rows as they are now. A handler that waited for something still holds the old `loggedTrades`. */
    const loggedTradesRef = useRef<LoggedTrade[]>([]);
    useEffect(() => { loggedTradesRef.current = loggedTrades; }, [loggedTrades]);
    const [finalTradeSummary, setFinalTradeSummary] = useState<string | null>(null);

    const { tradeSummaries, setTradeSummaries, addInsight } = useRecentInsights({
        memoryModel, memoryConfig, useAlgorithmicInsights, setIsInsightGenerating, onJournalAutoRefresh, toast,
    });

    const rowContext = useCallback((): JournalRowContext => ({
        leverage: activeConversationLeverage || defaultLeverage(),
        moderatorProviderId,
        moderatorModel,
    }), [activeConversationLeverage, moderatorProviderId, moderatorModel]);

    const logTradeWithFeedback = useCallback(async (
        message: Message,
        outcome: TradeOutcome.WIN | TradeOutcome.LOSS,
        feedback: SettlementFeedback,
        conversationId?: string,
    ): Promise<void> => {
        const context = rowContext();
        const settled = buildSettledRow(message, outcome, feedback, context);

        // A tracked plan already has a row with an open result, which this one completes. Any other row with the same id
        // means that the trade was logged before. The ref is updated here and not in the effect, or a quick double click
        // would count the trade twice.
        const existing = loggedTradesRef.current.find(t => t.id === settled.id);
        const pending = existing?.outcome === TradeOutcome.PENDING ? existing : null;
        const isDuplicate = existing !== undefined && !pending;
        const trade = pending ? mergePendingJournalRow(pending, settled) : settled;
        if (!isDuplicate) {
            loggedTradesRef.current = [trade, ...loggedTradesRef.current.filter(t => t.id !== trade.id)];
            setLoggedTrades(prev => (pending
                ? prev.map(t => t.id === trade.id ? trade : t)
                : [trade, ...prev.filter(t => t.id !== trade.id)]));
        }
        updateMessages(prev => prev.map(m => {
            if (m.id !== message.id) return m;
            const next = { ...m, outcome };
            return m.watched ? appendWatchEpisode(next, 'logged', outcome) : next;
        }), conversationId);

        // Everything below adds to statistics, so it runs once per trade.
        if (isDuplicate) return;

        try {
            tellChatTradeLogged(message, trade, context.leverage);
        } catch (e) {
            console.warn('[TradeLogging] harness visibility update failed (non-fatal):', e);
        }

        // The tracker reviews its own trades, and one review per trade is enough. The rest does not wait for the review.
        if (feedback.resolutionSource !== 'tracker') {
            void reviewClosedTrade(trade, loggedTradesRef.current, getActiveUsername(), message.injectedSkills, reviewed => {
                loggedTradesRef.current = loggedTradesRef.current.map(t => t.id === reviewed.id ? reviewed : t);
                setLoggedTrades(prev => prev.map(t => t.id === reviewed.id ? reviewed : t));
            }).catch(err => console.warn('[TraderNotebook] Closed-trade sync failed:', err));
        }
        await recordConfidenceOutcome(message, trade, settled.marketRegime);
        creditModels(trade);
        void addInsight(trade);
    }, [rowContext, updateMessages, addInsight]);

    /** Tracks a plan the trader accepted: it writes a row with an open result and starts the tracker. The statistics wait for
     *  the result. */
    const trackProposedTrade = useCallback(async (message: Message): Promise<{ ok: boolean; already?: boolean; error?: string }> => {
        if (!message.analysis) return { ok: false, error: 'the plan has no analysis' };
        const existing = loggedTradesRef.current.find(t => t.id === message.id);
        if (existing && existing.outcome !== TradeOutcome.PENDING) return { ok: true, already: true };

        const pending = existing ?? buildPendingRow(message, rowContext());
        if (!existing) {
            loggedTradesRef.current = [pending, ...loggedTradesRef.current.filter(t => t.id !== pending.id)];
            setLoggedTrades(prev => [pending, ...prev.filter(t => t.id !== pending.id)]);
        }
        const position = trackedPositionFromJournalTrade(pending);
        if (!position) return { ok: false, error: 'the plan has no usable direction, entry, stop and target' };
        try {
            const { registerJournalPositionForTracking } = await import('../services/tracking/trackerService');
            const registered = await registerJournalPositionForTracking(position);
            return registered.ok ? { ok: true } : { ok: false, error: registered.error };
        } catch (e) {
            return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
    }, [rowContext]);

    const logEntryNotHitTrade = useCallback(async (
        { message, correctedEntry }: { message: Message; correctedEntry?: string },
        resolutionSource: 'autopilot' | 'manual' = 'manual',
        conversationId?: string,
    ): Promise<void> => {
        if (!message.analysis) return;
        updateMessages(prev => prev.map(m => (
            m.id === message.id ? { ...m, outcome: TradeOutcome.ENTRY_NOT_HIT, correctedEntry } : m
        )), conversationId);
        const trade = buildEntryNotHitRow(message, correctedEntry, resolutionSource, rowContext().leverage);
        setLoggedTrades(prev => prev.some(t => t.id === trade.id) ? prev : [trade, ...prev]);
        void addInsight(trade);
    }, [rowContext, updateMessages, addInsight]);

    useJournalBridge({ rowsRef: loggedTradesRef, setRows: setLoggedTrades, messagesRef, settle: logTradeWithFeedback });

    const { setDataCaptureCandidate, ...capture } = useOutcomeCapture({
        messagesRef, logResult: logTradeWithFeedback, logEntryNotHit: logEntryNotHitTrade,
        setIsAutoCaptureBusy, setIsEntryNotHitCaptureBusy, setIsHybridLoading, setCurrentHybridData, toast,
    });

    /** Logs a result August detected. Returns false when it opened the result dialog and logged nothing yet. */
    const confirmAutopilotOutcome = useCallback((
        message: Message,
        outcome: TradeOutcome.WIN | TradeOutcome.LOSS,
        /** With leverage. It is never dollars, which the journal adds up apart. */
        pnlPercent?: number,
        slOptimizationData?: SLOptimizationData,
        measured?: { at?: string; excursions?: { maePercent: number; mfePercent: number }; realizedR?: number },
        /** The chat that holds the trade, when it is not the open one. */
        conversationId?: string,
    ): boolean => {
        const facts = { outcomeResolvedAt: measured?.at, excursions: measured?.excursions, realizedR: measured?.realizedR };
        if (isAutoCapturing === true) {
            setDataCaptureCandidate({ message, outcome, conversationId, feedback: facts });
            return false;
        }
        void logTradeWithFeedback(message, outcome, {
            pnlPercent, slOptimizationData, ...facts, resolutionSource: 'autopilot',
        }, conversationId);
        tellChatTradeClosed(message.id, loggedTradesRef.current.find(t => t.id === message.id), outcome, pnlPercent);
        return true;
    }, [logTradeWithFeedback, isAutoCapturing]);

    const confirmAutopilotEntryNotHit = useCallback((message: Message, conversationId?: string) => {
        void logEntryNotHitTrade({ message }, 'autopilot', conversationId);
    }, [logEntryNotHitTrade]);

    return {
        loggedTrades, setLoggedTrades, loggedTradesRef,
        tradeSummaries, setTradeSummaries,
        finalTradeSummary, setFinalTradeSummary,
        ...capture, setDataCaptureCandidate,
        confirmAutopilotOutcome,
        confirmAutopilotEntryNotHit,
        trackProposedTrade,
    };
};
