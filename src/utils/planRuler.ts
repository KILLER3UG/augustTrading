/** Geometry for the plan ruler: where entry, stop and target fall on one price
 *  axis, low on the left, drawn to scale. */
export interface PlanRuler {
    /** Entry's place on the axis, 0 to 100. The ends are the stop and the target. */
    entryPct: number;
    /** One tick per R (the entry-to-stop distance) from the entry toward the target. */
    ticks: number[];
    /** Low price first, so the labels read in the axis's own order. */
    order: readonly ['stop', 'entry', 'target'] | readonly ['target', 'entry', 'stop'];
}

/** Past this many ticks they stop being countable and become texture. */
const MAX_TICKS = 12;

/**
 * `null` when the plan cannot be drawn honestly: a missing number, or a stop or
 * target on the wrong side of the entry. The caller then shows the figures
 * alone, because a ruler that reorders a broken plan would hide the break.
 */
export const planRuler = (
    direction: string | undefined, entry: number, stop: number, target: number,
): PlanRuler | null => {
    if (![entry, stop, target].every(Number.isFinite)) return null;
    const long = direction === 'Long' && stop < entry && entry < target;
    const short = direction === 'Short' && target < entry && entry < stop;
    if (!long && !short) return null;
    const span = Math.abs(target - stop);
    const risk = Math.abs(entry - stop);
    const rewardR = Math.abs(target - entry) / risk;
    const entryPct = (long ? risk : span - risk) / span * 100;
    const step = risk / span * 100 * (long ? 1 : -1);
    const count = Math.floor(rewardR + 1e-9);
    return {
        entryPct,
        ticks: count > MAX_TICKS ? [] : Array.from({ length: count }, (_, i) => entryPct + step * (i + 1)),
        order: long ? ['stop', 'entry', 'target'] : ['target', 'entry', 'stop'],
    };
};
