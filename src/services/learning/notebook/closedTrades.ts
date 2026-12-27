import { TradeOutcome, type LoggedTrade } from '../../../types';

/** Won or lost with real money. A paper trade says nothing about how the trader really does. */
export const isRealClosedTrade = (trade: LoggedTrade): boolean =>
    (trade.outcome === TradeOutcome.WIN || trade.outcome === TradeOutcome.LOSS) && trade.simulated !== true;

export interface TradeCluster {
    label: string;
    coin: string;
    outcome: LoggedTrade['outcome'];
    count: number;
    /** The average result in %, or null when no trade has one. */
    averagePnl: number | null;
    /** When the newest one was logged. */
    last: string;
}

/** Groups of at least 2 real trades with the same coin, direction and outcome, the largest first. */
export const tradeClusters = (trades: readonly LoggedTrade[]): TradeCluster[] => {
    const groups = new Map<string, { label: string; trades: LoggedTrade[] }>();
    for (const trade of trades.filter(isRealClosedTrade)) {
        const label = `${trade.analysis?.coinName ?? 'UNKNOWN'} ${trade.analysis?.direction ?? '?'}`;
        const key = `${label}|${trade.outcome}`;
        const group = groups.get(key) ?? { label, trades: [] };
        group.trades.push(trade);
        groups.set(key, group);
    }
    return [...groups.values()]
        .filter(group => group.trades.length >= 2)
        .map(({ label, trades: group }) => {
            const results = group.map(t => t.pnlPercent).filter(pnl => typeof pnl === 'number');
            return {
                label,
                coin: group[0].analysis?.coinName ?? 'UNKNOWN',
                outcome: group[0].outcome,
                count: group.length,
                averagePnl: results.length > 0 ? results.reduce((sum, pnl) => sum + pnl, 0) / results.length : null,
                last: group.reduce((last, t) => !last || t.timestamp > last ? t.timestamp : last, ''),
            };
        })
        .sort((a, b) => b.count - a.count);
};
