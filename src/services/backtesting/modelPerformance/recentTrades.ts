/** The last trades of each provider, for its trend and its losing streak. */

import type { AIProvider, LoggedTrade } from '../../../types';
import { devLog } from '../../../utils/devLog';
import { creditedWinForAnalyst, getTradeProviders, gradableTrades } from './credit';
import { mapFamilyToTradeType } from './keys';
import { loadRollingWindowData, saveRollingWindowData } from './store';
import type { RecentTradeEntry, RecentTrend, RollingWindowData } from './types';

const TRADES_PER_PROVIDER = 20;

const newestFirst = (provider: string, entries: RecentTradeEntry[]): RecentTradeEntry[] => entries
    .filter(e => e.provider === provider)
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

/** Add one result and drop the provider's oldest beyond the limit. */
export const updateRollingWindow = (provider: AIProvider, isWin: boolean, family: string): void => {
    const data = loadRollingWindowData();
    data.entries.push({
        timestamp: new Date().toISOString(),
        provider,
        isWin,
        tradeType: mapFamilyToTradeType(family),
        family,
    });

    let excess = data.entries.filter(e => e.provider === provider).length - TRADES_PER_PROVIDER;
    data.entries = data.entries.filter(e => e.provider !== provider || excess-- <= 0);

    data.lastUpdated = new Date().toISOString();
    saveRollingWindowData(data);
    devLog(`[RollingWindow] Updated ${provider}: Win=${isWin}`);
};

/** Build the list again from the trade log. */
export const syncRollingWindowFromTradeLog = (trades: LoggedTrade[]): void => {
    const oldestFirst = gradableTrades(trades)
        .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    const data: RollingWindowData = { entries: [], lastUpdated: new Date().toISOString() };
    for (const trade of oldestFirst) {
        const family = trade.analysis?.detectedPatternFamily || '';
        for (const provider of getTradeProviders(trade)) {
            data.entries.push({
                timestamp: trade.timestamp,
                provider,
                isWin: creditedWinForAnalyst(trade.analysis, trade.outcome === 'WIN', provider),
                tradeType: mapFamilyToTradeType(family),
                family,
            });
        }
    }

    for (const provider of new Set(data.entries.map(e => e.provider))) {
        // By time, so trades with the same time as a kept one stay too.
        const kept = new Set(newestFirst(provider, data.entries).slice(0, TRADES_PER_PROVIDER).map(e => e.timestamp));
        data.entries = data.entries.filter(e => e.provider !== provider || kept.has(e.timestamp));
    }

    saveRollingWindowData(data);
    devLog('[RollingWindow] Synced from trade log:', data.entries.length, 'entries');
};

/** Losses in a row, counted back from the newest trade. */
export const losingStreak = (provider: AIProvider): number => {
    const entries = newestFirst(provider, loadRollingWindowData().entries);
    const lastWin = entries.findIndex(e => e.isWin);
    return lastWin === -1 ? entries.length : lastWin;
};

/** From the last 10 trades, or from all when there are fewer than 5. */
export const deriveRecentTrend = (provider: string, overallWinRate: number): RecentTrend => {
    const recent = newestFirst(provider, loadRollingWindowData().entries).slice(0, 10);
    const winRate = recent.length >= 5
        ? (recent.filter(e => e.isWin).length / recent.length) * 100
        : overallWinRate;
    if (winRate > 60) return 'improving';
    if (winRate < 40) return 'declining';
    return 'stable';
};
