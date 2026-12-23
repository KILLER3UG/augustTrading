/**
 * signalOrder — the settlement queue's ordering, as a pure function.
 *
 * `settleDueSignals` used to slice the ledger's NEWEST-first fold, so every
 * pass graded the four newest open signals and an old open one could sit
 * ungraded until the ledger's 150-cap pruned it whole — survivorship bias in
 * the accuracy numbers, shrinking the scorecard's denominator exactly where
 * the record was weakest. The oldest open rows go first; a resolved row never
 * re-enters the queue; the cap stays with the caller.
 *
 * Pure so check:contracts pins it bundled (signalService itself drags the
 * fetch layer, which no contract needs).
 */

interface OrderableSignalRow {
    status: string;
    signal: { emittedAt: number };
}

/** The rows a settlement pass should attempt, OLDEST-FIRST by emission. */
export const openSignalsOldestFirst = <T extends OrderableSignalRow>(rows: readonly T[]): T[] =>
    rows
        .filter(r => r.status === 'open')
        .sort((a, b) => a.signal.emittedAt - b.signal.emittedAt);

/**
 * The next `max` rows to work on, taking turns: never tried first, then the one
 * tried longest ago, oldest call first on a tie. A row that cannot be finished
 * (no exchange has its prices) then costs one turn instead of blocking the
 * queue. Marks the rows it returns in `triedAt`, and forgets rows that left.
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
