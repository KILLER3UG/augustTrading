import { useCallback, useEffect, useState } from 'react';
import type { ConfidenceCalibration } from '../../../types';
import { storageService } from '../../../services/infrastructure/StorageService';
import GlobalLearningService from '../../../services/learning/GlobalLearningService';
import { rateInsight, summarizeInsights, type InsightSummary } from '../../../services/learning/insights/rateInsights';
import { getMemoryFilesStats } from '../../../services/learning/notebook/notebookFiles';
import { ReinforcementSignalService, type ReinforcementSignal } from '../../../services/learning/ReinforcementSignalService';

const REFRESH_MS = 30_000;
const SIGNAL_COUNT = 20;

/** What the page shows, read again every 30 seconds. After a failed read, whatever was read before it stays. */
export function useSystemStats() {
    const [signals, setSignals] = useState<ReinforcementSignal[]>([]);
    const [calibration, setCalibration] = useState<ConfidenceCalibration>();
    const [insights, setInsights] = useState<InsightSummary['top']>([]);
    const [byProvider, setByProvider] = useState<InsightSummary['byProvider']>({});
    const [memory, setMemory] = useState({ enabledCount: 0, charCount: 0 });
    /** Trades and insights together. */
    const [itemCount, setItemCount] = useState(0);

    const load = useCallback(async (): Promise<void> => {
        try {
            setSignals(await ReinforcementSignalService.getAllSignals(SIGNAL_COUNT) || []);
            setCalibration(GlobalLearningService.getCalibration());

            const summary = summarizeInsights();
            setInsights(summary.top);
            setByProvider(summary.byProvider);
            setMemory(getMemoryFilesStats());

            const trades = await storageService.getTradeLogs();
            setItemCount(trades.length + summary.total);
        } catch (error) {
            console.error('[VersionHistoryDashboard] Failed to load data:', error);
        }
    }, []);

    useEffect(() => {
        void load();
        const timer = setInterval(() => void load(), REFRESH_MS);
        return () => clearInterval(timer);
    }, [load]);

    const rate = async (insightId: string, wasHelpful: boolean): Promise<void> => {
        // Saved first, so that the new counts are in what is read next.
        await rateInsight(insightId, wasHelpful);
        void load();
    };

    return { signals, calibration, insights, byProvider, memory, itemCount, rate };
}
