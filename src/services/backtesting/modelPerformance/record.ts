/** Counts wins and losses per provider: in total, and by pattern family, market and confidence. */

import type { AIProvider, LoggedTrade } from '../../../types';
import { devLog } from '../../../utils/devLog';
import { ReinforcementSignalService } from '../../learning/ReinforcementSignalService';
import { creditedWinForAnalyst, getTradeProviders, gradableTrades } from './credit';
import { mapConfidenceToKey, mapFamilyToKey, mapRegimeToKey } from './keys';
import { deriveRecentTrend, updateRollingWindow } from './recentTrades';
import { loadPerformanceData, savePerformanceData } from './store';
import type { AllModelPerformances, ModelPerformance, PerformanceStats } from './types';

const emptyStats = (): PerformanceStats => ({ wins: 0, losses: 0, total: 0, winRate: 0 });

const emptyPerformance = (provider: AIProvider): ModelPerformance => ({
    provider,
    overallStats: emptyStats(),
    byFamily: { familyA: emptyStats(), familyB: emptyStats(), familyC: emptyStats(), familyOmega: emptyStats() },
    byRegime: { trending: emptyStats(), ranging: emptyStats(), volatile: emptyStats(), compression: emptyStats() },
    byConfidence: { high: emptyStats(), medium: emptyStats(), low: emptyStats() },
    recentTrend: 'stable',
    lastUpdated: new Date().toISOString(),
});

/** The provider's record. Adds an empty one to `data` when there is none. */
export const ensureProviderEntry = (data: AllModelPerformances, provider: string): ModelPerformance =>
    data[provider] ??= emptyPerformance(provider);

const addResult = (stats: PerformanceStats, isWin: boolean): PerformanceStats => {
    const wins = stats.wins + (isWin ? 1 : 0);
    const total = stats.total + 1;
    return { wins, losses: stats.losses + (isWin ? 0 : 1), total, winRate: (wins / total) * 100 };
};

const countResult = (
    record: ModelPerformance,
    isWin: boolean,
    { family, regime, confidence }: { family: string; regime: string; confidence: string }
): void => {
    record.overallStats = addResult(record.overallStats, isWin);
    const familyKey = mapFamilyToKey(family);
    if (familyKey) record.byFamily[familyKey] = addResult(record.byFamily[familyKey], isWin);
    const regimeKey = mapRegimeToKey(regime);
    record.byRegime[regimeKey] = addResult(record.byRegime[regimeKey], isWin);
    const confidenceKey = mapConfidenceToKey(confidence);
    record.byConfidence[confidenceKey] = addResult(record.byConfidence[confidenceKey], isWin);
    record.lastUpdated = new Date().toISOString();
};

/** Count one result that just came in. `isWin` is the provider's own result (creditedWinForAnalyst). */
export const trackTradeOutcome = (
    provider: AIProvider,
    isWin: boolean,
    family: string,
    regime: string,
    confidence: string,
    trade?: { direction?: string; entryPrice?: number; id?: string }
): void => {
    const data = loadPerformanceData();
    const record = ensureProviderEntry(data, provider);
    countResult(record, isWin, { family, regime, confidence });

    // First, so that the trend includes this trade.
    updateRollingWindow(provider, isWin, family);
    record.recentTrend = deriveRecentTrend(provider, record.overallStats.winRate);
    savePerformanceData(data);
    devLog(`[ModelPerformance] Updated ${provider}: Win=${isWin}, WinRate=${record.overallStats.winRate.toFixed(1)}%`);

    ReinforcementSignalService.recordSignal(
        // The real id, so that the same trade isn't counted twice.
        trade?.id || `trade_${Date.now()}`,
        provider,
        isWin ? 'WIN' : 'LOSS',
        {
            direction: (trade?.direction as 'Long' | 'Short' | 'Neutral') || 'Neutral',
            confidence,
            entryPrice: trade?.entryPrice || 0,
        }
    );
};

/** Count everything again from the trade log, because a trade can be changed or deleted later. */
export const syncFromTradeLog = (trades: LoggedTrade[]): void => {
    const data: AllModelPerformances = {};
    for (const trade of gradableTrades(trades)) {
        // The market at the time of the analysis.
        const snapshot = trade.analysis?.marketSnapshot as { regime?: { regime?: string } } | undefined;
        const situation = {
            family: trade.analysis?.detectedPatternFamily || '',
            regime: snapshot?.regime?.regime || trade.marketRegime || 'ranging',
            confidence: trade.analysis?.confidence || 'medium',
        };
        for (const provider of getTradeProviders(trade)) {
            const isWin = creditedWinForAnalyst(trade.analysis, trade.outcome === 'WIN', provider);
            countResult(ensureProviderEntry(data, provider), isWin, situation);
        }
    }

    for (const [provider, record] of Object.entries(data)) {
        if (record.overallStats.total >= 5) {
            record.recentTrend = deriveRecentTrend(provider, record.overallStats.winRate);
        }
    }

    savePerformanceData(data);
    devLog('[ModelPerformance] Synced from trade log:', trades.length, 'trades processed');
};
