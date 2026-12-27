/** Turns the results of all simulated paths into the numbers that the model reads. */

import type { Outcome, PathResult } from './pathOutcome';

export interface MonteCarloResult {
    simulations: number;
    /** Percent of all paths that reached a target. */
    winRate: number;
    winCount: number;
    /** Average result of a trade in percent. Like the average win and loss, it leaves out the paths that ran out of time. */
    expectedValue: number;
    avgWinPercent: number;
    /** A positive number. */
    avgLossPercent: number;
    timeframe: string;
    seedUsed: number;
    /** Paths that reached the stop or a target. */
    resolvedCount: number;
    /** Percent of all paths. Each path counts once. */
    probabilities: { tp1Hit: number; tp2Hit: number; tp3Hit: number; slHit: number; timeout: number };
    maxDrawdownAvg: number;
    timeToOutcomeAvg: number;
    /** 90% of the results are between these two. */
    confidenceInterval: { lower: number; upper: number };
    /** Resampled from real candles, or a random walk when there are too few candles. */
    mode?: 'empirical_bootstrap' | 'gbm_fallback';
}

export const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
export const average = (values: readonly number[]): number => (values.length > 0 ? sum(values) / values.length : 0);
export const ascending = (values: readonly number[]): number[] => [...values].sort((a, b) => a - b);
export const roundTo = (value: number, digits: number): number => Math.round(value * 10 ** digits) / 10 ** digits;
/** `part` of `whole` in percent, with one decimal. */
export const percentOf = (part: number, whole: number): number => Math.round((part / whole) * 1000) / 10;

export const summarizePaths = (paths: readonly PathResult[], timeframe: string, seedUsed: number): MonteCarloResult => {
    const total = paths.length;
    const count = (outcome: Outcome): number => paths.filter(p => p.outcome === outcome).length;
    const timeouts = count('TIMEOUT');
    const winCount = total - timeouts - count('SL');
    const resolved = paths.filter(p => p.outcome !== 'TIMEOUT').map(p => p.pnlPercent);
    const sorted = ascending(paths.map(p => p.pnlPercent));
    return {
        simulations: total,
        winRate: roundTo((winCount / total) * 100, 1),
        winCount,
        expectedValue: roundTo(average(resolved), 2),
        avgWinPercent: roundTo(average(resolved.filter(pnl => pnl > 0)), 2),
        avgLossPercent: roundTo(Math.abs(average(resolved.filter(pnl => pnl < 0))), 2),
        timeframe,
        seedUsed,
        resolvedCount: total - timeouts,
        probabilities: {
            tp1Hit: percentOf(count('TP1'), total),
            tp2Hit: percentOf(count('TP2'), total),
            tp3Hit: percentOf(count('TP3'), total),
            slHit: percentOf(count('SL'), total),
            timeout: percentOf(timeouts, total),
        },
        maxDrawdownAvg: roundTo(average(paths.map(p => p.maxDrawdown)), 2),
        timeToOutcomeAvg: roundTo(average(paths.map(p => p.stepsToOutcome)), 1),
        confidenceInterval: {
            lower: roundTo(sorted[Math.floor(total * 0.05)], 2),
            upper: roundTo(sorted[Math.floor(total * 0.95)], 2),
        },
    };
};
