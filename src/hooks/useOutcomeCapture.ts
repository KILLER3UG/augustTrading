import { useCallback, useState } from 'react';
import { fetchHybridData } from '../services/analysis/hybridPacket/fetchHybridData';
import type { HybridDataPacket } from '../services/analysis/hybridPacket/types';
import { symbolOfPlan } from '../services/analysis/marketData/symbolFromText';
import { checkPastOutcome } from '../services/backtesting/pastOutcome';
import type { SettlementFeedback } from '../services/tracking/journalRow';
import { TradeOutcome, type Message } from '../types';
import type { CaptureJournalTags } from '../types/trade';

/** A trade waiting for the trader's answer in the result dialog. */
interface CaptureCandidate {
    message: Message;
    outcome: TradeOutcome;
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
    logResult: (message: Message, outcome: TradeOutcome.WIN | TradeOutcome.LOSS, feedback: SettlementFeedback) => Promise<void>;
    setIsAutoCaptureBusy: (busy: boolean) => void;
    setCurrentHybridData: (data: HybridDataPacket | null) => void;
    toast: { error: (title: string, msg?: string) => void };
}

/** The dialog that asks for the result of a finished trade. The trader can let August look at the market first, or skip that. */
export const useOutcomeCapture = ({
    messagesRef, logResult, setIsAutoCaptureBusy, setCurrentHybridData, toast,
}: UseOutcomeCaptureParams) => {
    const [dataCaptureCandidate, setDataCaptureCandidate] = useState<CaptureCandidate | null>(null);

    /** Opens the result dialog. Nothing is logged before the trader answers. */
    const handleInitiateLogTrade = useCallback((messageId: string, outcome: TradeOutcome.WIN | TradeOutcome.LOSS) => {
        const message = messagesRef.current.find(m => m.id === messageId);
        if (message) setDataCaptureCandidate({ message, outcome });
    }, [messagesRef]);

    const handleDataCaptureAuto = async (typed: TypedFeedback) => {
        const candidate = dataCaptureCandidate;
        if (!candidate?.message.analysis) {
            setDataCaptureCandidate(null);
            return;
        }
        const { analysis, createdAt } = candidate.message;
        setIsAutoCaptureBusy(true);
        try {
            const symbol = symbolOfPlan(analysis);
            if (!symbol) throw new Error('The plan names no coin');
            setCurrentHybridData(await fetchHybridData(symbol));
            const past = createdAt
                ? await checkPastOutcome(analysis, symbol, createdAt, { entryIndices: typed.selectedEntryIndices })
                : undefined;
            void logResult(candidate.message, candidate.outcome as TradeOutcome.WIN | TradeOutcome.LOSS, {
                ...typed,
                benchmark: past?.benchmark,
                excursions: past?.excursions,
                realizedR: past?.realizedR,
            });
        } catch (error) {
            console.error('[OutcomeCapture] Failed:', error);
            const reason = error instanceof Error ? error.message : 'Unknown error';
            toast.error('Auto-Capture Failed', `${reason}. Please try again or skip the capture.`);
        } finally {
            setIsAutoCaptureBusy(false);
            setDataCaptureCandidate(null);
        }
    };

    const handleDataCaptureSkip = (typed: TypedFeedback) => {
        if (!dataCaptureCandidate) return;
        const { message, outcome } = dataCaptureCandidate;
        void logResult(message, outcome as TradeOutcome.WIN | TradeOutcome.LOSS, typed);
        setDataCaptureCandidate(null);
    };

    return {
        dataCaptureCandidate, setDataCaptureCandidate,
        handleInitiateLogTrade, handleDataCaptureAuto, handleDataCaptureSkip,
    };
};
