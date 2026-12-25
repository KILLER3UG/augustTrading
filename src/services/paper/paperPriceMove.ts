/**
 * paperPriceMove — the highest and lowest price a finished paper trade saw while
 * it was open. Only candles that sit wholly inside the trade count, plus its own
 * fills: a wick from before the entry was never this trade's move.
 */
import { fetchFuturesOHLCVFromTime } from '../analysis/MarketDataService';
import type { PaperAccount, PaperSettledTrade } from './paperCore';
import type { PaperTradeNotes } from './paperNotes';
import { paperTradeResults, type PaperTradeResult } from './paperReadout';

/** The smallest candle that covers the trade in one 1,500-candle request. */
const INTERVALS: ReadonlyArray<readonly [string, number]> = [['1m', 60_000], ['5m', 300_000], ['15m', 900_000], ['1h', 3_600_000], ['4h', 14_400_000]];
const MAX_CANDLES = 1_400;

export const tradesWithoutMove = (account: Pick<PaperAccount, 'positions' | 'closedTrades' | 'pastTrades'>): PaperTradeResult[] =>
    paperTradeResults({ ...account, closedTrades: [...account.closedTrades, ...(account.pastTrades ?? [])] }).filter(t => !t.stillOpen && !t.exits.some(e => e.notes?.move));

export const readPriceMove = async (
    exits: readonly PaperSettledTrade[],
    candles: typeof fetchFuturesOHLCVFromTime = fetchFuturesOHLCVFromTime,
): Promise<NonNullable<PaperTradeNotes['move']> | null> => {
    const from = exits[0].openedAt;
    const to = Math.max(...exits.map(e => e.closedAt));
    const [interval, size] = INTERVALS.find(([, ms]) => (to - from) / ms <= MAX_CANDLES) ?? INTERVALS[INTERVALS.length - 1];
    const bars = await candles(exits[0].symbol, interval, from, to);
    const inside = bars.filter(b => b.time >= from && b.time + size <= to);
    if (inside.length === 0) return null; // nobody measured it, which is not "no move"
    const prices = [exits[0].entryPrice, ...exits.map(e => e.exitPrice)];
    return { high: Math.max(...prices, ...inside.map(b => b.high)), low: Math.min(...prices, ...inside.map(b => b.low)) };
};
