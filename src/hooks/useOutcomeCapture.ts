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
    setIsHybridLoading: (busy: boolean) => void;
    setCurrentHybridData: (data: HybridDataPacket | null) => void;
    toast: { error: (title: string, msg?: string) => void };
}

/** The dialog that asks for the result of a finished trade. The trader can let August look at the market first, or skip that. */
export const useOutcomeCapture = ({
    messagesRef, logResult, setIsAutoCaptureBusy, setIsHybridLoading, setCurrentHybridData, toast,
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
        setIsAutoCaptureBusy(true);
        setIsHybridLoading(true);
        try {
            const result = await captureOutcomeComparison(candidate.message.analysis, candidate.message.createdAt, typed.selectedEntryIndices);
            if (result.success && result.comparisonBlock) {
                if (result.data) setCurrentHybridData(result.data);
                else console.warn('[AutoCapture] result.data is undefined!');
                devLog('[AutoCapture] Successfully captured market data');
                void logResult(candidate.message, candidate.outcome as TradeOutcome.WIN | TradeOutcome.LOSS, {
                    ...typed,
                    benchmark: result.historicalOutcome?.benchmark,
                    excursions: result.historicalOutcome?.excursions,
                    realizedR: result.historicalOutcome?.realizedR,
                });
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
        const { message, outcome } = dataCaptureCandidate;
        void logResult(message, outcome as TradeOutcome.WIN | TradeOutcome.LOSS, typed);
        setDataCaptureCandidate(null);
    };

    return {
        dataCaptureCandidate, setDataCaptureCandidate,
        handleInitiateLogTrade, handleDataCaptureAuto, handleDataCaptureSkip,
    };
};
