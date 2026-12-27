import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { collectWatchedSignals, toggleWatchOnMessage } from '../utils/watchList';
import { buildRiskBook, formatRiskBookBadge } from '../utils/riskBook';
import { PriceAlertService } from '../services/ui/PriceAlertService';
import type { AutopilotResolution } from '../services/ui/autopilotResolution';
import { OutcomeAutopilotService } from '../services/ui/OutcomeAutopilotService';
import { defaultLeverage } from '../utils/conversationUtils';
import { TradeOutcome } from '../types';
import type { Conversation, ImageMetadata, LoggedTrade, Message } from '../types';
import type { SLOptimizationData } from '../services/backtesting/StopLossOptimizerService';

interface UseWatchAndAutopilotArgs {
    messages: Message[];
    conversationHistory: Conversation[];
    loggedTrades: LoggedTrade[];
    activeConversationId: string | null;
    activeConversation: Conversation | undefined;
    updateMessages: (updater: (prev: Message[]) => Message[], conversationId?: string) => void;
    messagesRef: React.MutableRefObject<Message[]>;
    /** Must keep the same identity, or every visible message renders again with each streamed word. */
    stableHandleSendMessage: (
        text?: string,
        images?: ImageMetadata[],
        hiddenContext?: string,
        options?: { followUpFromMessageId?: string },
    ) => unknown;
    handleLoadConversation: (id: string) => void;
    setIsWatchListVisible: (open: boolean) => void;
    confirmAutopilotOutcome: (msg: Message, outcome: TradeOutcome.WIN | TradeOutcome.LOSS, pnlPercent?: number, slData?: SLOptimizationData, resolved?: { at?: string; excursions?: { maePercent: number; mfePercent: number }; realizedR?: number }, conversationId?: string) => void;
    confirmAutopilotEntryNotHit: (msg: Message, conversationId?: string) => void;
    handleInitiateLogTrade: (messageId: string, outcome: TradeOutcome.WIN | TradeOutcome.LOSS) => void;
    /** Set here, so that code which runs outside this hook always calls the newest `handleConfirmAutopilot`. */
    confirmAutopilotRef: React.MutableRefObject<(messageId: string) => void>;
    toast: {
        success: (title: string, message?: string) => void;
    };
}

interface UseWatchAndAutopilotResult {
    autopilotResolutions: Record<string, AutopilotResolution>;
    setAutopilotResolutions: React.Dispatch<React.SetStateAction<Record<string, AutopilotResolution>>>;
    handleToggleWatch: (messageId: string, conversationId?: string | null) => void;
    watchedSignals: ReturnType<typeof collectWatchedSignals>;
    watchOpenR: string | undefined;
    handleFollowUpTicket: (messageId: string, text: string) => void;
    handleOpenWatchedSignal: (conversationId: string, messageId: string) => void;
    handleConfirmAutopilot: (messageId: string) => void;
    runWatchListAction: (
        conversationId: string,
        action: { type: 'log'; messageId: string; outcome: TradeOutcome.WIN | TradeOutcome.LOSS } | { type: 'autopilot'; messageId: string },
    ) => void;
    handleDismissAutopilot: (messageId: string) => void;
}

/** The pinned list, and the plans whose result August watches for. An action on a plan in another chat first opens that chat
 *  and runs once its messages have loaded. */
