/**
 * How sure a model is, in four levels that say what evidence there is. The same text is in the tool `emit_signal`.
 * Another number is refused, not moved to the nearest, or the record would be wrong. It allows and blocks nothing.
 */

export type Conviction = 1 | 2 | 3 | 4;

const CONVICTION_RUBRIC: Record<Conviction, string> = {
    1: 'One timeframe leans; the levels are untested and the derivatives read is neutral or absent.',
    2: 'Structure and one confirming level agree; derivatives are neutral.',
    3: 'Structure, levels and derivatives all agree, and no higher timeframe opposes the direction.',
    4: 'The whole checklist agrees AND the invalidation is a defined, near level — the call is falsifiable within the expiry.',
};

export const parseConviction = (value: unknown): Conviction | null => {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 4) return null;
    return n as Conviction;
};

export const convictionLabel = (conviction: Conviction): string => CONVICTION_RUBRIC[conviction];
