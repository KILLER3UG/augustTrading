/**
 * The learning profile's ranked rows carry the label key the profile cards
 * read (`coin`, `pattern`, `direction`, `regime`). They used to carry
 * aggregateStats' generic `name`, hidden behind an `any`, so every row of the
 * Best Coins / Patterns / Direction / Regime cards rendered with no label.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeLearningProfile } from '../src/services/learning/learningProfile/computeLearningProfile';
import { createDefaultTradeAnalysis } from '../src/schemas/tradeAnalysis';
import { TradeOutcome, type LoggedTrade } from '../src/types';

const trade = (i: number, outcome: TradeOutcome): LoggedTrade => ({
    id: `t${i}`,
    timestamp: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
    outcome,
    marketRegime: 'trending',
    analysis: {
        ...createDefaultTradeAnalysis(),
        coinName: 'BTCUSDT',
        direction: 'Long',
        marketConditions: { ...createDefaultTradeAnalysis().marketConditions, pattern: 'Bull flag' },
    },
} as LoggedTrade);

describe('learning profile row labels', () => {
    it('names each ranked row by the key its card reads', () => {
        const profile = computeLearningProfile([
            trade(1, TradeOutcome.WIN), trade(2, TradeOutcome.WIN), trade(3, TradeOutcome.LOSS),
        ]);
        assert.deepEqual(profile.bestCoins, [{ coin: 'BTC', winRate: 67, count: 3 }]);
        assert.deepEqual(profile.bestPatterns, [{ pattern: 'Bull flag', winRate: 67, count: 3 }]);
        assert.deepEqual(profile.bestDirections, [{ direction: 'Long', winRate: 67, count: 3 }]);
        assert.deepEqual(profile.bestRegimes, [{ regime: 'TRENDING', winRate: 67, count: 3 }]);
    });
});
