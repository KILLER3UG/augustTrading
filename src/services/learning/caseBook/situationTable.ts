/** Graded calls grouped by situation: the table a daily or weekly review reads. */
import { caseSituationKey, type TradeCase } from './tradeCase';

export interface SituationRow {
    key: string;
    n: number;
    worked: number;
    avgR: number | null;
    avgMovePct: number | null;
}

/** Rounded to two decimals. Null for an empty list. */
export const meanOf = (xs: number[]): number | null =>
    xs.length === 0 ? null : Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100;

/** Situations with fewer than `minN` calls are left out: two calls are a story, not a pattern. */
export const situationTable = (cases: readonly TradeCase[], minN = 4): SituationRow[] => {
    const groups = new Map<string, TradeCase[]>();
    for (const c of cases) {
        const key = caseSituationKey(c);
        const list = groups.get(key) ?? [];
        list.push(c);
        groups.set(key, list);
    }
    return [...groups.entries()]
        .map(([key, list]) => ({
            key,
            n: list.length,
            worked: list.filter(c => c.worked === true).length,
            avgR: meanOf(list.map(c => c.r).filter((x): x is number => typeof x === 'number')),
            avgMovePct: meanOf(list.map(c => c.movePct).filter((x): x is number => typeof x === 'number')),
        }))
        .filter(r => r.n >= minN)
        .sort((a, b) => b.n - a.n);
};
