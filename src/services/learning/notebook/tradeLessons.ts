/** What the trade log repeats: the same coin and direction lost, or won, more than once. No model is used. */

import { TradeOutcome, type LoggedTrade } from '../../../types';
import { isRealClosedTrade, tradeClusters } from './closedTrades';
import { upsertHarnessFileUnlocked } from './notebookFiles';
import { findFolderByName } from './notebookState';
import { withNotebookWriteLock } from './saveNotebook';

const MAX_MISTAKES = 5;

/**
 * The text of `rules/recurring-mistakes.md`: one line per group of losses. The line says how to open the full reviews, so
 * that a prompt does not have to carry them.
 */
export const buildRecurringMistakesContent = (trades: LoggedTrade[]): string => {
    const header = [
        '# My Recurring Mistakes (auto-synced from my trade log)',
        '> Loss clusters of 2+ trades on the same coin + direction. Symptom → pointer: the row names the losing setup; the post-mortems behind it are the detail (get_trade_log).',
        '',
    ];
    const losses = trades.filter(t => t.outcome === TradeOutcome.LOSS && isRealClosedTrade(t));
    if (losses.length === 0) {
        return [...header, 'No losses logged yet — this file lists my loss clusters once trades are logged.'].join('\n');
    }
    const mistakes = tradeClusters(losses).slice(0, MAX_MISTAKES);
    if (mistakes.length === 0) {
        return [...header, 'No recurring loss clusters yet (needs 2+ losses on the same coin + direction).'].join('\n');
    }
    return [...header, ...mistakes.map(({ label, coin, count, averagePnl, last }) => {
        const average = averagePnl !== null ? ` avg ${averagePnl.toFixed(1)}%` : '';
        return `- ⚠️ ${label} ×${count}${average} — last ${new Date(last).toLocaleDateString()}`
            + ` → detail: the ${count} post-mortems behind this row (get_trade_log ${coin})`;
    })].join('\n');
};

/** Updates `rules/recurring-mistakes.md` from the trade log. */
export const syncRecurringMistakes = (trades: LoggedTrade[], username: string): Promise<void> => withNotebookWriteLock(async () => {
    const folder = findFolderByName('rules');
    if (folder) await upsertHarnessFileUnlocked(folder, 'recurring-mistakes.md', buildRecurringMistakesContent(trades), username);
});

export interface TopLesson {
    /** Coin and direction, such as "BTCUSDT Short". */
    label: string;
    count: number;
    avgPnl: number | null;
    last: string;
    kind: 'win' | 'loss';
}

/** The groups the Learning page shows: first what to stop, then what to repeat. */
export const computeTopLessons = (trades: LoggedTrade[], limit = 6): TopLesson[] => {
    const lessons = tradeClusters(trades).map(({ label, count, averagePnl, last, outcome }): TopLesson =>
        ({ label, count, avgPnl: averagePnl, last, kind: outcome === TradeOutcome.WIN ? 'win' : 'loss' }));
    return [...lessons.filter(l => l.kind === 'loss'), ...lessons.filter(l => l.kind === 'win')].slice(0, limit);
};
