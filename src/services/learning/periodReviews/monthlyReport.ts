/**
 * The monthly report: what happened, what was learned and what needs attention, worked out without a model.
 *
 * It runs when the app starts, if the last one is 30 days old and enough trades closed in that time.
 */
import { TradeOutcome } from '../../../types/enums';
import type { LoggedTrade } from '../../../types/trade';
import { buildDisciplineAnalytics, effectiveRMultiple } from '../../../utils/disciplineAnalytics';
import { getPreferenceObject, setPreferenceObject } from '../../infrastructure/PreferencesService';
import { countSimulatedTrades, filterTradesBySimulationMode, type SimulationStatsMode } from '../../tracking/paperExecution';
import { rowPnlUsd } from '../../validation/SessionGuardService';
import { gradeEnsembleLine, gradeModels, gradeModerator, type PanelGradeRow } from './modelGrades';
import { MIN_CLOSED_TRADES_FOR_REVIEW } from './weekStats';

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

export interface MonthlyReportCard {
    generatedAt: string;
    periodStart: string;
    whatHappened: {
        closed: number;
        wins: number;
        losses: number;
        netPnlUsd: number;
        /** Trades that have a dollar result. Cards from older versions lack this and then show no money. */
        dollarRows?: number;
        avgR: number | null;
    };
    whatLearned: {
        /** Percent of the tagged trades that followed the plan. */
        adherenceFollowedPct: number | null;
        /** The mistake that cost the most. */
        biggestMistake: string | null;
        bestTrade: { label: string; pnlUsd: number } | null;
        /** How many trades beat simply holding the market, and by how much on average. */
        tide?: { n: number; beatPct: number; avgAlpha: number } | null;
    };
    needsAttention: string[];
    /** Whose confidence matched the results. */
    panel: {
        seats: PanelGradeRow[];
        /** Only old trades have these two, from when several models debated a trade. */
        moderator: PanelGradeRow | null;
        ensembleLine: PanelGradeRow | null;
    };
}

type BestTrade = MonthlyReportCard['whatLearned']['bestTrade'];
type DisciplineAnalytics = ReturnType<typeof buildDisciplineAnalytics>;

const keyFor = (username: string): string => `monthly_report_v1_${(username || 'default').trim() || 'default'}`;

const isClosed = (t: LoggedTrade): boolean =>
    t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS;

const tradeLabel = (t: LoggedTrade): string => {
    const coin = t.analysis?.coinName || '';
    const dir = t.analysis?.direction || '';
    return `${coin}${dir ? ` ${dir}` : ''}`.trim() || 'trade';
};

/** Null when no trade made money. */
const bestTradeOf = (period: LoggedTrade[]): BestTrade => {
    let best: BestTrade = null;
    for (const t of period) {
        const pnl = rowPnlUsd(t, 10_000, 1);
        if (!best || pnl > best.pnlUsd) best = { label: tradeLabel(t), pnlUsd: pnl };
    }
    return best && best.pnlUsd > 0 ? best : null;
};

/** Trades without a market comparison are left out, not counted as losses. */
const compareWithMarket = (period: LoggedTrade[]): MonthlyReportCard['whatLearned']['tide'] => {
    const settled = period.filter(t => t.benchmark && Number.isFinite(t.benchmark.alphaPct));
    return settled.length > 0 ? {
        n: settled.length,
        beatPct: Math.round((settled.filter(t => (t.benchmark?.alphaPct ?? 0) > 0).length / settled.length) * 100),
        avgAlpha: Math.round((settled.reduce((s, t) => s + (t.benchmark?.alphaPct ?? 0), 0) / settled.length) * 10) / 10,
    } : null;
};

const listNeedsAttention = (
    analytics: DisciplineAnalytics,
    { seats, moderator, ensembleLine }: MonthlyReportCard['panel'],
): string[] => {
    const needsAttention: string[] = [];
    const followedN = analytics.adherence.followed.n;
    const brokenN = analytics.adherence.broken.n;
    if (followedN + brokenN >= 3 && followedN / (followedN + brokenN) < 0.6) {
        needsAttention.push(`Plan adherence under 60% (${followedN} followed / ${brokenN} broken)`);
    }
    const topCost = analytics.mistakeCost[0];
    if (topCost && topCost.totalPnlUsd < 0) {
        needsAttention.push(`Costliest mistake: ${topCost.tag} (${Math.round(topCost.totalPnlUsd)}$ over ${topCost.n} trades)`);
    }
    if (analytics.giveback.days > 0) {
        needsAttention.push(`${analytics.giveback.days} green day(s) finished red (giveback)`);
    }
    const graded = seats.filter(s => s.brier !== null);
    if (graded.length >= 2) {
        const worst = [...graded].sort((a, b) => (b.brier ?? 0) - (a.brier ?? 0))[0];
        if (worst.brier !== null && worst.brier > 0.25) {
            needsAttention.push(`Seat "${worst.label}" worse than coin flip (Brier ${worst.brier.toFixed(2)} over ${worst.n} closed trades)`);
        }
    }
    if (moderator?.brier != null && ensembleLine?.brier != null && ensembleLine.brier < moderator.brier - 0.02) {
        needsAttention.push(`The legacy ensemble line beat the legacy moderator this period (Brier ${ensembleLine.brier.toFixed(2)} vs ${moderator.brier.toFixed(2)}) — worth a look at how the verdict inputs were set on those old runs`);
    }
    return needsAttention;
};

