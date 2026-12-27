/** Finds past calls like the one about to be made, and tells whether they say anything new. */
import { wilsonInterval95 } from '../../signals/signalAccuracy';
import { meanOf } from './situationTable';
import { coinOf, type CaseKind, type CaseSituation, type TradeCase } from './tradeCase';

export interface CaseQuery {
    coin?: string;
    dir: 'long' | 'short';
    situation: CaseSituation;
}

/** Points for each thing two calls share. The coin and the playbook are what a trader remembers best. */
const SIMILARITY_WEIGHTS = { coin: 3, playbook: 3, regime: 2, htfAligned: 1, session: 1 } as const;
/** A past call needs this many points to count as similar. */
export const MIN_SIMILARITY = 3;

/** -1 when the direction differs: a past long says nothing about a short. */
export const caseSimilarity = (c: TradeCase, q: CaseQuery): number => {
    if (c.dir !== q.dir) return -1;
    let s = 0;
    if (q.coin && c.coin === coinOf(q.coin)) s += SIMILARITY_WEIGHTS.coin;
    const a = c.situation;
    const b = q.situation;
    if (a.playbook && b.playbook && a.playbook === b.playbook) s += SIMILARITY_WEIGHTS.playbook;
    if (a.regime && b.regime && a.regime === b.regime) s += SIMILARITY_WEIGHTS.regime;
    if (typeof a.htfAligned === 'boolean' && a.htfAligned === b.htfAligned) s += SIMILARITY_WEIGHTS.htfAligned;
    if (a.session && b.session && a.session === b.session) s += SIMILARITY_WEIGHTS.session;
    return s;
};

export interface RecallSummary {
    n: number;
    /** How many went the called way. */
    worked: number;
    avgR: number | null;
    avgMovePct: number | null;
    byKind: Record<CaseKind, number>;
    /** The three closest, best match first. */
    top: (TradeCase & { similarity: number })[];
    /** All graded calls in the same direction. */
    base: { worked: number; n: number };
}

/** How often any call in this direction worked, whatever the situation. */
const directionBaseRate = (cases: readonly TradeCase[], dir: 'long' | 'short'): { worked: number; n: number } => {
    const same = cases.filter(c => c.dir === dir && c.worked !== null);
    return { worked: same.filter(c => c.worked === true).length, n: same.length };
};

export const similarCases = (cases: readonly TradeCase[], q: CaseQuery, limit = 30): RecallSummary => {
    const matched = cases
        .map(c => ({ ...c, similarity: caseSimilarity(c, q) }))
        .filter(c => c.similarity >= MIN_SIMILARITY)
        .sort((a, b) => b.similarity - a.similarity || b.at - a.at)
        .slice(0, limit);
    const byKind: Record<CaseKind, number> = { signal: 0, decline: 0, candidate: 0 };
    for (const c of matched) byKind[c.kind] += 1;
    return {
        n: matched.length,
        worked: matched.filter(c => c.worked === true).length,
        avgR: meanOf(matched.map(c => c.r).filter((x): x is number => typeof x === 'number')),
        avgMovePct: meanOf(matched.map(c => c.movePct).filter((x): x is number => typeof x === 'number')),
        byKind,
        top: matched.slice(0, 3),
        base: directionBaseRate(cases, q.dir),
    };
};

/**
 * True when the similar calls did clearly better or worse than all calls in that direction, beyond what chance
 * explains (95% Wilson interval). Otherwise the record tells the model nothing new.
 */
export const recordDiffersFromBase = (
    s: { worked: number; n: number },
    base: { worked: number; n: number },
): boolean => {
    if (s.n <= 0 || base.n <= 0) return false;
    const ci = wilsonInterval95(s.worked, s.n);
    if (!ci) return false;
    const p = base.worked / base.n;
    return p < ci.low || p > ci.high;
};

/** How many imaginary average calls the record is mixed with. Same as `shrunkWinRate` in ModelPerformanceService. */
export const RECALL_SHRINK_PRIOR = 10;

/** The similar calls' hit rate, pulled towards the overall rate. Three calls barely move it, thirty can. */
export const shrunkRecordRate = (
    s: { worked: number; n: number },
    base: { worked: number; n: number },
    prior: number = RECALL_SHRINK_PRIOR,
): number => {
    const p = (base.worked + 1) / (base.n + 2);
    return (s.worked + prior * p) / (s.n + prior);
};
