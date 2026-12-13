/**
 * Factories for the two records most suites hand-build: a logged trade and a
 * debate turn. Import these AFTER the environment shims when the module they
 * pull in touches storage at load time.
 */
import { createDefaultTradeAnalysis } from '../../src/schemas/tradeAnalysis';
import { TradeOutcome } from '../../src/types/enums';
import type { TradeAnalysis } from '../../src/types/analysis';
import type { DebateTurn } from '../../src/types/message';
import type { LoggedTrade } from '../../src/types/trade';

export type LoggedTradeOverrides = Partial<Omit<LoggedTrade, 'analysis'>> & {
    analysis?: Partial<TradeAnalysis>;
};

/** A logged trade with a valid default analysis; every field is overridable. */
export const loggedTrade = (overrides: LoggedTradeOverrides = {}): LoggedTrade => {
    const { analysis, ...rest } = overrides;
    return {
        id: 'trade-1',
        outcome: TradeOutcome.WIN,
        timestamp: '2026-01-01T00:00:00.000Z',
        ...rest,
        analysis: { ...createDefaultTradeAnalysis(), ...analysis },
    };
};

/** A debate turn, moderator verdict by default. */
export const debateTurn = (overrides: Partial<DebateTurn> = {}): DebateTurn => ({
    speaker: 'Moderator',
    text: 'Verdict: no trade.',
    ...overrides,
});
