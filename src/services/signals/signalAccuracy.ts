/**
 * Shows whether the signals add anything. A hit rate alone says little, because any stop and target hit sometimes. So each
 * signal is compared with its base rate: the same distances and the same time, entered at every bar of the same prices.
 *
 * The base rate is worked out when the signal is graded, and saved with it.
 *  - It enters at once, while a signal may wait for a better price, so it is hard to beat.
 *  - Both hit rates leave out costs.
 *  - The base rate of one signal describes that signal only. `MIN_ACCURACY_FILLS` is for the whole group.
 */

import type { SignalBaseRate, SignalRecord, SignalRow } from '../../types/signal';
import {
    calibrateByDimensions,
    excursionSummary,
    fillRealismSummary,
    type FillRealism,
    type SignalCalibrationBucket,
} from './signalCalibration';
import { resolveSignal, SIGNAL_BAR_MS, type SignalCandle } from './signalResolver';

export { calibrateByDimensions, type SignalCalibrationBucket };

/** With fewer entered signals the result is called thin and proves nothing: at 20, chance alone moves a hit rate by about 11 points. */
export const MIN_ACCURACY_FILLS = 20;

/** The range the true hit rate is likely in (95% Wilson interval). Unlike the simple formula, it stays between 0 and 1 for few signals. */
export const wilsonInterval95 = (wins: number, n: number): { low: number; high: number } | null => {
    if (!(n > 0) || !(wins >= 0) || wins > n) return null;
    const z = 1.959963984540054;
    const p = wins / n;
    const denom = 1 + (z * z) / n;
    const center = (p + (z * z) / (2 * n)) / denom;
    const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
    return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
};

export interface SignalScorecard {
    fills: number;
    thin: boolean;
    hitRate: number | null;
    baseRate: number | null;
    /** The hit rate minus the base rate. */
    lift: number | null;
    expectancyR: number | null;
    ambiguityRate: number | null;
    /** The average win divided by the average loss, in R. Null without at least one of each. */
    slugging: number | null;
    /** The likely range of the hit rate. Null when nothing was entered. */
    hitCi: { low: number; high: number } | null;
    /** How far the real prices were from the assumed entry and exit. The other numbers here assume the exact price was filled. */
    fillRealism: FillRealism;
    /** The average best and worst point of a trade in R. Null when none was recorded. */
    meanMfeR?: number | null;
    meanMaeR?: number | null;
    /** Whether August beats a simple rule without a model. */
    vsRule: VsRuleVerdict;
}

/**
 * Compares each signal with what the fixed rule in `baselineLane` made on the same prices, so the market itself cancels
 * out. August wins or loses the comparison only when the whole 95% range of the average difference is on one side of
 * zero. With fewer pairs than this the answer is `thin`.
 */
export const MIN_RULE_PAIRS = 20;
export interface VsRuleVerdict {
    n: number;
    modelR: number | null;
    ruleR: number | null;
    diffR: number | null;
    ci: { low: number; high: number } | null;
    verdict: 'thin' | 'beats_rule' | 'loses_to_rule' | 'cannot_tell';
}

/** The t values for a 95% range, by degrees of freedom. 1.96 from 120 up. */
const T95: Record<number, number> = { 19: 2.093, 24: 2.064, 29: 2.045, 39: 2.023, 59: 2.001, 119: 1.98 };
const tCrit95 = (df: number): number => {
    const keys = Object.keys(T95).map(Number).sort((a, b) => a - b);
    for (const k of keys) if (df <= k) return T95[k];
    return 1.96;
};

export const compareToRule = (rows: readonly SignalRow[]): VsRuleVerdict => {
    const pairs = rows
        .filter(r => r.status === 'won' || r.status === 'lost' || r.status === 'expired')
        .map(r => ({ model: r.resolution?.outcomeR, rule: r.resolution?.base?.ruleExpectancyR }))
        .filter((p): p is { model: number; rule: number } =>
            typeof p.model === 'number' && Number.isFinite(p.model)
            && typeof p.rule === 'number' && Number.isFinite(p.rule));
    const n = pairs.length;
    if (n === 0) return { n, modelR: null, ruleR: null, diffR: null, ci: null, verdict: 'thin' };
    const modelR = pairs.reduce((a, p) => a + p.model, 0) / n;
    const ruleR = pairs.reduce((a, p) => a + p.rule, 0) / n;
    const diffs = pairs.map(p => p.model - p.rule);
    const diffR = diffs.reduce((a, b) => a + b, 0) / n;
    if (n < MIN_RULE_PAIRS) return { n, modelR, ruleR, diffR, ci: null, verdict: 'thin' };
    const sd = Math.sqrt(diffs.reduce((a, d) => a + (d - diffR) ** 2, 0) / (n - 1));
    const half = tCrit95(n - 1) * (sd / Math.sqrt(n));
    const ci = { low: diffR - half, high: diffR + half };
    const verdict = ci.low > 0 ? 'beats_rule' : ci.high < 0 ? 'loses_to_rule' : 'cannot_tell';
    return { n, modelR, ruleR, diffR, ci, verdict };
};

