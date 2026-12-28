/** Make a logged trade and a debate turn. Import this after the environment shims. */
import { TradeOutcome } from '../../src/types/enums';
import type { TradeAnalysis } from '../../src/types/analysis';
import type { DebateTurn } from '../../src/types/message';
import type { LoggedTrade } from '../../src/types/trade';

export type LoggedTradeOverrides = Partial<Omit<LoggedTrade, 'analysis'>> & {
    analysis?: Partial<TradeAnalysis>;
};

/** An analysis that says nothing. */
export const emptyAnalysis = (): TradeAnalysis => ({
    coinName: 'Unknown Asset', direction: 'Neutral', confidence: 'Medium', probability: 65,
    strategy: '', activeStrategies: [], entryPoints: [], stopLoss: '', takeProfit: [],
    marketConditions: {
        pattern: 'N/A', candleBehavior: 'N/A', timeframeAlignment: 'N/A', rsi: 'N/A', macd: 'N/A', sentiment: 'N/A',
    },
    historicalCorrelation: '',
});

/** A logged trade with a valid default analysis; every field is overridable. */
export const loggedTrade = (overrides: LoggedTradeOverrides = {}): LoggedTrade => {
    const { analysis, ...rest } = overrides;
    return {
        id: 'trade-1',
        outcome: TradeOutcome.WIN,
        timestamp: '2026-01-01T00:00:00.000Z',
        ...rest,
        analysis: { ...emptyAnalysis(), ...analysis },
    };
};

/** A debate turn, moderator verdict by default. */
export const debateTurn = (overrides: Partial<DebateTurn> = {}): DebateTurn => ({
    speaker: 'Moderator',
    text: 'Verdict: no trade.',
    ...overrides,
});
