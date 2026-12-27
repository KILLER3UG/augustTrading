/** The week in numbers, worked out from the trade log without a model. */
import { TradeOutcome } from '../../../types/enums';
import type { LoggedTrade } from '../../../types/trade';
import { buildDisciplineAnalytics, effectiveRMultiple } from '../../../utils/disciplineAnalytics';
import { countSimulatedTrades, filterTradesBySimulationMode, type SimulationStatsMode } from '../../tracking/paperExecution';

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Closed trades needed before a weekly or a monthly review. Both use this number, so they agree on what is enough. */
export const MIN_CLOSED_TRADES_FOR_REVIEW = 3;

export interface WeekStats {
    closed: number;
    wins: number;
    losses: number;
    netPnlUsd: number;
    /** Trades that have a dollar result. Without any, `netPnlUsd` is 0 and means nothing. */
    dollarRows: number;
    avgR: number | null;
    adherenceFollowedPct: number | null;
    topMistake: string | null;
    givebackDays: number;
}

/** Paper trades are left out unless asked for. */
export const buildWeekStats = (
    trades: LoggedTrade[],
    nowMs: number,
    opts?: { simulationMode?: SimulationStatsMode },
): WeekStats & { simulatedExcluded?: number } => {
    const since = nowMs - WEEK_MS;
    const mode = opts?.simulationMode ?? 'real';
    const scoped = filterTradesBySimulationMode(trades, mode);
    const simulatedExcluded = mode === 'real' ? countSimulatedTrades(trades) : 0;
    const closed = scoped.filter(t =>
        (t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS)
        && t.timestamp && Date.parse(t.timestamp) >= since);
    const wins = closed.filter(t => t.outcome === TradeOutcome.WIN);
    const losses = closed.filter(t => t.outcome === TradeOutcome.LOSS);
    const analytics = buildDisciplineAnalytics(closed);
    const rs = closed.map(effectiveRMultiple).filter((r): r is number => r !== undefined);
    const followedN = analytics.adherence.followed.n;
    const brokenN = analytics.adherence.broken.n;
    const topCost = analytics.mistakeCost[0];
    const withDollars = closed.filter(t => typeof t.pnlAmount === 'number');
    return {
        closed: closed.length,
        wins: wins.length,
        losses: losses.length,
        netPnlUsd: withDollars.reduce((s, t) => s + (t.pnlAmount as number), 0),
        dollarRows: withDollars.length,
        avgR: rs.length > 0 ? rs.reduce((s, r) => s + r, 0) / rs.length : null,
        adherenceFollowedPct: followedN + brokenN > 0
            ? Math.round((followedN / (followedN + brokenN)) * 100)
            : null,
        topMistake: topCost && topCost.totalPnlUsd < 0 ? topCost.tag : null,
        givebackDays: analytics.giveback.days,
        simulatedExcluded,
    };
};

export const weekPnlCaptured = (s: WeekStats): boolean =>
    (s.dollarRows ?? 0) > 0;

/** Says "not captured" when no trade has a dollar result, instead of a $0 that looks like a real one. */
export const weekPnlText = (s: WeekStats): string => {
    if (!weekPnlCaptured(s)) return 'not captured';
    const partial = s.dollarRows < s.closed ? ` (${s.dollarRows}/${s.closed} rows)` : '';
    return `$${Math.round(s.netPnlUsd)}${partial}`;
};

/** How close the week is to having enough trades for a review. */
export interface WeeklyReviewProgress {
    closed: number;
    needed: number;
    remaining: number;
    ready: boolean;
}

export const weeklyReviewProgress = (trades: LoggedTrade[], nowMs: number): WeeklyReviewProgress => {
    const closed = buildWeekStats(trades, nowMs).closed;
    const needed = MIN_CLOSED_TRADES_FOR_REVIEW;
    const remaining = Math.max(0, needed - closed);
    return { closed: Math.min(closed, needed), needed, remaining, ready: remaining === 0 };
};