/** What the same levels would have done when entered at every bar. Null when no bar can be graded. */
export const baseRateFor = (
    signal: Pick<SignalRecord, 'direction' | 'entry' | 'stop' | 'target' | 'emittedAt' | 'expiresAt'>,
    candles: readonly SignalCandle[],
): SignalBaseRate | null => {
    if (candles.length < 3) return null;
    const riskPct = Math.abs(signal.entry - signal.stop) / signal.entry;
    const rewardPct = Math.abs(signal.target - signal.entry) / signal.entry;
    const duration = signal.expiresAt - signal.emittedAt;
    if (!(riskPct > 0) || !(rewardPct > 0) || !(duration > 0)) return null;
    let samples = 0;
    let wins = 0;
    for (let i = 0; i < candles.length; i += 1) {
        // Enters at the open of the next bar, the first price a trader could really get. This bar's own range must not
        // count, and its close as a limit price would never fill after a gap.
        const next = candles[i + 1];
        if (!next || !(next.open > 0)) continue;
        const entry = next.open;
        const emittedAt = next.time;
        const stop = signal.direction === 'long' ? entry * (1 - riskPct) : entry * (1 + riskPct);
        const target = signal.direction === 'long' ? entry * (1 + rewardPct) : entry * (1 - rewardPct);
        const draft = resolveSignal(
            {
                direction: signal.direction,
                entry, stop, target,
                emittedAt,
                expiresAt: emittedAt + duration,
            },
            candles,
            [],
            emittedAt + duration,
        );
        // The prices stop before this entry could end, so it does not count. Counting it would look like a loss.
        if (!draft || (draft.status === 'never_triggered' && draft.usedBarTimes.length === 0)) continue;
        samples += 1;
        if (draft.status === 'won') wins += 1;
    }
    if (samples === 0) return null;
    return {
        samples,
        hitRate: wins / samples,
        horizonBars: Math.round(duration / SIGNAL_BAR_MS),
        riskPct,
        rewardPct,
    };
};

const mean = (xs: readonly number[]): number | null =>
    xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;

/** The results of a group of signals. An expired trade counts as entered. */
export const scoreSignals = (rows: readonly SignalRow[]): SignalScorecard => {
    const fills = rows.filter(r => r.status === 'won' || r.status === 'lost' || r.status === 'expired');
    const wins = fills.filter(r => r.status === 'won');
    const hitRate = fills.length > 0 ? wins.length / fills.length : null;
    const bases = fills
        .map(r => r.resolution?.base?.hitRate)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const baseRate = mean(bases);
    const rs = fills
        .map(r => r.resolution?.outcomeR)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const ambiguous = fills.filter(r => r.resolution?.ambiguous).length;
    // After costs, because the trader pays them.
    const winRs = wins
        .map(r => r.resolution?.outcomeR)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const lossRs = fills
        .filter(r => r.status === 'lost')
        .map(r => r.resolution?.outcomeR)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const meanWinR = mean(winRs);
    const meanLossR = mean(lossRs);
    const slugging = meanWinR !== null && meanLossR !== null && meanLossR < 0
        ? meanWinR / Math.abs(meanLossR)
        : null;
    return {
        fills: fills.length,
        thin: fills.length < MIN_ACCURACY_FILLS,
        hitRate,
        baseRate,
        lift: hitRate !== null && baseRate !== null ? hitRate - baseRate : null,
        expectancyR: mean(rs),
        ambiguityRate: fills.length > 0 ? ambiguous / fills.length : null,
        slugging,
        hitCi: hitRate !== null ? wilsonInterval95(wins.length, fills.length) : null,
        // Uses the same signals, and has its own minimum number.
        fillRealism: fillRealismSummary(fills),
        vsRule: compareToRule(fills),
        meanMfeR: excursionSummary(fills).meanMfeR,
        meanMaeR: excursionSummary(fills).meanMaeR,
    };
};
