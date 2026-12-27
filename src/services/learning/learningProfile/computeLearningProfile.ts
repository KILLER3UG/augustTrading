/** What the trader is good and bad at, from the closed trades in the journal. The Learning page shows it. */

import { LoggedTrade, TradeOutcome } from '../../../types';
import { coinLabel, directionLabel, isRealPattern, patternLabel, regimeLabel } from './tradeLabels';

/** Win rates are whole percents. */
interface GroupStats { winRate: number; count: number }

export interface PersonalizedLearningProfile {
    bestCoins: ({ coin: string } & GroupStats)[];
    bestPatterns: ({ pattern: string } & GroupStats)[];
    bestDirections: ({ direction: string } & GroupStats)[];
    bestRegimes: ({ regime: string } & GroupStats)[];
    /** Mixes of coin, direction and pattern that lose more often than they win, worst first. */
    worstSetups: ({ description: string } & GroupStats)[];
    totalAnalyzedTrades: number;
    overallWinRate: number;
    lastUpdated: string;
}

/** A group with fewer trades says too little, so it is left out. */
const MIN_TRADES_PER_GROUP = 3;
const TOP_ROWS = 5;

const winPercent = (trades: readonly LoggedTrade[]): number =>
    Math.round((trades.filter(t => t.outcome === TradeOutcome.WIN).length / trades.length) * 100);

const groupStats = (trades: readonly LoggedTrade[], labelOf: (trade: LoggedTrade) => string): ({ name: string } & GroupStats)[] => {
    const groups: Record<string, LoggedTrade[]> = {};
    for (const trade of trades) (groups[labelOf(trade)] ??= []).push(trade);
    return Object.entries(groups)
        .filter(([, group]) => group.length >= MIN_TRADES_PER_GROUP)
        .map(([name, group]) => ({ name, winRate: winPercent(group), count: group.length }));
};

const bestFirst = (trades: readonly LoggedTrade[], labelOf: (trade: LoggedTrade) => string) =>
    groupStats(trades, labelOf).sort((a, b) => b.winRate - a.winRate);

const setupLabel = (trade: LoggedTrade): string => {
    const pattern = patternLabel(trade);
    return [coinLabel(trade), directionLabel(trade), ...(isRealPattern(pattern) ? [pattern] : [])].join(' + ');
};

const losingSetups = (trades: readonly LoggedTrade[]): PersonalizedLearningProfile['worstSetups'] =>
    groupStats(trades, setupLabel)
        .filter(setup => setup.winRate < 50)
        .sort((a, b) => a.winRate - b.winRate)
        .map(({ name, winRate, count }) => ({ description: name, winRate, count }));

export const computeLearningProfile = (trades: LoggedTrade[]): PersonalizedLearningProfile => {
    const closed = trades.filter(t => t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS);
    return {
        bestCoins: bestFirst(closed, coinLabel).slice(0, TOP_ROWS).map(({ name, ...stats }) => ({ coin: name, ...stats })),
        bestPatterns: bestFirst(closed, patternLabel).slice(0, TOP_ROWS).map(({ name, ...stats }) => ({ pattern: name, ...stats })),
        bestDirections: bestFirst(closed, directionLabel).map(({ name, ...stats }) => ({ direction: name, ...stats })),
        bestRegimes: bestFirst(closed, regimeLabel).map(({ name, ...stats }) => ({ regime: name, ...stats })),
        worstSetups: losingSetups(closed).slice(0, TOP_ROWS),
        totalAnalyzedTrades: closed.length,
        overallWinRate: closed.length > 0 ? winPercent(closed) : 0,
        lastUpdated: new Date().toISOString(),
    };
};
