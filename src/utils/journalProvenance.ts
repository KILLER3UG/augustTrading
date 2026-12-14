import type { LoggedTrade } from '../types/trade';
import { TradeOutcome } from '../types/enums';

/**
 * O-77 — did this settled trade teach the app something the trader can read?
 * A WIN or LOSS whose settlement wrote a post-mortem carries a lesson; an
 * open, breakeven or voided row never claims one, and a blank post-mortem is
 * not a lesson. The journal row shows a quiet jump link only when this holds,
 * so the link is a promise the detail view keeps.
 */
export const tradeTaughtLesson = (trade: Pick<LoggedTrade, 'outcome' | 'postMortem'>): boolean =>
    (trade.outcome === TradeOutcome.WIN || trade.outcome === TradeOutcome.LOSS)
    && typeof trade.postMortem === 'string'
    && trade.postMortem.trim().length > 0;
