/** Which signals are graded next. The oldest go first: the list drops old signals, and dropping them ungraded would leave them
 *  out of the results. */

interface OrderableSignalRow {
    status: string;
    signal: { emittedAt: number };
}

/** The open signals, oldest first. */
export const openSignalsOldestFirst = <T extends OrderableSignalRow>(rows: readonly T[]): T[] =>
    rows
        .filter(r => r.status === 'open')
        .sort((a, b) => a.signal.emittedAt - b.signal.emittedAt);

/**
 * The next `max` rows, taking turns: never tried first, then the one tried longest ago. This way a row that cannot be
 * graded does not block the others. Notes the time in `triedAt` and forgets rows that are gone.
 */
export const takeTurn = <T>(
    rows: readonly T[],
    keyOf: (row: T) => { id: string; emittedAt: number },
    triedAt: Map<string, number>,
    max: number,
    now: number,
): T[] => {
    const waiting = new Set(rows.map(r => keyOf(r).id));
    for (const id of triedAt.keys()) if (!waiting.has(id)) triedAt.delete(id);
    const next = [...rows]
        .sort((a, b) => (triedAt.get(keyOf(a).id) ?? 0) - (triedAt.get(keyOf(b).id) ?? 0) || keyOf(a).emittedAt - keyOf(b).emittedAt)
        .slice(0, max);
    for (const row of next) triedAt.set(keyOf(row).id, now);
    return next;
};
