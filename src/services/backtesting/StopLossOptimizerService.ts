/**
 * StopLossOptimizerService
 * Records how a closed trade's stop behaved (`trackSLOutcome`): whether the stop
 * was touched, whether a 150% stop would have survived, and whether the loss was
 * a "missed win" that a slightly wider stop would have kept alive to the target.
 */

import { LoggedTrade, TradeOutcome } from '../../types';
import type { UnifiedTrainingRecord } from '../../types/training';
import type { TradeIndicatorSnapshot } from '../../types/paper';
import { parsePrice } from '../../utils/analysisUtils';
import { nearestTargetPrice } from '../../utils/riskReward';

// ============================================================================
// TYPES
// ============================================================================

export interface SLOptimization {
    // Overall recommendation
    recommendedMultiplier: number;      // e.g., 1.3 = use 130% of standard SL distance
    currentDefault: number;             // What ATR multiplier is typically used (1.0)

    // Key metrics
    totalAnalyzed: number;
    missedWinCount: number;
    missedWinRate: number;              // % of losses that were missed wins
    avgMissedWinExtraDistance: number;  // How much wider SL was needed on average (%)

    extendedZoneBreachRate: number;     // How often trades hit 150% zone

    // Kelly Metrics
    kellyScoreOriginal: number;
    kellyScoreOptimized: number;
    optimalPositionSize: number;        // Recommended fractional Kelly size (e.g. 0.3 for 30% risk)

    // Context-specific recommendations
    byFamily: Record<string, { multiplier: number; sampleSize: number; missedWinRate: number }>;
    byCoin: Record<string, { multiplier: number; sampleSize: number; missedWinRate: number }>;
    byDirection: {
        long: { multiplier: number; sampleSize: number; missedWinRate: number };
        short: { multiplier: number; sampleSize: number; missedWinRate: number };
    };

    // Confidence in recommendation
    confidence: 'high' | 'medium' | 'low';  // Based on sample size

    // UI display helpers
    hasEnoughData?: boolean;                // Whether there's enough data for meaningful recommendations
    contextRecommendations?: { context: string; recommendedMultiplier: number }[];  // Context-specific recommendations

    // AI prompt injection
    promptInjection: string;
}

export interface SLOptimizationData {
    slWasTouched: boolean;             // Did price touch original SL?
    extendedZoneBreached: boolean;     // Exceeded 150% zone?
    missedWinDueToTightSL: boolean;    // Would have won with wider SL?
    maxAdverseExcursion: number;       // Max price movement against position (%)
    minSlDistanceNeeded?: number;      // If missed win, what SL % would have saved it
    atrMultiplierUsed: number;         // ATR multiplier of original SL
}

/**
 * Track SL outcome when a trade is logged
 * Call this when recording trade outcome with price data
 */
export const trackSLOutcome = (
    trade: LoggedTrade,
    priceData: {
        minPrice: number;   // Lowest price during trade (for longs)
        maxPrice: number;   // Highest price during trade (for shorts)
    }
): SLOptimizationData | undefined => {
    if (!trade.analysis?.entryPoints?.[0]?.price || !trade.analysis?.stopLoss) {
        return undefined;
    }

    const entry = parsePrice(trade.analysis.entryPoints[0].price || '');
    const stopLoss = parsePrice(trade.analysis.stopLoss || '');
    const direction = trade.analysis.direction;

    if (!entry || !stopLoss) return undefined;

    const slDistance = Math.abs(entry - stopLoss);
    const extendedSL = direction === 'Long'
        ? entry - (slDistance * 1.5)
        : entry + (slDistance * 1.5);

    // Calculate max adverse excursion
    const adversePrice = direction === 'Long' ? priceData.minPrice : priceData.maxPrice;
    const maxAdverseExcursion = Math.abs((adversePrice - entry) / entry) * 100;

    // Determine if SL was touched
    const slWasTouched = direction === 'Long'
        ? priceData.minPrice <= stopLoss
        : priceData.maxPrice >= stopLoss;

    // Determine if extended zone was breached
    const extendedZoneBreached = direction === 'Long'
        ? priceData.minPrice <= extendedSL
        : priceData.maxPrice >= extendedSL;

    // Determine if this was a missed win. The first target the trader would
    // have taken is the NEAREST one; array order can put it second.
    const takeProfit1 = nearestTargetPrice(
        entry,
        (trade.analysis.takeProfit ?? []).map(tp => parsePrice(tp?.price ?? '')),
    );
    let hitTP = false;
    if (takeProfit1 !== null) {
        hitTP = direction === 'Long'
            ? priceData.maxPrice >= takeProfit1
            : priceData.minPrice <= takeProfit1;
    }

    const missedWinDueToTightSL = slWasTouched && !extendedZoneBreached && hitTP &&
        trade.outcome === TradeOutcome.LOSS;

    // Calculate minimum SL distance needed if missed win
    let minSlDistanceNeeded: number | undefined;
    if (missedWinDueToTightSL) {
        const worstPoint = direction === 'Long' ? priceData.minPrice : priceData.maxPrice;
        const neededDistance = Math.abs(worstPoint - entry);
        minSlDistanceNeeded = (neededDistance / entry) * 100 * 1.1; // Add 10% buffer
    }

    return {
        slWasTouched,
        extendedZoneBreached,
        missedWinDueToTightSL,
        maxAdverseExcursion,
        minSlDistanceNeeded,
        atrMultiplierUsed: 1.0 // Default, can be enhanced to track actual multiplier
    };
};

