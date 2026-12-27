/** How deep the account could fall over the next 100 trades, if they go like the trader's own past trades. */

import { clamp, clamp01 } from '../../../utils/math';
import { seededRandom, seedFrom, type Random } from './seededRandom';
import { ascending, average, percentOf, roundTo, sum } from './summarizePaths';

export interface RuinRiskResult {
    mode: 'ledger_bootstrap';
    /** Past trades that were used. */
    samples: number;
    /** The chance, in percent, that the account falls this far from its highest point. */
    prob25pctDrawdown: number;
    prob50pctDrawdown: number;
    prob75pctDrawdown: number;
    expectedEquityAfter100: number;
    /** The Kelly size, in percent of the account. */
    kellyOptimalSize: number;
    /** The average fall in the worst 5% of the runs, in percent. */
    cvar95DrawdownPct: number;
    expectedMaxDrawdownPct: number;
    /** From -0.95 to 0.95: does a win tend to follow a win? Null when all results are the same. */
    ar1Rho1: number | null;
    /** The largest fall to expect by the "Triple Penance" rule of Bailey and López de Prado, in percent of the account. */
    triplePenanceMaxDdPct: number | null;
    /** How many trades it takes to win that back. Null when the trades lose on average. */
    triplePenanceTimeUnderwaterTrades: number | null;
}

export const MIN_PAST_TRADES = 20;
const RUNS = 1000;
const TRADES_PER_RUN = 100;

/** One run of trades, drawn from the past ones. Each risks the same part of what the account holds at that time. */
const simulateAccount = (results: readonly number[], balance: number, riskFraction: number, random: Random) => {
    let equity = balance;
    let peak = balance;
    let maxDrawdown = 0;
    for (let trade = 0; trade < TRADES_PER_RUN; trade++) {
        const r = results[Math.floor(random() * results.length)];
        equity = Math.max(0, equity * (1 + r * riskFraction));
        peak = Math.max(peak, equity);
        maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak);
    }
    return { equity, maxDrawdown };
};

/** The part of the account to risk for the fastest growth, from 0 to 1. */
const kellyFraction = (results: readonly number[]): number => {
    const wins = results.filter(r => r > 0);
    const averageLoss = Math.abs(average(results.filter(r => r < 0)));
    const winRate = wins.length / results.length;
    const payoff = averageLoss > 0 ? average(wins) / averageLoss : 0;
    return payoff > 0 ? clamp01((payoff * winRate - (1 - winRate)) / payoff) : 0;
};

const triplePenance = (results: readonly number[], riskFraction: number) => {
    const mean = sum(results) / results.length;
    const variance = sum(results.map(r => (r - mean) ** 2)) / results.length;
    const covariance = sum(results.slice(1).map((r, i) => (r - mean) * (results[i] - mean)));
    const correlation = variance > 0 ? clamp(covariance / ((results.length - 1) * variance), -0.95, 0.95) : null;
    // Losses that come in streaks make the falls deeper.
    const streakFactor = correlation === null ? 1 : (1 + correlation) / (1 - correlation);
    const deviation = Math.sqrt(variance) * Math.sqrt(streakFactor);
    const hasEdge = mean > 0 && deviation > 0;
    const drawdownR = hasEdge ? (deviation * deviation) / (2 * mean) : deviation * Math.sqrt((2 * results.length) / Math.PI);
    return {
        ar1Rho1: correlation === null ? null : roundTo(correlation, 3),
        triplePenanceMaxDdPct: deviation > 0 ? Number((drawdownR * riskFraction * 100).toFixed(2)) : null,
        triplePenanceTimeUnderwaterTrades: hasEdge ? Number((drawdownR / mean).toFixed(1)) : null,
    };
};

/** `rSeries` holds the results of past trades in R, oldest first. Null when there are too few of them. */
export const ruinRiskFromTrades = (
    rSeries: number[], accountBalance: number, positionSize: number, seed?: number,
): RuinRiskResult | null => {
    if (!Array.isArray(rSeries) || !(accountBalance > 0) || !(positionSize > 0)) return null;
    const results = rSeries.filter(r => Number.isFinite(r));
    if (results.length < MIN_PAST_TRADES) return null;

    const riskFraction = Math.min(1, positionSize / accountBalance);
    const random = seededRandom(seed ?? seedFrom(['ledger-bootstrap', results.length, sum(results), accountBalance, positionSize]));
    const runs = Array.from({ length: RUNS }, () => simulateAccount(results, accountBalance, riskFraction, random));
    const chanceOfFall = (fraction: number): number => percentOf(runs.filter(run => run.maxDrawdown >= fraction).length, RUNS);
    const falls = ascending(runs.map(run => run.maxDrawdown * 100));
    return {
        mode: 'ledger_bootstrap',
        samples: results.length,
        prob25pctDrawdown: chanceOfFall(0.25),
        prob50pctDrawdown: chanceOfFall(0.5),
        prob75pctDrawdown: chanceOfFall(0.75),
        expectedEquityAfter100: Math.round(average(runs.map(run => run.equity))),
        kellyOptimalSize: percentOf(kellyFraction(results), 1),
        cvar95DrawdownPct: roundTo(average(falls.slice(-RUNS * 0.05)), 1),
        expectedMaxDrawdownPct: roundTo(average(falls), 1),
        ...triplePenance(results, riskFraction),
    };
};
