/** Finds mistakes that happened more than once. */

import { mistakesOf, type FinishedTrade } from './finishedTrades';
import type { MistakeEvidence, MistakeKind } from './types';

/** One loss can be bad luck. The same mistake has to happen twice. */
export const MIN_REPEATS = 2;
/** A set of notes is only blamed after this many trades … */
const RECIPE_MIN_FILLS = 4;
/** … and when its win rate is this far below the average (0.1 = 10 percentage points). */
const RECIPE_GAP = 0.10;

export interface RepeatedMistake {
    kind: MistakeKind;
    /** Newest first. */
    evidence: MistakeEvidence[];
    lastAt: number;
    /** The UTC days on which it happened. */
    sessionSpread: string[];
    /** Only for `recipe-blindspot`. */
    recipeStats?: { recipeId: string; fills: number; hitRate: number; baseRate: number };
}

const factOf = (trade: FinishedTrade, kind: MistakeKind): string => {
    const head = `${trade.coin} ${trade.direction}`;
    switch (kind) {
        case 'entry-slippage':
            return `${head}: filled ${((trade.entryOpenR ?? 0) * -1).toFixed(2)}R worse than the assumed entry at the trigger bar's open`;
        case 'stop-gap':
            return `${head}: the exit bar opened beyond the stop — the fill cost more than 1R (gap-adjusted)`;
        case 'stop-swept':
            return `${head}: the stop was touched and price still reached the target`;
        case 'regime-trap':
            return `${head}: entered in ${trade.regimeAtEntry} with ${(trade.maeR ?? 0).toFixed(2)}R adverse excursion — the regime read named the noise`;
        case 'schema-gap':
            return `${head}: entered with no market-schema index for the coin — units/funding/regime conventions unread`;
        case 'recipe-blindspot':
            return `${head}: a ${trade.recipeId ?? '?'}-context fill that lost`;
    }
};

const toEvidence = (trade: FinishedTrade, kind: MistakeKind): MistakeEvidence => ({
    id: trade.id,
    source: trade.source,
    outcome: trade.source === 'journal' ? 'LOSS' : 'loss',
    at: trade.at,
    fact: factOf(trade, kind),
});

const daysOf = (trades: FinishedTrade[]): string[] => [...new Set(trades.map(t => t.sessionKey))].sort();

const groupBy = <K>(trades: FinishedTrade[], keysOf: (trade: FinishedTrade) => K[]): Map<K, FinishedTrade[]> => {
    const groups = new Map<K, FinishedTrade[]>();
    for (const trade of trades) {
        for (const key of keysOf(trade)) groups.set(key, [...(groups.get(key) ?? []), trade]);
    }
    return groups;
};

const hitRateOf = (trades: FinishedTrade[]): number => trades.filter(t => t.won).length / trades.length;

/** Sets of notes whose trades won clearly less often than the average. */
const weakRecipes = (trades: FinishedTrade[]): RepeatedMistake[] => {
    const baseRate = hitRateOf(trades);
    const byRecipe = groupBy(trades, t => (t.recipeId ? [t.recipeId] : []));
    return [...byRecipe].flatMap(([recipeId, fills]) => {
        const hitRate = hitRateOf(fills);
        const losses = fills.filter(t => !t.won);
        const isWeak = fills.length >= RECIPE_MIN_FILLS && hitRate <= baseRate - RECIPE_GAP && losses.length >= MIN_REPEATS;
        return isWeak ? [{
            kind: 'recipe-blindspot' as const,
            evidence: losses.map(t => toEvidence(t, 'recipe-blindspot')),
            lastAt: fills[0].at,
            sessionSpread: daysOf(fills),
            recipeStats: { recipeId, fills: fills.length, hitRate, baseRate },
        }] : [];
    });
};

/** Newest first. `trades` must be newest first too. */
export const findRepeatedMistakes = (trades: FinishedTrade[]): RepeatedMistake[] => {
    const repeated = [...groupBy(trades, mistakesOf)]
        .filter(([, found]) => found.length >= MIN_REPEATS)
        .map(([kind, found]) => ({
            kind,
            evidence: found.map(t => toEvidence(t, kind)),
            lastAt: found[0].at,
            sessionSpread: daysOf(found),
        }));
    return [...repeated, ...weakRecipes(trades)].sort((a, b) => b.lastAt - a.lastAt);
};

export const countMistakes = (trades: FinishedTrade[]): Partial<Record<MistakeKind, number>> =>
    Object.fromEntries([...groupBy(trades, mistakesOf)].map(([kind, found]) => [kind, found.length]));