// ============================================================================
// PHASE 3: ATR STOP SWEEP, TP1-SCALE + BE-TRAIL & CHRONOLOGICAL OOS SPLIT
// ============================================================================

export type ExitPolicyId = 'hold_to_target' | 'tp1_scale_50_be_trail';

export interface StopSweepSample {
    id: string;
    atMs: number;
    realizedR: number;
    plannedRr: number;
    mfeR: number;
    /** Magnitude of max adverse excursion in original R (>= 0). */
    maeAbsR: number;
    /** Original stop distance in ATR multiples (optional; defaults to 1.0 when unknown). */
    stopInAtr: number | null;
    /** True when the trade exited via stop-loss (so in-trade MAE is right-censored at ~1R). */
    wasStoppedOut: boolean;
    /** Post-exit adverse excursion beyond the stop in original R, from `outcome.aftermath` when available. */
    postStopAdverseR: number | null;
    /** Post-exit favorable rebound beyond the stop in original R, from `outcome.aftermath` when available. */
    postStopFavorableR: number | null;
}

export interface StopSweepVariantResult {
    atrMultiplier: number;
    policy: ExitPolicyId;
    sampleSize: number;
    inSampleCount: number;
    outOfSampleCount: number;
    inSampleExpectancyR: number | null;
    outOfSampleExpectancyR: number | null;
    fullExpectancyR: number | null;
    winRatePct: number | null;
    overfitWarning: boolean;
}

export interface StopSweepReport {
    totalEligible: number;
    splitTimestampMs: number | null;
    inSampleCount: number;
    outOfSampleCount: number;
    hasEnoughData: boolean;
    variants: StopSweepVariantResult[];
    bestOutOfSample: StopSweepVariantResult | null;
}

