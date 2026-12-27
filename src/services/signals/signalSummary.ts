import type { SignalRow, SignalSummary } from '../../types/signal';

/** Null for an empty list. An average of nothing must not show as 0R. */
const mean = (values: readonly number[]): number | null =>
    values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The numbers at the top of the signal list. A signal that was never entered risked nothing, so it is not a loss. */
export const summariseSignals = (rows: readonly SignalRow[]): SignalSummary => {
    const count = (status: SignalRow['status']): number => rows.filter(r => r.status === status).length;
    const [open, won, lost, expired, neverTriggered] = [
        count('open'), count('won'), count('lost'), count('expired'), count('never_triggered'),
    ];
    const entered = won + lost + expired;
    /** Entered signals with a measured result. */
    const graded = rows.flatMap(({ status, resolution, gate }) =>
        status !== 'open' && status !== 'never_triggered' && isNumber(resolution?.outcomeR) ? [{ resolution, gate }] : []);
    const averageR = (list: typeof graded): number | null => mean(list.map(r => r.resolution.outcomeR));

    const hitRate = entered > 0 ? won / entered : null;
    const baseRate = mean(graded.map(r => r.resolution.base?.hitRate).filter(isNumber));
    return {
        emitted: rows.length,
        open, won, lost, expired, neverTriggered,
        hitRate,
        expectancyR: averageR(graded),
        ambiguityRate: entered > 0 ? graded.filter(r => r.resolution.ambiguous).length / entered : null,
        baseRate,
        lift: hitRate !== null && baseRate !== null ? hitRate - baseRate : null,
        shadowRefusedR: averageR(graded.filter(r => r.gate?.status === 'refused')),
        shadowPassedR: averageR(graded.filter(r => r.gate?.status === 'pass')),
    };
};
