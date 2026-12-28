import { isSimulatedTrade } from '../../../services/tracking/paperExecution';
import type { LoggedTrade, TradeOutcome } from '../../../types';
import { countedOutcome } from '../../../utils/countedResult';

export interface TradeFilter {
    type: 'all' | 'scalp' | 'swing';
    outcome: 'all' | TradeOutcome;
    source: 'all' | 'real' | 'simulated';
}

export const NO_FILTER: TradeFilter = { type: 'all', outcome: 'all', source: 'all' };

const typeOf = (trade: LoggedTrade) => trade.tradeType || trade.analysis?.tradeType;

/** A trade without a class still counts as a swing. A result matches as it was logged and as it is counted. */
export const matchesFilter = (trade: LoggedTrade, { type, outcome, source }: TradeFilter): boolean => {
    const tradeType = typeOf(trade);
    if (type === 'scalp' && tradeType !== 'scalp') return false;
    if (type === 'swing' && tradeType && tradeType !== 'swing') return false;
    if (outcome !== 'all' && trade.outcome !== outcome && countedOutcome(trade) !== outcome) return false;
    if (source === 'real' && isSimulatedTrade(trade)) return false;
    if (source === 'simulated' && !isSimulatedTrade(trade)) return false;
    return true;
};

/** Whether any trade has a class. An empty list often means that none was set, and the text must say so. */
export const anyClassified = (trades: LoggedTrade[]): boolean => trades.some(trade => Boolean(typeOf(trade)));
