/**
 * Live public prices, in the shapes the paper account needs. The live stream comes first, because it also
 * knows how far price moved between two looks; a request to Binance fills in when the stream is quiet.
 */
import { fetchFuturesTicker24h, fetchMarkIndex, fetchOrderBookDepth } from '../analysis/MarketDataService';
import {
    consumePaperLiveFrame, getPaperLiveFrame, PAPER_FRAME_FRESH_MS, type PaperLiveFrame,
} from '../trade/futuresStreams';
import type { PaperAccount } from './paperCore';
import { readPaperFunding } from './paperFunding';
import type { PaperFundingFrame } from './paperFundingCharge';
import { finitePositive } from './paperNumbers';
import type { PaperQuote } from './paperSizing';
import type { PaperTick } from './paperTick';

export interface PaperLiveQuote {
    quote: PaperQuote;
    mark: number | null;
    fundingRate?: number | null;
    fundingFrames?: PaperFundingFrame[];
}

/** The coins the account has a position or a waiting order in. May repeat a coin. */
export const heldSymbols = (account: PaperAccount): string[] =>
    [...account.positions, ...account.pendingOrders].map(held => held.symbol);

/**
 * A live price for each coin: the stream's, or `mark` for the one coin the caller just asked about. A coin with
 * neither is left out, and is then valued at its entry price.
 */
export const livePaperMarks = (
    symbols: ReadonlyArray<string>,
    symbol: string,
    mark: number | null,
): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const s of symbols) {
        const price = getPaperLiveFrame(s, PAPER_FRAME_FRESH_MS)?.mark ?? (s === symbol ? mark : null);
        if (finitePositive(price)) out[s] = price;
    }
    return out;
};

/** Everything needed to fill a market order or close at the current price. */
export const livePaperQuote = async (symbol: string): Promise<PaperLiveQuote> => {
    const [book, markInfo, ticker, fundingFrames] = await Promise.all([
        fetchOrderBookDepth(symbol).catch(() => null),
        fetchMarkIndex(symbol).catch(() => null),
        fetchFuturesTicker24h(symbol).catch(() => null),
        readPaperFunding(symbol),
    ]);
    const mark = markInfo?.available && markInfo.markPrice > 0 ? markInfo.markPrice : null;
    const last = mark ?? ticker?.currentPrice;
    const fundingRate = getPaperLiveFrame(symbol, PAPER_FRAME_FRESH_MS)?.fundingRate ?? markInfo?.lastFundingRate;
    return {
        quote: {
            ...(book ? { depth: { bids: book.bids, asks: book.asks } } : {}),
            ...(book?.bestBid ? { bestBid: book.bestBid } : {}),
            ...(book?.bestAsk ? { bestAsk: book.bestAsk } : {}),
            ...(last ? { last } : {}),
        },
        mark,
        ...(fundingRate !== undefined ? { fundingRate } : {}),
        fundingFrames,
    };
};

/** A price update without the name of its coin. */
export type PaperPriceUpdate = Omit<PaperTick, 'symbol'>;

export const priceUpdateFrom = (
    frame: PaperLiveFrame,
    timestamp: number,
    fundingFrames: PaperFundingFrame[],
): PaperPriceUpdate => ({
    timestamp,
    ...(frame.mark !== null ? { markPrice: frame.mark } : {}),
    ...(frame.high !== null ? { high: frame.high } : {}),
    ...(frame.low !== null ? { low: frame.low } : {}),
    ...(frame.last !== null ? { price: frame.last } : {}),
    fundingRate: frame.fundingRate,
    fundingFrames,
});

/**
 * The current price update for one coin, or null when no source answers. `consumeWicks` starts a new high and
 * low in the stream, so the next update does not count the same move twice. A price asked from Binance has no
 * range: its high and low are the last price.
 */
export const livePaperTick = async (
    symbol: string,
    nowMs: number = Date.now(),
    consumeWicks = false,
): Promise<PaperTick | null> => {
    const fundingFrames = await readPaperFunding(symbol);
    const readFrame = consumeWicks ? consumePaperLiveFrame : getPaperLiveFrame;
    const frame = readFrame(symbol, PAPER_FRAME_FRESH_MS, nowMs);
    if (frame) return { symbol, ...priceUpdateFrom(frame, nowMs, fundingFrames) };
    const [markInfo, ticker] = await Promise.all([
        fetchMarkIndex(symbol).catch(() => null),
        fetchFuturesTicker24h(symbol).catch(() => null),
    ]);
    const mark = markInfo?.available && markInfo.markPrice > 0 ? markInfo.markPrice : null;
    const last = ticker?.currentPrice && ticker.currentPrice > 0 ? ticker.currentPrice : mark;
    if (last === null) return null;
    return {
        symbol, timestamp: nowMs,
        price: last, high: last, low: last,
        ...(mark !== null ? { markPrice: mark } : {}),
        fundingRate: markInfo?.lastFundingRate ?? null,
        fundingFrames,
    };
};
