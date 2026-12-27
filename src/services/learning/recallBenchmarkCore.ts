/**
 * The calculations of `scripts/learning-benchmark.cjs`: does a model make better calls after it sees its own record?
 *
 * First the model decides on an older period, and those graded calls become its record. Then it decides on a later period.
 * Where the record holds enough similar cases, it sees them and answers again, just as the desk does before a signal
 * (`DeskToolsService › recallHoldFor`). The benchmark compares the first and the second answers.
 */
import { classifyUtcSession } from '../../utils/utcSession';
import { trendBias } from '../trade/regime';
import type { MarketLesson } from './deskReview/reviewRecord';
import { recallHoldPasses, recallBlock, recallHoldHead } from './caseBook/recallHold';
import { similarCases, type CaseQuery, type RecallSummary } from './caseBook/similarCases';
import { caseInSituation, coinOf, normaliseRegime, type CaseSituation, type TradeCase } from './caseBook/tradeCase';

export interface BenchDecision {
    direction: 'long' | 'short' | 'abstain';
    entry: number | null;
    stop: number | null;
    target: number | null;
    confidence: number | null;
}

/** Uses only prices from before the decision. */
export const benchSituation = (closes: readonly number[], decisionTime: number): CaseSituation => ({
    ...(closes.length >= 30 ? { regime: normaliseRegime(trendBias([...closes])) } : {}),
    session: classifyUtcSession(decisionTime),
});

/** A graded call and when its result was known. */
export interface HistoryCase {
    case: TradeCase;
    resolvedAt: number;
}

export const historyCaseFrom = (input: {
    id: string;
    symbol: string;
    decisionTime: number;
    direction: 'long' | 'short';
    netR: number;
    resolvedAt: number;
    situation: CaseSituation;
    outcome: string;
}): HistoryCase => ({
    resolvedAt: input.resolvedAt,
    case: {
        id: input.id,
        kind: 'signal',
        coin: coinOf(input.symbol),
        dir: input.direction,
        at: input.decisionTime,
        situation: input.situation,
        r: input.netR,
        movePct: null,
        worked: input.netR > 0,
        note: `${input.outcome} ${input.netR >= 0 ? '+' : ''}${input.netR.toFixed(2)}R`,
    },
});

/** Only cases with a known result by then. A trade that was still open is in no record. */
export const recordAsOf = (history: readonly HistoryCase[], decisionTime: number): TradeCase[] =>
    history.filter(h => h.resolvedAt < decisionTime).map(h => h.case);

export interface HoldPlan {
    held: boolean;
    query: CaseQuery | null;
    summary: RecallSummary | null;
}

/** Would the desk stop this first decision and show the record? It uses the same test as the app. */
export const planHold = (
    first: BenchDecision | null,
    symbol: string,
    situation: CaseSituation,
    record: readonly TradeCase[],
): HoldPlan => {
    if (!first || first.direction === 'abstain') return { held: false, query: null, summary: null };
    const query: CaseQuery = { coin: symbol, dir: first.direction, situation };
    const summary = similarCases(record, query);
    return { held: recallHoldPasses(summary), query, summary };
};

/** What the model reads before it answers again. Only the last line differs from the app. */
export const holdMessage = (query: CaseQuery, summary: RecallSummary): string => [
    recallHoldHead('your decision'),
    recallBlock(query, summary),
    'Weigh it, then answer again with ONE JSON decision in the same format: the same call, a revised one, or abstain if the record says skip.',
].join('\n\n');

export type Revision = 'not_held' | 'kept' | 'revised' | 'abstained' | 'flipped' | 'unparseable';

/** What the second answer changed. */
export const classifyRevision = (first: BenchDecision | null, second: BenchDecision | null, held: boolean): Revision => {
    if (!held) return 'not_held';
    if (!second) return 'unparseable';
    if (second.direction === 'abstain') return 'abstained';
    if (first && second.direction !== first.direction) return 'flipped';
    const same = (a: number | null, b: number | null) => (a === null && b === null) || (a !== null && b !== null && Math.abs(a - b) <= Math.abs(a) * 1e-6);
    return first && same(first.entry, second.entry) && same(first.stop, second.stop) && same(first.target, second.target)
        ? 'kept' : 'revised';
};

/** Stands in for the second answer in a dry run: skip when the record mostly failed, or else keep the call. */
export const dryRunSecond = (first: BenchDecision, summary: RecallSummary): BenchDecision =>
    summary.n > 0 && summary.worked / summary.n < 0.4
        ? { direction: 'abstain', entry: null, stop: null, target: null, confidence: null }
        : first;

/** Stands in for a first answer after reading the lessons: skip when a lesson about this situation mostly failed. */
export const dryRunWithLessons = (
    first: BenchDecision,
    situation: CaseSituation,
    lessons: readonly Pick<MarketLesson, 'situation' | 'n' | 'worked'>[],
): BenchDecision => {
    if (first.direction === 'abstain') return first;
    const hit = lessons.find(l => l.n > 0 && l.worked / l.n < 0.4
        && caseInSituation({ dir: first.direction as 'long' | 'short', situation }, l.situation));
    return hit ? { direction: 'abstain', entry: null, stop: null, target: null, confidence: null } : first;
};

/** Stands in for the review: a lesson for each situation that worked less than 40% of the time, worst first. */
export const dryRunReview = (table: readonly { key: string; n: number; worked: number }[]): {
    note: string;
    lessons: { situation: string; lesson: string }[];
    rules: { situation: string; action: 'skip'; why: string }[];
    retire: { id: string; why: string }[];
} => {
    const weak = [...table].filter(r => r.n > 0 && r.worked / r.n < 0.4).sort((a, b) => a.worked / a.n - b.worked / b.n);
    return {
        note: `Stand-in review: ${weak.length} weak situation(s).`,
        lessons: weak.slice(0, 3).map(r => ({ situation: r.key, lesson: `This situation worked ${r.worked}/${r.n} — skip it unless the setup is exceptional.` })),
        rules: weak.slice(0, 2).map(r => ({ situation: r.key, action: 'skip' as const, why: `worked ${r.worked}/${r.n}` })),
        retire: [],
    };
};
