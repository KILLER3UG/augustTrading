import React, { useEffect, useState } from 'react';
import { loadWeeklyReview, weekPnlCaptured, weekPnlText, weeklyReviewProgress, WeeklyReviewDigest } from '../../services/learning/weeklyReview';
import type { LoggedTrade } from '../../types/trade';
import { fmtRMultiple } from '../../utils/riskReward';

/**
 * Weekly review card — the deterministic week stats
 * plus the ONE improvement impulse, rendered at the top of the Journal
 * analytics tab. Reads the stored digest only; generation happens at boot.
 */
export const WeeklyReviewCard: React.FC<{ username: string; trades?: LoggedTrade[] }> = ({ username, trades }) => {
    const [digest, setDigest] = useState<WeeklyReviewDigest | null>(null);
    const [loaded, setLoaded] = useState(false);
    useEffect(() => {
        let alive = true;
        setLoaded(false);
        void loadWeeklyReview(username).then(d => { if (alive) { setDigest(d); setLoaded(true); } });
        return () => { alive = false; };
    }, [username]);
    if (!digest) {
        // No digest yet: say WHY instead of rendering nothing (O-79). Without
        // the trades a mount cannot count, so it keeps the old silence.
        if (!loaded || !trades) return null;
        return <WeeklyReviewProgressRow trades={trades} />;
    }
    const s = digest.stats;
    return (
        <div data-testid="weekly-review-card" className="rounded-bubble border border-hairline bg-surface-panel/60 p-4">
            <div className="flex items-baseline justify-between">
                <p className="text-ui-xs font-bold uppercase tracking-widest text-zinc-500">
                    Weekly review · {digest.generatedAt.slice(0, 10)}
                </p>
                <span className="text-ui-2xs text-zinc-600">via {digest.providerName}</span>
            </div>
            <p className="mt-2 text-ui-base leading-relaxed text-zinc-200">{digest.impulse}</p>
            <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-ui-dense text-zinc-500 tabular-nums">
                <span>{s.closed} closed ({s.wins}W/{s.losses}L)</span>
                {/* The same derivation the coach prompt was grounded in: a week of
                    percentage-only trades reads "P&L not captured", never "Net $0". */}
                <span>{weekPnlCaptured(s) ? `Net ${weekPnlText(s)}` : 'P&L not captured'}</span>
                {s.avgR !== null && <span>avg R {fmtRMultiple(s.avgR)}</span>}
                {s.adherenceFollowedPct !== null && <span>adherence {s.adherenceFollowedPct}%</span>}
                {s.topMistake && <span>costliest: {s.topMistake}</span>}
                {s.givebackDays > 0 && <span>givebacks: {s.givebackDays}</span>}
            </div>
        </div>
    );
};

const WeeklyReviewProgressRow: React.FC<{ trades: LoggedTrade[] }> = ({ trades }) => {
    const p = weeklyReviewProgress(trades, Date.now());
    const pct = Math.round((p.closed / p.needed) * 100);
    return (
        <div data-testid="weekly-review-progress" className="rounded-lg border border-hairline bg-surface-panel/50 p-4">
            <div className="flex items-baseline justify-between gap-3">
                <p className="text-ui-xs font-medium uppercase tracking-widest text-zinc-500">Weekly review</p>
                <span className="font-mono text-ui-xs tabular-nums text-zinc-400">{p.closed} of {p.needed}</span>
            </div>
            <div
                className="mt-2 h-1.5 overflow-hidden rounded-full bg-zinc-800"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={p.needed}
                aria-valuenow={p.closed}
                aria-label="Closed trades toward the weekly review"
            >
                <div className="h-full rounded-full bg-zinc-300" style={{ width: `${pct}%` }} />
            </div>
            <p data-testid="weekly-review-progress-text" className="mt-2 text-ui-sm text-zinc-400">
                {p.ready
                    ? 'Enough closed trades this week — the review runs at the next launch with a model connected.'
                    : `${p.closed} of ${p.needed} closed trades this week · ${p.remaining} more until your first weekly review.`}
            </p>
        </div>
    );
};
