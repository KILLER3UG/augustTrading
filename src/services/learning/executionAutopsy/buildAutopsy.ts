/** The trade autopsy: looks at how finished trades went and names habits that cost money. It needs no model. */
import { classifyUtcSession } from '../../../utils/utcSession';
import type { SignalRow } from '../../../types/signal';
import type { LoggedTrade } from '../../../types/trade';
import type { PaperSettledTrade } from '../../paper/paperCore';
import { describeFindings } from './autopsyFindings';
import {
    AUTOPSY_MIN_SAMPLE, IMMEDIATE_STOP_MFE_MAX_R, MFE_GIVEBACK_EXIT_MAX_R, MFE_GIVEBACK_PEAK_R,
    type AutopsyBucketStat, type ExecutionAutopsyReport, type LeakCount,
} from './autopsyReport';
import {
    autopsyRowsFromLoggedTrades, autopsyRowsFromPaperTrades, autopsyRowsFromSignals, type AutopsyRow,
} from './autopsyRows';
import { readLossBehavior } from './lossBehavior';
import { roundTo2, roundTo4 } from './rounding';

const aggregateBuckets = (
    rows: readonly AutopsyRow[],
    keyFn: (row: AutopsyRow) => string | undefined,
): AutopsyBucketStat[] => {
    const map = new Map<string, AutopsyRow[]>();
    for (const row of rows) {
        const k = keyFn(row);
        if (!k) continue;
        const list = map.get(k);
        if (list) list.push(row);
        else map.set(k, [row]);
    }
    const stats: AutopsyBucketStat[] = [];
    for (const [key, list] of map.entries()) {
        if (list.length < AUTOPSY_MIN_SAMPLE) continue;
        const wins = list.filter(r => r.outcomeR > 0).length;
        const losses = list.length - wins;
        const winRate = roundTo4(wins / list.length);
        const expectancyR = roundTo4(list.reduce((s, r) => s + r.outcomeR, 0) / list.length);
        stats.push({
            key,
            sample: list.length,
            wins,
            losses,
            winRate,
            expectancyR,
            flaggedLeak: expectancyR < -0.15 || winRate < 0.35,
        });
    }
    return stats.sort((a, b) => a.expectancyR - b.expectancyR || b.sample - a.sample);
};

type RowWithPeak = AutopsyRow & { mfeR: number };
const knowsPeak = (r: AutopsyRow): r is RowWithPeak => typeof r.mfeR === 'number';

/** Flags the leak when it happened at least `minCount` times and in at least `minRate` of the trades. */
const countLeak = (
    eligible: readonly RowWithPeak[],
    leaked: (row: RowWithPeak) => boolean,
    minCount: number,
    minRate: number,
): LeakCount => {
    const count = eligible.filter(leaked).length;
    const rate = eligible.length > 0 ? roundTo4(count / eligible.length) : null;
    return { eligible: eligible.length, count, rate, flagged: count >= minCount && rate !== null && rate >= minRate };
};

/** Null when there are no values. */
const average = (values: readonly number[], round: (v: number) => number): number | null =>
    values.length > 0 ? round(values.reduce((sum, v) => sum + v, 0) / values.length) : null;

const measureEfficiency = (rows: readonly AutopsyRow[]): ExecutionAutopsyReport['efficiency'] => {
    const avgOutcomeR = average(rows.map(r => r.outcomeR), roundTo4);
    const avgMfeR = average(rows.filter(knowsPeak).map(r => r.mfeR), roundTo4);
    const holdMinutes = rows
        .map(r => Math.max(0, (r.closedAtMs - r.openedAtMs) / 60_000))
        .filter(Number.isFinite);
    return {
        avgOutcomeR,
        avgMfeR,
        avgMaeR: average(rows.map(r => r.maeR).filter((r): r is number => typeof r === 'number'), roundTo4),
        avgHoldMinutes: average(holdMinutes, roundTo2),
        captureEfficiency: avgOutcomeR !== null && avgMfeR !== null && avgMfeR > 0 ? roundTo4(avgOutcomeR / avgMfeR) : null,
    };
};

export interface BuildAutopsyInput {
    rows?: readonly AutopsyRow[];
    signals?: readonly SignalRow[];
    paperTrades?: readonly PaperSettledTrade[];
    loggedTrades?: readonly LoggedTrade[];
}

/** All trades in the order they closed. */
const mergeRows = (input: BuildAutopsyInput): AutopsyRow[] => {
    const rows = [
        ...(input.rows ?? []),
        ...autopsyRowsFromSignals(input.signals ?? []),
        ...autopsyRowsFromPaperTrades(input.paperTrades ?? []),
    ];
    return [...rows, ...autopsyRowsFromLoggedTrades(input.loggedTrades ?? [], new Set(rows.map(r => r.id)))]
        .sort((a, b) => a.closedAtMs - b.closedAtMs || a.id.localeCompare(b.id));
};

export const buildExecutionAutopsy = (input: BuildAutopsyInput): ExecutionAutopsyReport => {
    const rows = mergeRows(input);
    const sampleCount = rows.length;
    if (sampleCount < AUTOPSY_MIN_SAMPLE) {
        return {
            sampleCount,
            sufficientSample: false,
            refusalReason: `Insufficient settled executions (N=${sampleCount} < ${AUTOPSY_MIN_SAMPLE}) — autopsy withheld until at least ${AUTOPSY_MIN_SAMPLE} trades resolve.`,
            mfeGiveback: countLeak([], () => false, 1, 1),
            immediateStopOut: countLeak([], () => false, 1, 1),
            efficiency: measureEfficiency([]),
            byRegime: [],
            bySession: [],
            byPlaybook: [],
            behavioral: readLossBehavior([]),
            findings: [],
        };
    }

    const withPeak = rows.filter(knowsPeak);
    const measured = {
        mfeGiveback: countLeak(withPeak.filter(r => r.mfeR >= MFE_GIVEBACK_PEAK_R), r => r.outcomeR <= MFE_GIVEBACK_EXIT_MAX_R, 2, 0.4),
        immediateStopOut: countLeak(withPeak.filter(r => r.isStopOut), r => r.mfeR < IMMEDIATE_STOP_MFE_MAX_R, 3, 0.6),
        efficiency: measureEfficiency(rows),
        byRegime: aggregateBuckets(rows, r => r.regime),
        bySession: aggregateBuckets(rows, r => classifyUtcSession(r.openedAtMs)),
        byPlaybook: aggregateBuckets(rows, r => r.playbook),
        behavioral: readLossBehavior(rows),
    };
    return {
        sampleCount,
        sufficientSample: true,
        refusalReason: null,
        ...measured,
        findings: describeFindings(measured),
    };
};
