import type { TradeOutcome } from '../types/enums';
import type { LoggedTrade } from '../types/trade';

/**
 * The row after a human sets its outcome. A changed outcome became known now, and
 * the value it replaces stays on the row. Saving the SAME outcome again corrects
 * nothing: a new close time would move an old trade into today's win/loss streak.
 */
export const withCorrectedOutcome = (trade: LoggedTrade, outcome: TradeOutcome, at: string): LoggedTrade =>
    (trade.outcome === outcome
        ? trade
        : { ...trade, outcome, correctedFrom: trade.outcome, correctedAt: at, resolutionSource: 'correction', outcomeResolvedAt: at });
