/** Follows a trade along one simulated price path until it reaches the stop or a target. */

import { targetsByDistance } from '../../../utils/riskReward';

export interface TradeSetup {
    entry: number;
    stopLoss: number;
    /** Up to three count, nearest first. */
    takeProfits: number[];
    direction: 'Long' | 'Short';
}

/** TIMEOUT means that the path ended before the stop or a target. */
export type Outcome = 'TP1' | 'TP2' | 'TP3' | 'SL' | 'TIMEOUT';
const TARGET_NAMES = ['TP1', 'TP2', 'TP3'] as const;

export interface PathResult {
    outcome: Outcome;
    pnlPercent: number;
    /** The furthest that price went against the trade, in percent of the entry. */
    maxDrawdown: number;
    stepsToOutcome: number;
}

/** How much price moves in one step of this path, as a fraction. */
const stepVolatility = (path: readonly number[]): number => {
    const flat = 0.01;
    if (path.length <= 2) return flat;
    const returns = path.slice(1).map((price, i) => Math.log(price / path[i]));
    const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
    const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
    return variance > 0 ? Math.sqrt(variance) : flat;
};

export const followPath = (path: readonly number[], { entry, stopLoss, takeProfits, direction }: TradeSetup): PathResult => {
    const isLong = direction === 'Long';
    const targets = targetsByDistance(entry, takeProfits).slice(0, TARGET_NAMES.length);
    // A path holds only closing prices. Within a step price also goes a little past them, and that can touch a level.
    const volatility = stepVolatility(path);
    const above = Math.exp(0.5 * volatility);
    const below = Math.exp(-0.5 * volatility);
    let maxDrawdown = 0;

    const endAt = (outcome: Outcome, exitPrice: number, stepsToOutcome: number): PathResult => ({
        outcome,
        pnlPercent: ((isLong ? exitPrice - entry : entry - exitPrice) / entry) * 100,
        maxDrawdown: maxDrawdown * 100,
        stepsToOutcome,
    });

    for (let i = 1; i < path.length; i++) {
        const high = Math.max(path[i - 1], path[i]) * above;
        const low = Math.min(path[i - 1], path[i]) * below;
        maxDrawdown = Math.max(maxDrawdown, (isLong ? entry - low : high - entry) / entry);
        // The stop comes first: a step that touches both counts as a loss, as it does for real trades.
        if (isLong ? low <= stopLoss : high >= stopLoss) return endAt('SL', stopLoss, i);
        const reached = targets.map(target => (isLong ? high >= target : low <= target)).lastIndexOf(true);
        if (reached >= 0) return endAt(TARGET_NAMES[reached], targets[reached], i);
    }
    return endAt('TIMEOUT', path[path.length - 1], path.length - 1);
};