/** Paper trades are left out unless asked for. */
export const buildMonthReport = (
    trades: LoggedTrade[],
    nowMs: number,
    opts?: { simulationMode?: SimulationStatsMode },
): MonthlyReportCard & { simulatedExcluded?: number } => {
    const since = nowMs - MONTH_MS;
    const mode = opts?.simulationMode ?? 'real';
    const scoped = filterTradesBySimulationMode(trades, mode);
    const simulatedExcluded = mode === 'real' ? countSimulatedTrades(trades) : 0;
    const period = scoped.filter(t => {
        const ts = t.analysis?.createdAt ? Date.parse(t.analysis.createdAt) : NaN;
        const open = Number.isFinite(ts) ? ts : Date.parse(t.timestamp);
        return isClosed(t) && Number.isFinite(open) && open >= since;
    });
    const wins = period.filter(t => t.outcome === TradeOutcome.WIN);
    const losses = period.filter(t => t.outcome === TradeOutcome.LOSS);
    const analytics = buildDisciplineAnalytics(period);
    const rs = period.map(effectiveRMultiple).filter((r): r is number => r !== undefined);
    const panel = { seats: gradeModels(period), moderator: gradeModerator(period), ensembleLine: gradeEnsembleLine(period) };
    const followedN = analytics.adherence.followed.n;
    const brokenN = analytics.adherence.broken.n;
    const topCost = analytics.mistakeCost[0];
    const adherenceFollowedPct = followedN + brokenN > 0
        ? Math.round((followedN / (followedN + brokenN)) * 100)
        : null;

    return {
        generatedAt: new Date(nowMs).toISOString(),
        periodStart: new Date(since).toISOString(),
        whatHappened: {
            closed: period.length,
            wins: wins.length,
            losses: losses.length,
            netPnlUsd: period.reduce((s, t) => s + (typeof t.pnlAmount === 'number' ? t.pnlAmount : 0), 0),
            dollarRows: period.filter(t => typeof t.pnlAmount === 'number').length,
            avgR: rs.length > 0 ? rs.reduce((s, r) => s + r, 0) / rs.length : null,
        },
        whatLearned: { adherenceFollowedPct, biggestMistake: topCost && topCost.totalPnlUsd < 0 ? topCost.tag : null, bestTrade: bestTradeOf(period), tide: compareWithMarket(period) },
        needsAttention: listNeedsAttention(analytics, panel),
        panel,
        simulatedExcluded,
    };
};

const isMonthlyReportDue = async (username: string, now = Date.now()): Promise<boolean> => {
    try {
        const prev = await getPreferenceObject<{ generatedAt?: string }>(keyFor(username));
        const ts = prev?.generatedAt ? Date.parse(prev.generatedAt) : NaN;
        if (!Number.isFinite(ts)) return true;
        return now - ts >= MONTH_MS;
    } catch {
        return true;
    }
};

const runMonthlyReport = async (
    username: string,
    trades: LoggedTrade[],
    now = Date.now(),
): Promise<MonthlyReportCard | null> => {
    const card = buildMonthReport(trades, now);
    if (card.whatHappened.closed < MIN_CLOSED_TRADES_FOR_REVIEW) return null;
    await setPreferenceObject(keyFor(username), card);
    return card;
};

export const runMonthlyReportIfDue = async (
    username: string,
    trades: LoggedTrade[],
): Promise<MonthlyReportCard | null> => {
    try {
        if (!(await isMonthlyReportDue(username))) return null;
        return await runMonthlyReport(username, trades);
    } catch {
        return null;
    }
};

export const loadMonthlyReport = async (username: string): Promise<MonthlyReportCard | null> => {
    try {
        const c = await getPreferenceObject<MonthlyReportCard>(keyFor(username));
        return c && c.whatHappened && c.panel ? c : null;
    } catch {
        return null;
    }
};
