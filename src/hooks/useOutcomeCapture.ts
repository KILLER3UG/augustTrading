import { useCallback, useState } from 'react';
import type { HybridDataPacket } from '../services/analysis/HybridIntelligenceService';
import type { SettlementFeedback } from '../services/tracking/journalRow';
import { captureOutcomeComparison } from '../services/ui/AutoCaptureService';
import { TradeOutcome, type Message } from '../types';
import type { CaptureJournalTags } from '../types/trade';
import { devLog } from '../utils/devLog';

/** A trade waiting for the trader's answer in the result dialog. */
interface CaptureCandidate {
    message: Message;
    outcome: TradeOutcome;
    /** The chat that holds the trade, when it is not the open one. */
    conversationId?: string;
    /** What August already measured, so the dialog cannot lose it. */
    feedback?: SettlementFeedback;
}

interface EntryNotHitCandidate {
    message: Message;
    correctedEntry?: string;
}

/** What the trader types in the result dialog. */
interface TypedFeedback {
    pnlAmount: number;
    correctedStopLoss?: string;
    correctedTakeProfit?: string;
    selectedEntryIndices?: number[];
    journalTags?: CaptureJournalTags;
}

interface UseOutcomeCaptureParams {
    messagesRef: { current: Message[] };
    logResult: (message: Message, outcome: TradeOutcome.WIN | TradeOutcome.LOSS, feedback: SettlementFeedback, conversationId?: string) => Promise<void>;
    logEntryNotHit: (candidate: EntryNotHitCandidate) => Promise<void>;
    setIsAutoCaptureBusy: (busy: boolean) => void;
    setIsEntryNotHitCaptureBusy: (busy: boolean) => void;
    setIsHybridLoading: (busy: boolean) => void;
    setCurrentHybridData: (data: HybridDataPacket | null) => void;
    toast: { error: (title: string, msg?: string) => void };
}

/** The two dialogs that ask about a finished trade: one for its result, one for an entry that was never reached. In both, the
 *  trader can let August look at the market first, or skip that. */
export const useOutcomeCapture = ({
    messagesRef, logResult, logEntryNotHit, setIsAutoCaptureBusy, setIsEntryNotHitCaptureBusy, setIsHybridLoading,
    setCurrentHybridData, toast,
}: UseOutcomeCaptureParams) => {
    const [dataCaptureCandidate, setDataCaptureCandidate] = useState<CaptureCandidate | null>(null);
    const [entryNotHitCandidate, setEntryNotHitCandidate] = useState<EntryNotHitCandidate | null>(null);

    /** Opens the result dialog. Nothing is logged before the trader answers. */
    const handleInitiateLogTrade = useCallback((messageId: string, outcome: TradeOutcome.WIN | TradeOutcome.LOSS) => {
        const message = messagesRef.current.find(m => m.id === messageId);
        if (message) setDataCaptureCandidate({ message, outcome, feedback: undefined });
    }, [messagesRef]);

    const handleDataCaptureAuto = async (typed: TypedFeedback) => {
        const candidate = dataCaptureCandidate;
        if (!candidate?.message.analysis) {
            setDataCaptureCandidate(null);
            return;
        }
        setIsAutoCaptureBusy(true);
        setIsHybridLoading(true);
        try {
            const result = await captureOutcomeComparison(candidate.message.analysis, candidate.message.createdAt, typed.selectedEntryIndices);
            if (result.success && result.comparisonBlock) {
                if (result.data) setCurrentHybridData(result.data);
                else console.warn('[AutoCapture] result.data is undefined!');
                devLog('[AutoCapture] Successfully captured market data');
                // The new measurement is better than the first one, and what the trader typed wins over both.
                void logResult(candidate.message, candidate.outcome as TradeOutcome.WIN | TradeOutcome.LOSS, {
                    ...candidate.feedback,
                    ...typed,
                    benchmark: result.historicalOutcome?.benchmark,
                    excursions: result.historicalOutcome?.excursions ?? candidate.feedback?.excursions,
                    realizedR: result.historicalOutcome?.realizedR ?? candidate.feedback?.realizedR,
                }, candidate.conversationId);
            } else {
                console.error('[AutoCapture] Failed:', result.error);
                toast.error('Auto-Capture Failed', `${result.error || 'Unknown error'}. Please try again or skip the capture.`);
            }
        } catch (error) {
            console.error('[AutoCapture] Error:', error);
            toast.error('Auto-Capture Failed', 'Please try again or skip the capture.');
        } finally {
            setIsAutoCaptureBusy(false);
            setIsHybridLoading(false);
            setDataCaptureCandidate(null);
        }
    };

    const handleDataCaptureSkip = (typed: TypedFeedback) => {
        if (!dataCaptureCandidate) return;
        const { message, outcome, feedback, conversationId } = dataCaptureCandidate;
        void logResult(message, outcome as TradeOutcome.WIN | TradeOutcome.LOSS, { ...feedback, ...typed }, conversationId);
        setDataCaptureCandidate(null);
    };

    const handleEntryNotHitAutoCapture = useCallback(async () => {
        if (!entryNotHitCandidate?.message.analysis) {
            setEntryNotHitCandidate(null);
            return;
        }
        // Logged first, so a failed look at the market cannot lose the row.
        void logEntryNotHit(entryNotHitCandidate);
        setIsEntryNotHitCaptureBusy(true);
        setIsHybridLoading(true);
        try {
            const result = await captureOutcomeComparison(entryNotHitCandidate.message.analysis, entryNotHitCandidate.message.createdAt);
            if (result.success && result.comparisonBlock) {
                if (result.data) setCurrentHybridData(result.data);
                devLog('[EntryNotHitCapture] Successfully captured market data');
            } else {
                console.error('[EntryNotHitCapture] Failed:', result.error);
                toast.error('Auto-Capture Failed', `${result.error || 'Unknown error'}. The trade is logged without the captured market data.`);
            }
        } catch (error) {
            console.error('[EntryNotHitCapture] Error:', error);
            toast.error('Auto-Capture Failed', 'The trade is logged without the captured market data.');
        } finally {
            setIsEntryNotHitCaptureBusy(false);
            setIsHybridLoading(false);
            setEntryNotHitCandidate(null);
        }
    }, [entryNotHitCandidate, logEntryNotHit]);

    const handleEntryNotHitSkip = useCallback(() => {
        if (!entryNotHitCandidate) return;
        void logEntryNotHit(entryNotHitCandidate);
        setEntryNotHitCandidate(null);
    }, [entryNotHitCandidate, logEntryNotHit]);

    return {
        dataCaptureCandidate, setDataCaptureCandidate,
        entryNotHitCandidate, setEntryNotHitCandidate,
        handleInitiateLogTrade, handleDataCaptureAuto, handleDataCaptureSkip,
        handleEntryNotHitAutoCapture, handleEntryNotHitSkip,
    };
};
