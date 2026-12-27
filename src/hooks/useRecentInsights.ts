import { useCallback, useState } from 'react';
import * as MemoryService from '../services/learning/MemoryService';
import type { LoggedTrade, TradeSummary } from '../types';
import type { ProviderConfig } from '../types/provider';
import { devLog } from '../utils/devLog';
import { insightTextForTrade } from '../utils/tradeInsightBrief';

/** The oldest insight goes when there are more. */
export const MAX_TRADE_SUMMARIES = 100;

interface UseRecentInsightsParams {
    memoryModel: string;
    memoryConfig: ProviderConfig;
    /** Written by code and not by a model. */
    useAlgorithmicInsights: boolean;
    setIsInsightGenerating: (busy: boolean) => void;
    onJournalAutoRefresh?: () => void;
    toast: { error: (title: string, msg?: string) => void };
}

/** One short lesson per logged trade, shown in the journal. */
export const useRecentInsights = ({
    memoryModel, memoryConfig, useAlgorithmicInsights, setIsInsightGenerating, onJournalAutoRefresh, toast,
}: UseRecentInsightsParams) => {
    const [tradeSummaries, setTradeSummaries] = useState<TradeSummary[]>([]);

    const addInsight = useCallback(async (trade: LoggedTrade): Promise<void> => {
        setIsInsightGenerating(true);
        try {
            const summaryText = insightTextForTrade(trade)
                || await MemoryService.summarizeTrade(trade, memoryModel, memoryConfig, useAlgorithmicInsights);
            const added = { id: trade.id, summaryText, timestamp: new Date().toISOString() };
            setTradeSummaries(prev => (prev.some(s => s.id === trade.id) ? prev : [...prev, added].slice(-MAX_TRADE_SUMMARIES)));
            devLog('[AutoInsight] Trade auto-added to Recent Insights:', trade.id);
        } catch (error) {
            console.error('[AutoInsight] Failed to generate insight:', error);
            toast.error('Insight Generation Failed', "Your trade was logged, but the AI insight couldn't be generated.");
        } finally {
            setIsInsightGenerating(false);
            // The trade is saved in any case, so the AI review runs again either way.
            onJournalAutoRefresh?.();
        }
    }, [memoryModel, memoryConfig, useAlgorithmicInsights, toast, onJournalAutoRefresh]);

    return { tradeSummaries, setTradeSummaries, addInsight };
};
