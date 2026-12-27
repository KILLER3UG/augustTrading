/** Where a trade in the journal came from: by hand, imported, or from a signal. */

import type { TradeSource } from '../types/trade';

/** Without a source it was made by hand. */
export const normalizeTradeSource = (trade: { source?: TradeSource }): TradeSource =>
    trade.source ?? 'manual';

/** One normalizer for every load path, so a restored backup cannot leave half
 *  the journal with an undefined source. */
export const withTradeSource = <T extends { source?: TradeSource }>(trade: T): T & { source: TradeSource } => ({
    ...trade,
    source: normalizeTradeSource(trade),
});
