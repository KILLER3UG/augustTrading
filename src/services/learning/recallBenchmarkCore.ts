/**
 * recallBenchmarkCore — the pure half of the recall benchmark
 * (`scripts/learning-benchmark.cjs`): does showing the desk its own graded
 * record before it commits make its calls better?
 *
 * The live loop (DeskToolsService › recallHoldFor) holds an emit_signal /
 * present_trade when RECALL_HOLD_MIN_CASES+ similar graded cases exist, shows
 * the record, and lets the seat re-issue, revise or abstain. The benchmark
 * replays exactly that on past data:
 *
 *   HISTORY  the model decides on an older window; the real resolver grades
 *            each call; graded calls become TradeCases (the model's OWN record).
 *   EVAL     on a later window, one shared first call per sample. Arm
 *            "norecall" keeps it. Arm "recall" is held when the record — only
 *            cases RESOLVED before the decision time — has enough similar
 *            cases, and answers again after reading it.
 *
 * Everything model-facing here reuses the shipped pieces: `similarCases`,
 * `recallBlock`, `recallHoldHead` and the threshold all come from caseBook.
 */
import { classifyUtcSession } from './executionAutopsyCore';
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

/** The situation a decision was made in, from the as-of tape only. */
export const benchSituation = (closes: readonly number[], decisionTime: number): CaseSituation => ({
    ...(closes.length >= 30 ? { regime: normaliseRegime(trendBias([...closes])) } : {}),
    session: classifyUtcSession(decisionTime),
});

/** A graded history call, with WHEN its outcome became knowable. */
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

/** The record visible at `decisionTime`: only cases whose outcome was known
 *  by then. A case still open at the decision is not in anyone's record. */
export const recordAsOf = (history: readonly HistoryCase[], decisionTime: number): TradeCase[] =>
    history.filter(h => h.resolvedAt < decisionTime).map(h => h.case);

export interface HoldPlan {
    held: boolean;
    query: CaseQuery | null;
    summary: RecallSummary | null;
}

/** Would the live desk hold this first decision? Same predicate, same
 *  similarity, same summary — `recallHoldPasses` is the one home of "the floor
 *  AND the record separates from the base rate", shared with the live hold. */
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

/** The hold message, as the benchmark's second user turn. The head and the
 *  record block are the shipped text; only the instruction is surface-specific
 *  (a JSON decision here, a tool call on the desk). */
export const holdMessage = (query: CaseQuery, summary: RecallSummary): string => [
    recallHoldHead('your decision'),
    recallBlock(query, summary),
    'Weigh it, then answer again with ONE JSON decision in the same format: the same call, a revised one, or abstain if the record says skip.',
].join('\n\n');

export type Revision = 'not_held' | 'kept' | 'revised' | 'abstained' | 'flipped' | 'unparseable';

/** What the hold changed. "kept" tolerates float noise in the restated levels. */
export const classifyRevision = (first: BenchDecision | null, second: BenchDecision | null, held: boolean): Revision => {
    if (!held) return 'not_held';
    if (!second) return 'unparseable';
    if (second.direction === 'abstain') return 'abstained';
    if (first && second.direction !== first.direction) return 'flipped';
    const same = (a: number | null, b: number | null) => (a === null && b === null) || (a !== null && b !== null && Math.abs(a - b) <= Math.abs(a) * 1e-6);
    return first && same(first.entry, second.entry) && same(first.stop, second.stop) && same(first.target, second.target)
        ? 'kept' : 'revised';
};

/** The dry-run stand-in for the second call: abstain when the record says the
 *  situation mostly fails, otherwise keep. Deterministic, provider-free. */
export const dryRunSecond = (first: BenchDecision, summary: RecallSummary): BenchDecision =>
    summary.n > 0 && summary.worked / summary.n < 0.4
        ? { direction: 'abstain', entry: null, stop: null, target: null, confidence: null }
        : first;

/** The dry-run stand-in for a first call that READ the review's lessons:
 *  abstain when a lesson covers this situation and its row mostly failed. */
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

/** The dry-run stand-in for the review itself: a lesson (and a skip rule to
 *  shadow-test) for each table row under 40% worked, worst first. */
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