export const MIN_SWEEP_SAMPLES = 15;
export const DEFAULT_ATR_MULTIPLIERS: readonly number[] = [1.0, 1.5, 2.0];

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const finitePos = (n: unknown): n is number => finite(n) && n > 0;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** Extract eligible samples with realized R + MFE/MAE + decision-time plannedRr (zero lookahead). */
export const extractStopSweepSamples = (records: readonly UnifiedTrainingRecord[]): StopSweepSample[] => {
    const out: StopSweepSample[] = [];
    for (const r of records) {
        if (r.outcome.resolved !== true) continue;
        const realizedR = r.outcome.realizedR;
        const mfeR = r.outcome.mfeR;
        const maeR = r.outcome.maeR;
        if (!finite(realizedR) || !finite(mfeR) || !finite(maeR)) continue;
        // Never fall back to ex-post mfeR (would leak peak future excursion as planned target)
        const plannedRr = finitePos(r.decision.plannedRr) ? r.decision.plannedRr : 1.5;
        const snap = r.decision.indicatorsAtEntry as TradeIndicatorSnapshot | null | undefined;
        const stopInAtr = snap && finitePos(snap.stopInAtr) ? snap.stopInAtr : null;
        const exitReason = String(r.outcome.exitReason ?? r.outcome.outcome ?? '').toLowerCase();
        const wasStoppedOut = exitReason === 'sl' || exitReason === 'lost' || exitReason === 'loss' || exitReason === 'liquidation';
        const aft = r.outcome.aftermath as { peakPostExitAdverseR?: unknown; peakPostExitFavorableR?: unknown } | null | undefined;
        const postStopAdverseR = aft && finite(aft.peakPostExitAdverseR) ? Math.max(0, aft.peakPostExitAdverseR) : null;
        const postStopFavorableR = aft && finite(aft.peakPostExitFavorableR) ? Math.max(0, aft.peakPostExitFavorableR) : null;
        out.push({
            id: r.id,
            atMs: r.atMs,
            realizedR,
            plannedRr,
            mfeR: Math.max(0, mfeR),
            maeAbsR: Math.abs(maeR),
            stopInAtr,
            wasStoppedOut,
            postStopAdverseR,
            postStopFavorableR,
        });
    }
    return out.sort((a, b) => a.atMs - b.atMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
};

/**
 * Deterministic what-if R for one trade under a candidate ATR stop multiplier
 * and exit policy (`hold_to_target` vs `tp1_scale_50_be_trail`).
 *
 * CONSERVATIVE BOUNDS:
 *  - Stop-first: if `hitNewStop` is true, returns `-1.0R` even when `mfeR >= 1.0`
 *    (MFE/MAE summary lacks bar-level ordering, so TP1 is never assumed first).
 *  - Right-censored stop-outs: when testing a WIDER stop (`widthRatio > 1`) on
 *    a trade that originally stopped out, we check `postStopAdverseR` from
 *    `outcome.aftermath`. If aftermath is absent, we do NOT artificially halve
 *    a censored `-1R` loss — it remains `-1.0R` conservatively.
 */
const simulateSampleR = (s: StopSweepSample, atrMult: number, policy: ExitPolicyId): number => {
    const baseAtr = s.stopInAtr ?? 1.0;
    const widthRatio = atrMult / baseAtr; // >1 wider stop, <1 tighter stop
    const newStopInOrigR = widthRatio;

    // Incorporate post-exit aftermath when widening a stop on a stopped-out trade
    let effectiveMaeR = s.maeAbsR;
    let effectiveMfeR = s.mfeR;
    if (s.wasStoppedOut && widthRatio > 1.0) {
        if (s.postStopAdverseR === null) {
            // Censored beyond original stop with no aftermath tape -> cannot claim survival
            return -1.0;
        }
        effectiveMaeR = Math.max(s.maeAbsR, 1.0 + s.postStopAdverseR);
        if (s.postStopFavorableR !== null) {
            // Rebound from -1R stop price toward entry/target
            effectiveMfeR = Math.max(s.mfeR, s.postStopFavorableR - 1.0);
        }
    }

    const hitNewStop = effectiveMaeR >= newStopInOrigR;
    const targetInOrigR = s.plannedRr;
    const hitTarget = effectiveMfeR >= targetInOrigR;

    // Conservative stop-first across BOTH policies
    if (hitNewStop) return -1.0;

    if (policy === 'tp1_scale_50_be_trail') {
        const hitTp1 = effectiveMfeR >= 1.0;
        if (hitTp1) {
            const firstHalfR = (0.5 * 1.0) / widthRatio;
            const secondHalfR = hitTarget
                ? (0.5 * targetInOrigR) / widthRatio
                : Math.max(0, (0.5 * s.realizedR) / widthRatio);
            return round3(firstHalfR + secondHalfR);
        }
        return round3(s.realizedR / widthRatio);
    }

    // hold_to_target
    if (hitTarget) return round3(targetInOrigR / widthRatio);
    return round3(s.realizedR / widthRatio);
};

const mean = (vals: readonly number[]): number | null =>
    vals.length === 0 ? null : round3(vals.reduce((a, b) => a + b, 0) / vals.length);

/**
 * Sweep ATR stop multiples (`1.0x`, `1.5x`, `2.0x`) and exit policies with a
 * strict chronological 70/30 out-of-sample split (zero timestamp overlap).
 */
export const evaluateStopAndTrailSweep = (
    records: readonly UnifiedTrainingRecord[],
    opts: { multipliers?: readonly number[]; trainRatio?: number } = {},
): StopSweepReport => {
    const samples = extractStopSweepSamples(records);
    const multipliers = opts.multipliers ?? DEFAULT_ATR_MULTIPLIERS;
    const trainRatio = Math.min(0.85, Math.max(0.5, opts.trainRatio ?? 0.7));
    const policies: readonly ExitPolicyId[] = ['hold_to_target', 'tp1_scale_50_be_trail'];

    // Chronological split ensuring zero timestamp overlap between train and test
    let splitIdx = Math.floor(samples.length * trainRatio);
    while (splitIdx > 0 && splitIdx < samples.length && samples[splitIdx - 1].atMs === samples[splitIdx].atMs) {
        splitIdx += 1;
    }
    const inSample = samples.slice(0, splitIdx);
    const outOfSample = samples.slice(splitIdx);
    const splitTimestampMs = outOfSample.length > 0 ? outOfSample[0].atMs : null;
    const hasEnoughData = samples.length >= MIN_SWEEP_SAMPLES && inSample.length >= 10 && outOfSample.length >= 5;

    const variants: StopSweepVariantResult[] = [];
    for (const atrMultiplier of multipliers) {
        for (const policy of policies) {
            const isVals = inSample.map(s => simulateSampleR(s, atrMultiplier, policy));
            const oosVals = outOfSample.map(s => simulateSampleR(s, atrMultiplier, policy));
            const fullVals = [...isVals, ...oosVals];
            const isMean = mean(isVals);
            const oosMean = mean(oosVals);
            const wins = fullVals.filter(v => v > 0).length;
            const overfitWarning = !hasEnoughData
                || (isMean !== null && oosMean !== null && isMean > 0 && oosMean <= 0);
            variants.push({
                atrMultiplier,
                policy,
                sampleSize: fullVals.length,
                inSampleCount: isVals.length,
                outOfSampleCount: oosVals.length,
                inSampleExpectancyR: isMean,
                outOfSampleExpectancyR: oosMean,
                fullExpectancyR: mean(fullVals),
                winRatePct: fullVals.length > 0 ? round2((wins / fullVals.length) * 100) : null,
                overfitWarning,
            });
        }
    }

    const bestOutOfSample = hasEnoughData
        ? [...variants]
            .filter(v => v.outOfSampleExpectancyR !== null)
            .sort((a, b) => (b.outOfSampleExpectancyR ?? -Infinity) - (a.outOfSampleExpectancyR ?? -Infinity))[0] ?? null
        : null;

    return {
        totalEligible: samples.length,
        splitTimestampMs,
        inSampleCount: inSample.length,
        outOfSampleCount: outOfSample.length,
        hasEnoughData,
        variants,
        bestOutOfSample,
    };
};

// ============================================================================
// PAPER-VS-REAL FILL & COST CALIBRATION
// ============================================================================

export interface PaperVsRealCalibration {
    status: 'insufficient' | 'calibrated';
    paperCount: number;
    realCount: number;
    paperAvgCostR: number | null;
    realAvgCostR: number | null;
    paperAvgSlippageBps: number | null;
    realAvgSlippageBps: number | null;
    paperAvgRealizedR: number | null;
    realAvgRealizedR: number | null;
    /** Real minus Paper realized R gap (negative means paper is more optimistic than real fills). */
    realMinusPaperR: number | null;
    note: string;
}

export const MIN_CALIBRATION_PER_SIDE = 3;

/** Compare paper execution assumptions against actual real exchange trade fills (apples-to-apples net R). */
export const computePaperVsRealCalibration = (trades: readonly LoggedTrade[]): PaperVsRealCalibration => {
    const settled = trades.filter(t =>
        t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS || t.outcome === TradeOutcome.BREAKEVEN,
    );
    const paper = settled.filter(t => t.simulated === true);
    const real = settled.filter(t => t.simulated !== true);

    const netROf = (t: LoggedTrade): number | undefined =>
        finite(t.netR) ? t.netR : (finite(t.realizedR) ? t.realizedR : undefined);

    const avgOf = (rows: readonly LoggedTrade[], pick: (t: LoggedTrade) => number | undefined): { mean: number | null; count: number } => {
        const vals = rows.map(pick).filter(finite);
        return {
            mean: vals.length > 0 ? round3(vals.reduce((a, b) => a + b, 0) / vals.length) : null,
            count: vals.length,
        };
    };

    const paperCost = avgOf(paper, t => t.costR);
    const realCost = avgOf(real, t => t.costR);
    const paperSlip = avgOf(paper, t => t.paper?.entryContext?.entrySlippageBps);
    const realSlip = avgOf(real, t => t.fillAssumptions?.slippageBps);
    const paperR = avgOf(paper, netROf);
    const realR = avgOf(real, netROf);

    const calibrated = paperR.count >= MIN_CALIBRATION_PER_SIDE && realR.count >= MIN_CALIBRATION_PER_SIDE;
    const realMinusPaperR = calibrated && paperR.mean !== null && realR.mean !== null
        ? round3(realR.mean - paperR.mean)
        : null;

    const note = !calibrated
        ? `Need at least ${MIN_CALIBRATION_PER_SIDE} settled real trades and ${MIN_CALIBRATION_PER_SIDE} paper trades with measured R to calibrate fill realism (have ${realR.count} real, ${paperR.count} paper).`
        : realMinusPaperR !== null && realMinusPaperR < -0.15
            ? `Real fills trail paper by ${realMinusPaperR.toFixed(2)}R/trade — widen paper slippage/fee assumptions.`
            : `Paper and real fills track within ${realMinusPaperR !== null ? `${Math.abs(realMinusPaperR).toFixed(2)}R` : 'measured bounds'}.`;

    return {
        status: calibrated ? 'calibrated' : 'insufficient',
        paperCount: paperR.count,
        realCount: realR.count,
        paperAvgCostR: paperCost.mean,
        realAvgCostR: realCost.mean,
        paperAvgSlippageBps: paperSlip.mean,
        realAvgSlippageBps: realSlip.mean,
        paperAvgRealizedR: paperR.mean,
        realAvgRealizedR: realR.mean,
        realMinusPaperR,
        note,
    };
};
