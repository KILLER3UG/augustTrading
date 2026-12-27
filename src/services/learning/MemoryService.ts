import { GlobalMemory, LoggedTrade, ProviderConfig } from '../../types';
import { generateAlgorithmicTradeSummary } from '../ui/AlgorithmicSummaryService';
import { updateGlobalMemoryAlgorithmically } from './AlgorithmicMemoryService';
import { summarizeTrade as genericSummarizeTrade } from '../providers/GenericAnalysisService';

export const updateGlobalMemory = async (
    recentTrades: LoggedTrade[],
    currentMemory: GlobalMemory | undefined,
): Promise<GlobalMemory> => updateGlobalMemoryAlgorithmically(recentTrades, currentMemory);

/** Uses a model only when `useAlgorithmic` is false. When that fails, the simple summary is used. */
export const summarizeTrade = async (
    trade: LoggedTrade,
    modelName: string,
    config: ProviderConfig,
    useAlgorithmic: boolean = true,
): Promise<string> => {
    if (useAlgorithmic) {
        return generateAlgorithmicTradeSummary(trade);
    }

    const selectedModel = (modelName || config?.selectedModel || '').trim();
    if (!config?.baseUrl?.trim() || !selectedModel) {
        console.warn('[MemoryService] Insight provider/model incomplete; using algorithmic summary');
        return generateAlgorithmicTradeSummary(trade);
    }

    const insightConfig: ProviderConfig = { ...config, selectedModel };
    try {
        return await genericSummarizeTrade(insightConfig, trade);
    } catch (error) {
        console.error(`[MemoryService] AI insight failed for ${insightConfig.name}, falling back to algorithmic:`, error);
        return generateAlgorithmicTradeSummary(trade);
    }
};
