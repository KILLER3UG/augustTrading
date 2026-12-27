/** Simulates a trade on made-up price paths, for when there are too few candles to resample. The ATR sets how much price
 *  moves, and it has no trend. */

import { followPath, type TradeSetup } from './pathOutcome';
import { randomNormal, seededRandom, seedFrom, type Random } from './seededRandom';
import { summarizePaths, type MonteCarloResult } from './summarizePaths';

export interface RandomWalkConfig extends TradeSetup {
    /** In price units. */
    atr: number;
    /** Only a label. The size of a step comes from the ATR. */
    timeframe: string;
    numSimulations?: number;
    maxSteps?: number;
    /** Without it, the seed comes from the setup. */
    seed?: number;
}

/** The part of the ATR that price moves in one step. */
const ATR_PER_STEP = 0.5;

/** How wild price is in each kind of market, against a normal one. */
const VOLATILITY = { strongTrend: 0.8, chop: 1.5, compression: 0.5, normal: 1 };
type Market = keyof typeof VOLATILITY;
const MARKETS = Object.keys(VOLATILITY) as Market[];
/** The chance that the kind of market changes at a step. */
const MARKET_CHANGE_CHANCE = 0.05;

const randomPath = (start: number, volatility: number, steps: number, random: Random): number[] => {
    const path = [start];
    let market: Market = 'normal';
    for (let i = 0; i < steps; i++) {
        if (random() < MARKET_CHANGE_CHANCE) {
            const others = MARKETS.filter(m => m !== market);
            market = others[Math.floor(random() * others.length)];
        }
        const v = volatility * VOLATILITY[market];
        // Without the middle term, the average price would rise.
        path.push(path[i] * Math.exp(-0.5 * v * v + v * randomNormal(random)));
    }
    return path;
};

const setupSeed = ({ entry, stopLoss, takeProfits, direction, atr, timeframe }: RandomWalkConfig): number =>
    // The two fixed parts keep the seeds, and so the answers, the same as in older versions.
    seedFrom([entry, stopLoss, takeProfits.join(','), direction, atr, timeframe, 0, 'default']);

export const simulateRandomWalk = (config: RandomWalkConfig): MonteCarloResult => {
    const { entry, atr, timeframe, numSimulations = 1000, maxSteps = 100 } = config;
    const seed = config.seed ?? setupSeed(config);
    const random = seededRandom(seed);
    const volatility = (atr / entry) * ATR_PER_STEP;
    const paths = Array.from({ length: numSimulations }, () => followPath(randomPath(entry, volatility, maxSteps, random), config));
    return { ...summarizePaths(paths, timeframe, seed), mode: 'gbm_fallback' };
};
