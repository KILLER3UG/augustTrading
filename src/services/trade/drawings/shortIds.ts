/** The names `#D1`, `#D2`, … of the drawings on a coin. The number of a deleted drawing is never used again. */

import type { ChartDrawing } from './types';

/** The highest number given so far, by coin. */
const shortIdHighWater = new Map<string, number>();

const numberOf = (shortId: string | undefined): number => {
    const match = /^#D(\d+)$/.exec(shortId?.trim() ?? '');
    return match ? Number.parseInt(match[1], 10) : 0;
};

const normSym = (symbol?: string): string => (symbol || 'GLOBAL').trim().toUpperCase() || 'GLOBAL';

const highestNumber = (key: string, drawings: ReadonlyArray<Pick<ChartDrawing, 'shortId'>>): number =>
    drawings.reduce((max, d) => Math.max(max, numberOf(d.shortId)), shortIdHighWater.get(key) ?? 0);

/** The next number for a coin. */
export const allocateDrawingShortId = (
    symbol?: string,
    existing: ReadonlyArray<Pick<ChartDrawing, 'shortId'>> = [],
): string => {
    const key = normSym(symbol);
    const next = highestNumber(key, existing) + 1;
    shortIdHighWater.set(key, next);
    return `#D${next}`;
};

/** Gives a number to each drawing without one. The others keep theirs. */
export const ensureStableShortIds = <T extends ChartDrawing>(
    drawings: ReadonlyArray<T>,
    symbol?: string,
): T[] => {
    const key = normSym(symbol);
    let maxNum = highestNumber(key, drawings);
    shortIdHighWater.set(key, maxNum);
    let changed = false;
    const out = drawings.map(d => {
        if (numberOf(d.shortId) > 0) return d;
        changed = true;
        maxNum += 1;
        shortIdHighWater.set(key, maxNum);
        return { ...d, shortId: `#D${maxNum}` };
    });
    return changed ? out : (drawings as T[]);
};

export const __resetShortIdCountersForTests = (): void => {
    shortIdHighWater.clear();
};
