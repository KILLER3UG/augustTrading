/**
 * The planned risk/reward ratio: the distance to the target nearest the entry, divided by the distance to the stop. The
 * order in which the targets are listed doesn't matter.
 * What a trade really made is something else: see `realizedRFromPrices` in `outcomeEngine.ts`.
 */

import { sanitizeLevelOrdering } from './levelOrder';
import { parsePrice } from './parsePrice';

const finiteOrNull = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

/** Null without a usable target. */
export const firstTargetDistance = (
    entry: number,
    takeProfits: Array<number | null | undefined>,
): number | null => {
    const distances = takeProfits
        .map(finiteOrNull)
        .filter((tp): tp is number => tp !== null && tp > 0)
        .map(tp => Math.abs(tp - entry))
        .filter(d => d > 0);
    return distances.length > 0 ? Math.min(...distances) : null;
};

/** The target nearest the entry. Null without one. A target on the entry is no target. */
export const nearestTargetPrice = (
    entry: number,
    takeProfits: Array<number | null | undefined>,
): number | null => {
    let best: number | null = null;
    let bestDistance = Infinity;
    for (const raw of takeProfits) {
        const tp = finiteOrNull(raw);
        // A negative price would look like a huge reward on a short.
        if (tp === null || tp <= 0) continue;
        const distance = Math.abs(tp - entry);
        if (distance <= 0 || distance >= bestDistance) continue;
        bestDistance = distance;
        best = tp;
    }
    return best;
};

/**
 * Nearest first, the order in which the price reaches them. Missing levels, doubles and targets on the entry are left
 * out.
 */
export const targetsByDistance = (
    entry: unknown,
    takeProfits: Array<number | null | undefined>,
): number[] => {
    const e = finiteOrNull(entry);
    if (e === null) return [];
    const seen = new Set<number>();
    return takeProfits
        .map(finiteOrNull)
        .filter((tp): tp is number => tp !== null)
        .filter(tp => Math.abs(tp - e) > 0)
        .filter(tp => { if (seen.has(tp)) return false; seen.add(tp); return true; })
        .sort((a, b) => Math.abs(a - e) - Math.abs(b - e));
};

export interface RiskRewardInput {
    entry: unknown;
    stopLoss: unknown;
    takeProfits: Array<number | null | undefined>;
}

/** Reward divided by risk, with two decimals. 0 when it can't be worked out. */
export const plannedRiskReward = (input: RiskRewardInput): number => {
    const entry = finiteOrNull(input.entry);
    const stop = finiteOrNull(input.stopLoss);
    if (entry === null || stop === null) return 0;

    const risk = Math.abs(entry - stop);
    if (risk <= 0) return 0;

    const reward = firstTargetDistance(entry, input.takeProfits);
    if (reward === null) return 0;

    return Math.round((reward / risk) * 100) / 100;
};

/** A neutral plan has no wrong side. */
export type PlannedRiskDirection = 'Long' | 'Short';

export interface SignedPlannedRiskReward {
    /** The same number as `plannedRiskReward`. 0 when the plan is the wrong way round or can't be measured. */
    ratio: number;
    /** Distance from the entry to the stop. */
    risk: number;
    /** Distance from the entry to the nearest target. */
    reward: number;
    /**
     * The stop or the nearest target is on the wrong side. Such a plan is refused. Repairing it would judge a plan that
     * the trader never stated.
     */
    inverted: boolean;
    orderingValid: boolean;
    /** From `sanitizeLevelOrdering`. Empty when the order was right. */
    fixes: string[];
}

/**
 * Like `plannedRiskReward`, but it also says whether the stop and the nearest target are on the right side of the
 * entry. For a plan that is the right way round, both give the same ratio.
 */
