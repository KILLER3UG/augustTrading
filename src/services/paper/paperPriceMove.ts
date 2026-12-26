/**
 * paperPriceMove — the highest and lowest price a finished paper trade saw while
 * it was open. Live tick-tracked extremes (`highPrice`/`lowPrice` on settled
 * exits) cover the full hold; when a legacy trade lacks them, we fall back to
 * complete public candles strictly inside `[openedAt, closedAt]` and flag the
 * reading as `source: 'candles', partial: true` so nothing ever claims a full-hold
 * bound from partial candles.
 */
import { fetchFuturesOHLCVFromTime } from '../analysis/MarketDataService';
import type { PaperAccount, PaperSettledTrade } from './paperCore';
import type { PaperPriceMove } from './paperNotes';
import { paperTradeResults, type PaperTradeResult } from './paperReadout';

/** The smallest candle that covers the trade in one 1,500-candle request. */
const INTERVALS: ReadonlyArray<readonly [string, number]> = [
    ['1m', 60_000], ['5m', 300_000], ['15m', 900_000], ['1h', 3_600_000], ['4h', 14_400_000],
];
const MAX_CANDLES = 1_400;
const finitePos = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** Extract exact tick-tracked extremes from settled exits and/or open position when present. */
export const tickPriceMoveOf = (
    exits: readonly Pick<PaperSettledTrade, 'entryPrice' | 'highPrice' | 'lowPrice' | 'exitPrice'>[],
    open?: Pick<PaperSettledTrade, 'entryPrice' | 'highPrice' | 'lowPrice'> | null,
): PaperPriceMove | null => {
    const sources = open ? [open, ...exits] : exits;
    const highs = sources.map(e => e.highPrice).filter(finitePos);
    const lows = sources.map(e => e.lowPrice).filter(finitePos);
    if (highs.length === 0 || lows.length === 0) return null;
    const anchors = [
        ...sources.map(e => e.entryPrice),
        ...exits.map(e => e.exitPrice),
    ].filter(finitePos);
    return {
        high: Math.max(...highs, ...anchors),
        low: Math.min(...lows, ...anchors),
        source: 'ticks',
        partial: false,
    };
};

export const tradesWithoutMove = (
    account: Pick<PaperAccount, 'positions' | 'closedTrades' | 'pastTrades'>,
): PaperTradeResult[] =>
    paperTradeResults({ ...account, closedTrades: [...account.closedTrades, ...(account.pastTrades ?? [])] })
        .filter(t => !t.stillOpen && !t.exits.some(e => e.notes?.move) && !tickPriceMoveOf(t.exits));

export const readPriceMove = async (
    exits: readonly PaperSettledTrade[],
    candles: typeof fetchFuturesOHLCVFromTime = fetchFuturesOHLCVFromTime,
): Promise<PaperPriceMove | null> => {
    if (exits.length === 0) return null;
    const fromTicks = tickPriceMoveOf(exits);
    if (fromTicks) return fromTicks;
    const from = Math.min(...exits.map(e => e.openedAt));
    const to = Math.max(...exits.map(e => e.closedAt));
    const [interval, size] = INTERVALS.find(([, ms]) => (to - from) / ms <= MAX_CANDLES) ?? INTERVALS[INTERVALS.length - 1];
    const bars = await candles(exits[0].symbol, interval, from, to);
    const inside = bars.filter(b => b.time >= from && b.time + size <= to);
    if (inside.length === 0) return null; // nobody measured it, which is not "no move"
    const prices = [exits[0].entryPrice, ...exits.map(e => e.exitPrice)];
    const expectedBars = Math.round((to - from) / size);
    const exactBoundary = from % size === 0 && to % size === 0 && inside.length === expectedBars;
    return {
        high: Math.max(...prices, ...inside.map(b => b.high)),
        low: Math.min(...prices, ...inside.map(b => b.low)),
        source: 'candles',
        interval,
        partial: !exactBoundary,
    };
};