export const useWatchAndAutopilot = (args: UseWatchAndAutopilotArgs): UseWatchAndAutopilotResult => {
    const {
        messages, conversationHistory, loggedTrades,
        activeConversationId, updateMessages, messagesRef,
        stableHandleSendMessage, handleLoadConversation,
        setIsWatchListVisible,
        confirmAutopilotOutcome, confirmAutopilotEntryNotHit, handleInitiateLogTrade,
        confirmAutopilotRef, toast,
    } = args;

    const pendingWatchActionRef = useRef<
        | { type: 'log'; messageId: string; outcome: TradeOutcome.WIN | TradeOutcome.LOSS }
        | { type: 'autopilot'; messageId: string }
        | null
    >(null);

    const handleToggleWatch = useCallback((messageId: string, conversationId?: string | null) => {
        const convId = conversationId || activeConversationId;
        if (!convId) return;
        updateMessages(prev => prev.map(m => {
            if (m.id !== messageId) return m;
            const nextWatch = !m.watched;
            const updated = toggleWatchOnMessage(m, nextWatch);
            if (updated.watched) {
                toast.success('Pinned', 'This signal is on the Pinned list. Win/Loss and autopilot still work the same.');
            }
            return updated;
        }), convId);
    }, [activeConversationId, toast, updateMessages]);

    const watchedSignals = useMemo(() => collectWatchedSignals(conversationHistory), [conversationHistory]);
    const watchOpenR = useMemo(() => {
        const book = buildRiskBook(watchedSignals, loggedTrades, (symbol) => PriceAlertService.getCurrentPrice(symbol));
        return formatRiskBookBadge(book);
    }, [watchedSignals, loggedTrades]);

    const handleFollowUpTicket = useCallback((messageId: string, text: string) => {
        const msg = messagesRef.current.find(m => m.id === messageId);
        const analysis = msg?.analysis;
        const ocr = (msg?.ocrCache?.texts || []).join('\n').slice(0, 800);
        // Only old messages have a debate with several speakers.
        const openingsBySpeaker = new Map<string, string>();
        for (const turn of (msg?.debateTurns || [])) {
            if (!turn.text || turn.speaker === 'System' || turn.speaker === 'Moderator') continue;
            if ((turn.round || 1) !== 1) continue;
            openingsBySpeaker.set(turn.speaker, (openingsBySpeaker.get(turn.speaker) || '') + turn.text);
        }
        const openings = [...openingsBySpeaker.entries()]
            .map(([name, opening]) => `${name}: ${opening.slice(0, 280)}`)
            .join('\n');
        const hidden = analysis
            ? `Follow-up on ${analysis.coinName || 'setup'} ${analysis.direction} SL ${analysis.stopLoss || '—'}. Do not re-open the tape; answer the user only.\n${openings ? `Prior openings:\n${openings}\n` : ''}${ocr ? `OCR:\n${ocr}` : ''}`
            : 'Follow-up on the latest ticket.';
        stableHandleSendMessage(text, [], hidden, { followUpFromMessageId: messageId });
    }, [stableHandleSendMessage]);

    const handleOpenWatchedSignal = useCallback((conversationId: string, _messageId: string) => {
        handleLoadConversation(conversationId);
        setIsWatchListVisible(false);
    }, [handleLoadConversation, setIsWatchListVisible]);

    // ─── Outcome autopilot ──────────────────────────────────────────────
    const [autopilotResolutions, setAutopilotResolutions] = useState<Record<string, AutopilotResolution>>({});

    /** The watched plans, with the leverage each was registered with. A new registration starts a check, so a plan is
     *  registered again only when its leverage changes, not with every streamed word. */
    const registeredLeverage = useRef<Map<string, number>>(new Map());
    const stopWatching = (id: string): void => {
        OutcomeAutopilotService.unregister(id);
        registeredLeverage.current.delete(id);
    };

    useEffect(() => {
        const trackableIds = new Set<string>();
        const register = (m: Message, leverage: number): void => {
            const trackable = m.outcome === TradeOutcome.PENDING
                && !!m.analysis
                && m.analysis.direction !== 'Neutral'
                && m.analysis.confidence !== 'Avoid'
                && (m.analysis.direction === 'Long' || m.analysis.direction === 'Short')
                && (m.analysis.entryPoints?.length ?? 0) > 0
                && !!m.analysis.stopLoss;
            if (!trackable) {
                if (registeredLeverage.current.has(m.id)) stopWatching(m.id);
                return;
            }
            trackableIds.add(m.id);
            if (registeredLeverage.current.get(m.id) !== leverage) {
                OutcomeAutopilotService.register(m.id, m.analysis!, leverage);
                registeredLeverage.current.set(m.id, leverage);
            }
        };

        // Plans in every chat, not only the open one.
        for (const conv of conversationHistory) {
            const leverage = conv.leverage || defaultLeverage();
            // For the open chat, `messages` is ahead of the saved copy.
            const rows = conv.id === activeConversationId ? messages : (conv.messages ?? []);
            for (const m of rows) register(m, leverage);
        }
        for (const id of [...registeredLeverage.current.keys()]) {
            if (!trackableIds.has(id)) stopWatching(id);
        }
    }, [messages, conversationHistory, activeConversationId]);

    // Check once when the first messages load, for results from while the app was closed.
    const autopilotCaughtUp = useRef(false);
    useEffect(() => {
        if (!autopilotCaughtUp.current && messages.length > 0) {
            autopilotCaughtUp.current = true;
            void OutcomeAutopilotService.checkNow();
        }
    }, [messages]);

    const handleConfirmAutopilot = useCallback((messageId: string) => {
        // The plan can be in any chat, not only the open one.
        const activeMsg = messages.find(m => m.id === messageId);
        const owner = activeMsg
            ? { msg: activeMsg, conversationId: activeConversationId ?? undefined }
            : conversationHistory
                .map(c => ({ conversationId: c.id, msg: (c.messages ?? []).find(m => m.id === messageId) }))
                .find(x => x.msg);
        const msg = owner?.msg;
        const conversationId = owner?.conversationId;
        const resolution = OutcomeAutopilotService.getResolution(messageId);
        if (!msg || !resolution || resolution.expiredOpen) return;
        if (resolution.outcome === TradeOutcome.ENTRY_NOT_HIT) {
            confirmAutopilotEntryNotHit(msg, conversationId);
        } else {
            confirmAutopilotOutcome(msg, resolution.outcome, resolution.pnlPercent, resolution.slOptimizationData, {
                at: resolution.detectedAt,
                excursions: resolution.excursions,
                realizedR: resolution.realizedR,
            }, conversationId);
        }
        OutcomeAutopilotService.markProcessed(messageId);
        setAutopilotResolutions(prev => {
            const next = { ...prev };
            delete next[messageId];
            return next;
        });
        toast.success('Trade logged', `${resolution.outcome} confirmed via autopilot`);
    }, [messages, conversationHistory, activeConversationId, confirmAutopilotOutcome, confirmAutopilotEntryNotHit, toast]);
    confirmAutopilotRef.current = handleConfirmAutopilot;

    const runWatchListAction = useCallback((
        conversationId: string,
        action: { type: 'log'; messageId: string; outcome: TradeOutcome.WIN | TradeOutcome.LOSS } | { type: 'autopilot'; messageId: string },
    ) => {
        if (conversationId !== activeConversationId) {
            pendingWatchActionRef.current = action;
            handleLoadConversation(conversationId);
            setIsWatchListVisible(false);
            return;
        }
        if (action.type === 'log') handleInitiateLogTrade(action.messageId, action.outcome);
        else handleConfirmAutopilot(action.messageId);
        setIsWatchListVisible(false);
    }, [activeConversationId, handleConfirmAutopilot, handleInitiateLogTrade, handleLoadConversation, setIsWatchListVisible]);

    useEffect(() => {
        const pending = pendingWatchActionRef.current;
        if (!pending) return;
        if (!messages.some(m => m.id === pending.messageId)) return;
        pendingWatchActionRef.current = null;
        if (pending.type === 'log') handleInitiateLogTrade(pending.messageId, pending.outcome);
        else handleConfirmAutopilot(pending.messageId);
    }, [messages, handleInitiateLogTrade, handleConfirmAutopilot]);

    const handleDismissAutopilot = useCallback((messageId: string) => {
        OutcomeAutopilotService.dismiss(messageId);
        setAutopilotResolutions(prev => {
            const next = { ...prev };
            delete next[messageId];
            return next;
        });
    }, []);

    return {
        autopilotResolutions, setAutopilotResolutions,
        handleToggleWatch,
        watchedSignals,
        watchOpenR,
        handleFollowUpTicket,
        handleOpenWatchedSignal,
        handleConfirmAutopilot,
        runWatchListAction,
        handleDismissAutopilot,
    };
};