export const plannedRiskRewardSigned = (input: {
    entry: number;
    stopLoss: number;
    takeProfits: Array<number | null | undefined>;
    direction: PlannedRiskDirection;
}): SignedPlannedRiskReward => {
    const entry = finiteOrNull(input.entry);
    const stop = finiteOrNull(input.stopLoss);
    const blank: SignedPlannedRiskReward = {
        ratio: 0, risk: 0, reward: 0, inverted: false, orderingValid: true, fixes: [],
    };
    if (entry === null || stop === null) return blank;

    const usable = input.takeProfits
        .map(finiteOrNull)
        .filter((tp): tp is number => tp !== null && tp > 0);
    const target = nearestTargetPrice(entry, usable);
    const isLong = input.direction === 'Long';

    // Negative when the level is on the wrong side.
    const risk = isLong ? entry - stop : stop - entry;
    const reward = target === null ? 0 : (isLong ? target - entry : entry - target);
    const riskMagnitude = Math.abs(risk);
    const rewardMagnitude = Math.abs(reward);

    // Only the chosen target is checked, so a plan that lists its furthest target first isn't refused. Without a usable
    // target the whole list is passed, so that a target on the entry is still reported.
    const order = sanitizeLevelOrdering(
        input.direction,
        entry,
        stop,
        target === null ? usable : [target],
    );
    const inverted = !order.ok;

    const ratio = !inverted && riskMagnitude > 0 && rewardMagnitude > 0
        ? Math.round((rewardMagnitude / riskMagnitude) * 100) / 100
        : 0;

    return {
        ratio,
        risk: riskMagnitude,
        reward: rewardMagnitude,
        inverted,
        orderingValid: order.ok,
        fixes: order.fixes,
    };
};

export const riskRewardDistances = (input: {
    entry: number;
    stopLoss: number;
    takeProfits: Array<number | null | undefined>;
}): { risk: number; reward: number; ratio: number } => {
    const risk = Math.abs(input.entry - input.stopLoss);
    const reward = firstTargetDistance(input.entry, input.takeProfits) ?? 0;
    return {
        risk,
        reward,
        ratio: risk > 0 && reward > 0 ? Math.round((reward / risk) * 100) / 100 : 0,
    };
};

export interface AnalysisLevelsForRr {
    direction?: string;
    rrRatio?: number | null;
    entryPoints?: Array<{ price?: string } | null | undefined>;
    stopLoss?: string;
    takeProfit?: Array<{ price?: string } | null | undefined>;
}

/**
 * Uses the saved `rrRatio` when there is one, also when it is 0. Otherwise works it out from the first entry, the stop
 * and the nearest target. Undefined when that is not possible.
 */
export const plannedRiskRewardFromAnalysis = (
    analysis: AnalysisLevelsForRr | null | undefined,
): number | undefined => {
    if (!analysis) return undefined;
    if (typeof analysis.rrRatio === 'number' && Number.isFinite(analysis.rrRatio)) {
        return analysis.rrRatio > 0 ? analysis.rrRatio : undefined;
    }
    if (analysis.direction !== 'Long' && analysis.direction !== 'Short') return undefined;
    const entry = parsePrice(analysis.entryPoints?.[0]?.price ?? '');
    const stopLoss = parsePrice(analysis.stopLoss ?? '');
    if (!Number.isFinite(entry) || !Number.isFinite(stopLoss) || entry <= 0 || stopLoss <= 0) {
        return undefined;
    }
    const rawTargets = Array.isArray(analysis.takeProfit) ? analysis.takeProfit : [];
    const takeProfits = rawTargets
        .map(tp => parsePrice(tp?.price ?? ''))
        .filter(n => Number.isFinite(n) && n > 0);
    if (takeProfits.length === 0) return undefined;
    const { ratio } = plannedRiskRewardSigned({
        entry,
        stopLoss,
        takeProfits,
        direction: analysis.direction,
    });
    return ratio > 0 ? ratio : undefined;
};

/** Such as `2.4:1`, reward first. The caller picks the decimals. */
export const fmtRiskReward = (ratio: number, digits: number): string =>
    Number.isFinite(ratio) ? `${ratio.toFixed(digits)}:1` : '—';

/** What a trade made, as a multiple of its risk. It has no `:1`, so nobody reads it as a planned ratio. */
export const fmtRMultiple = (r: number): string =>
    Number.isFinite(r) ? r.toFixed(2) : '—';

/** Such as `+1.80R` or `-0.45R`. */
export const fmtSignedR = (r: number): string =>
    Number.isFinite(r) ? `${r >= 0 ? '+' : ''}${r.toFixed(2)}R` : '—';
