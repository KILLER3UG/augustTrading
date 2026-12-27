import type { LoggedTrade } from '../../../../types';
import { getActiveUsername } from '../../../../utils/activeUser';
import { readActiveRules } from '../../../learning/tradeRules/activeRules';
import { reviewTrade } from '../../../learning/tradeRules/reviewTrade';
import { asString } from '../internal';
import { rejectedResult } from '../toolResults';
import type { DeskToolHandlers } from '../types';

/** Tools that review the trader's record. They never change a trade, a risk setting or a note. */

const MAX_NOTES_CHARS = 600;

/** One trade as JSON. Reviewing it also stores a lesson as a candidate, which is not a rule yet. */
const tradeReviewContent = (row: LoggedTrade, tradeCount: number): string => {
    const review = reviewTrade(row, tradeCount, getActiveUsername());
    const activeRules = readActiveRules(getActiveUsername(), tradeCount);
    return JSON.stringify({
        tool: 'run_review', scope: 'trade', tradeId: row.id,
        record: {
            id: row.id,
            planId: row.planId ?? null,
            loggedAt: row.timestamp ?? null,
            symbol: row.analysis?.coinName ?? null,
            direction: row.analysis?.direction ?? null,
            outcome: row.outcome,
            entry: row.analysis?.entryPoints?.[0]?.price ?? null,
            stopLoss: row.analysis?.stopLoss ?? null,
            takeProfits: (row.analysis?.takeProfit ?? []).map(tp => tp.price),
            leverage: row.leverage ?? null,
            pnlAmount: row.pnlAmount ?? null,
            pnlPercent: row.pnlPercent ?? null,
            realizedR: row.realizedR ?? null,
            netR: row.netR ?? null,
            maxAdverseExcursion: row.maxAdverseExcursion ?? null,
            maxFavorableExcursion: row.maxFavorableExcursion ?? null,
            strategy: row.analysis?.strategy ?? null,
            confidence: row.analysis?.confidence ?? null,
            tags: [...(row.mistakeTags ?? []), ...(row.rootCauseClass ? [row.rootCauseClass] : [])],
            notes: typeof row.postMortem === 'string' && row.postMortem.length > MAX_NOTES_CHARS
                ? `${row.postMortem.slice(0, MAX_NOTES_CHARS)}… (${row.postMortem.length - MAX_NOTES_CHARS} more chars — get_trade_log with records:true carries the same cut)`
                : (row.postMortem ?? null),
            resolutionRecord: row.resolutionRecord ?? review.resolutionRecord,
        },
        quadrant: review.quadrant,
        knowableAtEntry: review.audit.knowableAtEntry,
        visibleOnlyAfterResolution: review.audit.visibleOnlyAfterResolution,
        candidateLesson: review.candidateLesson,
        eligibleForRulePromotion: review.eligibleForRulePromotion,
        promotionNote: review.eligibleForRulePromotion
            ? 'This pattern now has >= 2 distinct trades and entry-only facts; a rule may be proposed with propose_rule_change.'
            : 'single trade recorded as candidate lesson only; rule promotion requires >= 2 distinct trades',
        activeRules: activeRules.map(r => ({
            id: r.id, title: r.title, when: r.when, action: r.action,
            direction: r.direction, ttlDays: r.ttlDays, ttlTrades: r.ttlTrades,
        })),
    }, null, 1);
};

/** Plain JSON without a text in front, because the size limit can only shorten whole JSON cleanly. */
const reportContent = (scope: 'weekly' | 'monthly', report: unknown): string =>
    JSON.stringify({ tool: 'run_review', scope, report }, null, 1);

export const reviewTools: DeskToolHandlers = {
    async run_review(call, context) {
        const scope = (asString(call.arguments.scope) || 'weekly').toLowerCase();
        const rows = context.trades ?? [];
        if (scope === 'trade') {
            const tradeId = asString(call.arguments.tradeId);
            const row = rows.find(t => t.id === tradeId);
            return row
                ? { content: tradeReviewContent(row, rows.length) }
                : rejectedResult(call, `run_review rejected: no journal row "${tradeId}" among this turn's ${rows.length} rows. Call get_trade_log for the ids.`);
        }
        if (scope === 'monthly') {
            const { buildMonthReport } = await import('../../../learning/periodReviews/monthlyReport');
            return { content: reportContent('monthly', buildMonthReport(rows, Date.now())) };
        }
        const { buildWeekStats } = await import('../../../learning/periodReviews/weekStats');
        return { content: reportContent('weekly', buildWeekStats(rows, Date.now())) };
    },

    /** Asks the app to write its AI review of the journal again, as it does after each logged trade. */
    async refresh_journal_review() {
        if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('august:journal-refresh'));
        return { content: 'JOURNAL REVIEW REFRESH REQUESTED: the AI review (pattern memory, confluence, per-model attribution, insights) re-runs from the current trade log (debounced ~1.2s) and lands in the Journal. No rows were written by this call.' };
    },
};
