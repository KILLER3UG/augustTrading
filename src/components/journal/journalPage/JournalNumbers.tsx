import { useEffect, useMemo, useState, type FC } from 'react';
import { TradeOutcome, type LoggedTrade } from '../../../types';
import { getActiveUsername } from '../../../utils/activeUser';
import { computeJournalStats } from '../../../utils/journalAnalytics';

const Stat: FC<{ label: string; value: string; sub?: string }> = ({ label, value, sub }) => (
    <div className="min-w-0">
        <div className="text-ui-xs first-letter:uppercase text-zinc-500 mb-1">{label}</div>
        <div className="text-ui-lg font-semibold text-zinc-100 truncate" title={value}>{value}</div>
        {sub && <div className="text-ui-dense text-zinc-500 truncate mt-0.5" title={sub}>{sub}</div>}
    </div>
);

/** The results of the closed trades in four or five numbers. */
export const JournalNumbers: FC<{ trades: LoggedTrade[]; username: string }> = ({ trades, username }) => {
    const stats = useMemo(() => computeJournalStats(trades), [trades]);
    // The skipped trades: how many were right to skip, and how many would have won.
    const [passCounts, setPassCounts] = useState<{ correct: number; missed: number } | null>(null);
    useEffect(() => {
        let alive = true;
        void (async () => {
            const { loadPassRecords, correctPassCount, missedOpportunityCount } = await import('../../../services/learning/passMining');
            const recs = await loadPassRecords(username || getActiveUsername());
            if (alive) setPassCounts({ correct: correctPassCount(recs), missed: missedOpportunityCount(recs) });
        })().catch(() => { /* counter-metric is best-effort */ });
        return () => { alive = false; };
    }, [trades.length, username]);
    if (stats.total === 0) return null;
    const top = stats.perStrategy[0];
    const decided = stats.wins + stats.losses;
    const openCount = trades.filter(t => t.outcome === TradeOutcome.PENDING).length;
    const winRateValue = decided > 0 ? `${stats.winRate}%` : '—';
    const winRateSub = openCount > 0
        ? `${stats.wins}W / ${stats.losses}L · ${openCount} open`
        : decided < stats.total
            ? `${stats.wins}W / ${stats.losses}L of ${decided} decided`
            : `${stats.wins}W / ${stats.losses}L of ${stats.total}`;
    return (
        <div className="grid grid-cols-2 gap-6 sm:grid-cols-4">
            <Stat label="Win rate" value={winRateValue} sub={winRateSub} />
            <Stat label="Expectancy" value={`${stats.expectancyR > 0 ? '+' : ''}${stats.expectancyR}R`} sub={`avg win ${stats.avgWinR}R · avg loss ${stats.avgLossR}R`} />
            <Stat
                label="Streak"
                value={stats.currentStreak > 0 ? `${stats.currentStreak}W` : stats.currentStreak < 0 ? `${-stats.currentStreak}L` : '—'}
                sub={`best ${stats.bestWinStreak}W / ${-stats.bestLossStreak}L`}
            />
            <Stat label="Top strategy" value={top?.key ?? '—'} sub={top ? `${top.trades} trades · ${top.winRate}% WR` : undefined} />
            {/* Skips that were right can become a rule to avoid a setup. Missed wins are only counted; August is never taught to trade more. */}
            {passCounts && (passCounts.correct > 0 || passCounts.missed > 0) && (
                <Stat
                    label="Passes"
                    value={`${passCounts.correct} right / ${passCounts.missed} missed`}
                    sub="skips resolved against post-skip price"
                />
            )}
        </div>
    );
};
