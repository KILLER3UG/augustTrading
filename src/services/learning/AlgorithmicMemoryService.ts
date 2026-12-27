/** Updates the trader's long-term numbers from newly closed trades: win rate per pattern, favourite coins, usual leverage. */

import { GlobalMemory, LoggedTrade, TradeOutcome } from '../../types';

const MAX_FAVORITE_ASSETS = 5;
/** How much the newest trades move the usual leverage. */
const NEW_LEVERAGE_WEIGHT = 0.2;

const emptyMemory = (): GlobalMemory => ({
    totalTradesAnalyzed: 0,
    familyPerformance: {},
    userPreferences: { leverageDefault: 0, favoriteAssets: [], preferredSetup: '' },
    globalCorrections: [],
    lastUpdated: new Date().toISOString(),
});

/** The counts live only in the text, such as "75% WR (12/16)", so they are read back from it. */
const readCounts = (text: string | undefined): { wins: number; total: number } => {
    const match = text?.match(/\((\d+)\/(\d+)/);
    return match ? { wins: parseInt(match[1], 10), total: parseInt(match[2], 10) } : { wins: 0, total: 0 };
};

const addPatternResults = (performance: GlobalMemory['familyPerformance'], trades: readonly LoggedTrade[]): void => {
    const batch: Record<string, { wins: number; total: number }> = {};
    for (const { analysis, outcome } of trades) {
        const pattern = analysis.detectedPatternFamily || analysis.marketConditions?.pattern || 'Unknown';
        const counts = batch[pattern] ??= { wins: 0, total: 0 };
        counts.total += 1;
        if (outcome === TradeOutcome.WIN) counts.wins += 1;
    }
    for (const [pattern, counts] of Object.entries(batch)) {
        const before = readCounts(performance[pattern]);
        const wins = before.wins + counts.wins;
        const total = before.total + counts.total;
        performance[pattern] = `${((wins / total) * 100).toFixed(0)}% WR (${wins}/${total})`;
    }
};

/** The coins of the new trades come first, most traded first, then the ones from before. */
const favoriteAssets = (trades: readonly LoggedTrade[], before: readonly string[]): string[] => {
    const counts: Record<string, number> = {};
    for (const { analysis } of trades) {
        const coin = analysis.coinName || 'Unknown';
        counts[coin] = (counts[coin] || 0) + 1;
    }
    const mostTraded = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([coin]) => coin);
    return [...new Set([...mostTraded, ...before])].slice(0, MAX_FAVORITE_ASSETS);
};

const usualLeverage = (trades: readonly LoggedTrade[], before: number): number => {
    const used = trades.flatMap(t => t.leverage ? [t.leverage] : []);
    if (used.length === 0) return before;
    const recent = used.reduce((sum, leverage) => sum + leverage, 0) / used.length;
    return Math.round(((before || recent) * (1 - NEW_LEVERAGE_WEIGHT)) + (recent * NEW_LEVERAGE_WEIGHT));
};

/** `recentTrades` must hold only trades that were not counted before. */
export const updateGlobalMemoryAlgorithmically = (recentTrades: LoggedTrade[], currentMemory?: GlobalMemory): GlobalMemory => {
    const memory: GlobalMemory = currentMemory ? { ...currentMemory } : emptyMemory();
    memory.totalTradesAnalyzed += recentTrades.length;
    memory.lastUpdated = new Date().toISOString();
    addPatternResults(memory.familyPerformance, recentTrades);
    memory.userPreferences.favoriteAssets = favoriteAssets(recentTrades, memory.userPreferences.favoriteAssets);
    memory.userPreferences.leverageDefault = usualLeverage(recentTrades, memory.userPreferences.leverageDefault);
    return memory;
};
