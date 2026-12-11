/**
 * signalAccuracy — the fold that makes the signal ledger mean something.
 *
 * A hit rate alone is not accuracy: every bracket geometry has a hit rate you
 * would get by entering at a RANDOM time. So each resolution carries its own
 * baseline — the SAME risk/reward percentages and the SAME time to expiry,
 * entered at every bar of the same tape, resolved by the same resolver. The
 * signal's hit rate minus that base rate is the only honest "did the read add
 * anything" number this phase can produce.
 *
 * Base rates are computed at settlement (where the tape already is) and stored
 * on the resolution, so the feed needs no network and an old resolution keeps
 * the baseline it was graded against.
 *
 * Deliberate limits, stated so they are not mistaken for completeness:
 *  · the baseline enters at each bar's CLOSE (immediate fill); a signal that
 *    waits for a pullback is compared against an always-in trader, which is
 *    the harder baseline;
 *  · no costs enter the base rate — both sides are gross hit rates;
 *  · the sample floor (`MIN_ACCURACY_FILLS`) is per SIGNAL SET, not per signal;
 *    one resolution's base is descriptive, not a measured edge.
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

/** Below this many filled signals the scorecard says THIN and the desk must
 *  not claim an edge. 20 is the smallest count where a 10-point lift is not
 *  pure noise at this hit-rate range (0.5 ± ~0.22 at 1σ). */
export const MIN_ACCURACY_FILLS = 20;

/** The 95% Wilson score interval on a binomial proportion. Chosen over the
 *  naive ±1.96·√(p(1−p)/n) because it stays inside [0,1] at small n — exactly
 *  the regime this ledger lives in. */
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
    /** hitRate − baseRate, probability points. */
    lift: number | null;
    expectancyR: number | null;
    ambiguityRate: number | null;
    /** Mean winning outcomeR over |mean losing outcomeR| — how big the wins
     *  are relative to the losses. Null unless BOTH sides have fills; a
     *  one-sided sample has no slugging, not an infinite one. */
    slugging: number | null;
    /** 95% Wilson interval on hitRate. Null when nothing has filled. A wide
     *  interval IS the honest display at small samples. */
    hitCi: { low: number; high: number } | null;
    /** How far the assumed entry and exit fills sat from the bar the resolver
     *  actually saw. Every other number on this card is priced as if the level
     *  printed; this is the measurement of how often it did not. `n` is the
     *  fill count it was computed from — `0` means nothing has filled yet, and
     *  the means are null rather than zero. */
    fillRealism: FillRealism;
    /** Mean peak favorable / adverse excursion in R across fills carrying
     *  excursion readings. Null when no fill has recorded them. */
    meanMfeR?: number | null;
    meanMaeR?: number | null;
    /** O-08: does the desk beat a rule with no model at all? */
    vsRule: VsRuleVerdict;
}

/**
 * O-08, the paired comparison. Each filled call carries the fixed rule's mean
 * net R on the SAME tape (baselineLane, resolved by the same resolver), so the
 * per-call difference `outcomeR − ruleExpectancyR` controls for the market the
 * call was made in. The verdict reads the 95 % interval on the mean
 * difference, declared before any run: low > 0 → the desk beats the rule;
 * high < 0 → the rule beats the desk; otherwise it cannot tell. Under
 * `MIN_RULE_PAIRS` pairs the verdict is `thin` — no interval is drawn.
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

/** Two-sided 95 % t critical value; exact for the small df a ledger lives at,
 *  1.96 from df 120. */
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

/**
 * What the same levels would have done entering at every bar of this tape.
 * Null when the bracket has no risk/reward distance or no bar resolves with
 * enough future tape to be a sample.
 */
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
        // The sample is a MARKET entry right after this bar: the first price a
        // trader could actually get is the NEXT bar's open. Stamping the bar's
        // own open time let the resolver grade the range that produced the
        // close (lookahead), and keeping entry = close made it a LIMIT order
        // that a gapping tape never fills.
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
        // A null draft means the tape does not extend past this entry's
        // expiry. A never-triggered draft with NO evaluated bar is the same
        // truncated tape: it never had a full evaluation window, so it is not
        // a sample (counting it would score the truncation as a loss).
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

/** The same fill definition the feed uses: won / (won + lost + expired). */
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
    // Slugging reads NET outcomeR, so it answers "do the wins pay for the
    // losses AND the costs" — the question the trader actually asks.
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
        // Same fill set, second reader. Handed the ALREADY-filtered rows: the
        // helper filters identically, so passing these or `rows` cannot produce
        // two different denominators — and the floor it applies is its own,
        // because a mean over three gaps is a rumour.
        fillRealism: fillRealismSummary(fills),
        vsRule: compareToRule(fills),
        meanMfeR: excursionSummary(fills).meanMfeR,
        meanMaeR: excursionSummary(fills).meanMaeR,
    };
};
