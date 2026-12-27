import type { LoggedTrade } from '../types/trade';
import { TradeOutcome } from '../types/enums';

/**
 * Did this trade leave a lesson to read? Only a win or loss with text in its post-mortem. The trade log then shows a
 * link.
 */
export const tradeTaughtLesson = (trade: Pick<LoggedTrade, 'outcome' | 'postMortem'>): boolean =>
    (trade.outcome === TradeOutcome.WIN || trade.outcome === TradeOutcome.LOSS)
    && typeof trade.postMortem === 'string'
    && trade.postMortem.trim().length > 0;
