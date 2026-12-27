/** Simulates a trade on paths built from the moves of real candles, taken a few in a row. Unlike a random walk, this keeps
 *  the big jumps and the quiet and wild stretches of the real market. */

import type { Kline } from '../../../types/message';
import { roundTripCostR } from '../../../utils/netRiskReward';
import { followPath, type TradeSetup } from './pathOutcome';
import { seededRandom, seedFrom, type Random } from './seededRandom';
import { ascending, average, percentOf, roundTo, sum, summarizePaths, type MonteCarloResult } from './summarizePaths';

export interface CandleResampleConfig extends TradeSetup {
    /** Closed candles, oldest first. */
    candles: Kline[];
    numSimulations?: number;
    maxSteps?: number;
    /** Without it, the seed comes from the setup. */
    seed?: number;
}

/** Trades that reached the stop or a target pay the fees and slippage of getting in and out. */
export interface CandleResampleResult extends MonteCarloResult {
    mode: 'empirical_bootstrap';
    /** Percent of the paths that did not run out of time. */
    pHitTpBeforeSl: number;
    expectedBarsToBarrier: number;
    /** In 95% of the paths, price went against the trade by less than this percent. */
    tailMaeP95: number;
    /** The average result of the worst 5% of trades, in R. */
    cvar95R: number;
    barsUsed: number;
    /** How much price rose or fell over the candles, in percent. */
    tapeDriftPct: number;
}

export const MIN_CANDLES = 100;
/** Candles taken in a row. */
const BLOCK_LENGTH = 5;

const logReturns = (candles: readonly Kline[]): number[] =>
    candles.slice(1).flatMap((candle, i) => {
        const before = candles[i].close;
        return before > 0 && candle.close > 0 ? [Math.log(candle.close / before)] : [];
    });

const resampledPath = (start: number, returns: readonly number[], steps: number, random: Random): number[] => {
    const path = [start];
    while (path.length <= steps) {
        const block = Math.floor(random() * (returns.length - BLOCK_LENGTH + 1));
        for (let j = 0; j < BLOCK_LENGTH && path.length <= steps; j++) {
            path.push(path[path.length - 1] * Math.exp(returns[block + j]));
        }
    }
    return path;
};

const driftPercent = (returns: readonly number[]): number => {
    const drift = percentOf(Math.exp(sum(returns)) - 1, 1);
    // Never -0, which would print as "-0.0%".
    return drift === 0 ? 0 : drift;
};

/** Null when there are too few candles or the stop is at the entry. */
export const simulateFromCandles = (config: CandleResampleConfig): CandleResampleResult | null => {
    const { entry, stopLoss, takeProfits, direction, candles, numSimulations = 1000, maxSteps = 100 } = config;
    if (!Array.isArray(candles) || candles.length < MIN_CANDLES) return null;
    const returns = logReturns(candles);
    const stopDistancePct = (Math.abs(entry - stopLoss) / entry) * 100;
    if (returns.length < MIN_CANDLES - 1 || !(stopDistancePct > 0)) return null;

    const cost = roundTripCostR({ stopDistancePct });
    const costPercent = cost.known ? (cost.costR as number) * stopDistancePct : 0;
    const seed = config.seed
        ?? seedFrom([entry, stopLoss, takeProfits.join(','), direction, 'empirical-bootstrap', candles.length]);
    const random = seededRandom(seed);
    const paths = Array.from({ length: numSimulations }, () => {
        const result = followPath(resampledPath(entry, returns, maxSteps, random), config);
        return result.outcome === 'TIMEOUT' ? result : { ...result, pnlPercent: result.pnlPercent - costPercent };
    });

    const summary = summarizePaths(paths, 'empirical', seed);
    const finished = paths.filter(p => p.outcome !== 'TIMEOUT');
    const resultsInR = ascending(finished.map(p => p.pnlPercent / stopDistancePct));
    const worst = resultsInR.slice(0, Math.max(1, Math.floor(resultsInR.length * 0.05)));
    return {
        ...summary,
        mode: 'empirical_bootstrap',
        pHitTpBeforeSl: finished.length > 0 ? roundTo((summary.winCount / finished.length) * 100, 1) : 0,
        expectedBarsToBarrier: roundTo(average(finished.map(p => p.stepsToOutcome)), 1),
        tailMaeP95: roundTo(ascending(paths.map(p => p.maxDrawdown))[Math.floor(numSimulations * 0.95)], 2),
        cvar95R: roundTo(average(worst), 4),
        barsUsed: candles.length,
        tapeDriftPct: driftPercent(returns),
    };
};
