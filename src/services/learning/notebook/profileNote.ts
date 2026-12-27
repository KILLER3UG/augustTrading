/** Writes `profile/memory.md`: who the trader is and how they trade, taken from the profile and the trade log. */

import { TradeOutcome, type UserProfile } from '../../../types';
import { isRealClosedTrade } from './closedTrades';
import { upsertHarnessFileUnlocked } from './notebookFiles';
import { findFolderByName } from './notebookState';
import { withNotebookWriteLock } from './saveNotebook';

const MAX_COINS = 5;

const favoriteCoins = (trades: UserProfile['tradeLog']): string => {
    const counts = new Map<string, number>();
    for (const { analysis } of trades ?? []) {
        if (analysis?.coinName) counts.set(analysis.coinName, (counts.get(analysis.coinName) ?? 0) + 1);
    }
    return [...counts]
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_COINS)
        .map(([coin, count]) => `${coin} (${count})`)
        .join(', ') || 'none yet';
};

const profileText = (profile: UserProfile, username: string, today: string): string => {
    const trades = profile.tradeLog ?? [];
    // Paper trades count as logged, but not in the win rate.
    const closed = trades.filter(isRealClosedTrade);
    const wins = closed.filter(t => t.outcome === TradeOutcome.WIN).length;
    const others = trades.length - closed.length;
    const preferences = profile.globalMemory?.userPreferences;
    const { isHybridIntelligenceEnabled, isStrategiesEnabled } = profile.settings ?? {};
    const setup = [
        ...(isHybridIntelligenceEnabled ? ['Hybrid Intelligence'] : []),
        ...(isStrategiesEnabled ? ['Strategy books'] : []),
    ].join(', ') || 'standard setup';
    return [
        '# About the Trader (auto-maintained by August)',
        `> Updated ${today} — from your profile and trade log. The model reads this file first.`,
        '',
        `- **Trader:** ${profile.username || username}`,
        `- **Trades logged:** ${trades.length} (${wins} win / ${closed.length - wins} loss${others > 0 ? ` / ${others} pending` : ''})`,
        ...(closed.length > 0 ? [`- **Win rate:** ${Math.round((wins / closed.length) * 100)}% (completed trades)`] : []),
        `- **Favorite assets:** ${favoriteCoins(trades)}`,
        ...(preferences?.leverageDefault ? [`- **Default leverage:** ${preferences.leverageDefault}x`] : []),
        ...(preferences?.preferredSetup ? [`- **Preferred setup:** ${preferences.preferredSetup}`] : []),
        `- **App setup:** ${setup}`,
        '',
        'This file is maintained automatically. Add your own knowledge in the other notebook files (market-conditions, rules, or a new folder).',
        '',
    ].join('\n');
};

export const syncProfileMemory = (profile: UserProfile | null, username: string): Promise<void> => withNotebookWriteLock(async () => {
    const folder = findFolderByName('profile');
    if (!folder) return;
    const today = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const content = profile
        ? profileText(profile, username, today)
        : `# About the Trader (auto-maintained by August)\n> Updated ${today}\n\nNo profile data loaded yet.\n`;
    await upsertHarnessFileUnlocked(folder, 'memory.md', content, username);
});
