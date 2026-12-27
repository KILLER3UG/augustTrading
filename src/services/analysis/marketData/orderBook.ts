/** The futures order book: depth near the price, large orders, and which side is heavier. */
import { getCached, setCache } from '../marketDataCache';
import { POINT_IN_TIME_FETCH_MS, robustFuturesFetch } from '../marketDataFetch';
import { ensureKnownSymbol, isUnknownSymbol, normalizeSymbol } from '../marketDataSymbols';
import { computeMicroprice } from './bookMath';
import { fetchMarkIndex, POINT_IN_TIME_TTL } from './prices';
import type { BookLevel, OrderBookData } from './types';

/** An order this many times the average size counts as a wall. */
const WALL_SIZE = 3;
const MAX_WALLS = 3;
const LEVELS_SHOWN = 25;

const unavailableBook = (): OrderBookData => ({
    bestBid: 0,
    bestAsk: 0,
    spread: 0,
    spreadPercent: 0,
    bids: [],
    asks: [],
    bidDepth: 0,
    askDepth: 0,
    depthImbalance: 0,
    buyWalls: [],
    sellWalls: [],
    dominantSide: 'balanced',
    wallDistance: {},
    fetchedAt: 0,
    available: false,
});

const toLevels = (rows: string[][]): BookLevel[] =>
    rows.map(row => ({ price: parseFloat(row[0]), qty: parseFloat(row[1]) }));

const sumOf = (levels: BookLevel[], value: (level: BookLevel) => number): number =>
    levels.reduce((sum, level) => sum + value(level), 0);

const valueOf = (level: BookLevel): number => level.qty * level.price;

const findWalls = (levels: BookLevel[]): OrderBookData['buyWalls'] => {
    const averageSize = levels.length > 0 ? sumOf(levels, l => l.qty) / levels.length : 0;
    if (!(averageSize > 0)) return [];
    return levels
        .filter(l => l.qty >= averageSize * WALL_SIZE)
        .slice(0, MAX_WALLS)
        .map(l => ({ price: l.price, quantity: l.qty, usdValue: valueOf(l) }));
};

const readTopLevels = (bids: BookLevel[], asks: BookLevel[], bestBid: number, bestAsk: number): OrderBookData['micro'] => {
    const top5BidQty = sumOf(bids.slice(0, 5), l => l.qty);
    const top5AskQty = sumOf(asks.slice(0, 5), l => l.qty);
    const microprice = computeMicroprice(bestBid, bestAsk, top5BidQty, top5AskQty);
    if (microprice === null) return undefined;
    return {
        microprice,
        top5BidQty,
        top5AskQty,
        top5Imbalance: (top5BidQty - top5AskQty) / (top5BidQty + top5AskQty),
        note: 'live-only — no historical depth, never a training feature',
    };
};

/** @param markPrice the futures mark, or 0 when it isn't known: then the middle of the book is used. */
const readBook = (bids: BookLevel[], asks: BookLevel[], markPrice: number): OrderBookData => {
    const middle = bids[0] && asks[0]
        ? (bids[0].price + asks[0].price) / 2
        : (bids[0]?.price ?? asks[0]?.price ?? 0);
    const price = markPrice > 0 ? markPrice : middle;
    const bestBid = bids[0]?.price || price;
    const bestAsk = asks[0]?.price || price;
    const spread = bestAsk - bestBid;

    const onePercent = price * 0.01;
    const bidDepth = sumOf(bids.filter(b => b.price >= price - onePercent), valueOf);
    const askDepth = sumOf(asks.filter(a => a.price <= price + onePercent), valueOf);
    const depthImbalance = bidDepth + askDepth > 0 ? (bidDepth - askDepth) / (bidDepth + askDepth) : 0;

    const buyWalls = findWalls(bids);
    const sellWalls = findWalls(asks);
    const wallDistance: OrderBookData['wallDistance'] = {};
    if (buyWalls.length > 0 && price > 0) {
        wallDistance.nearestBuyWall = { price: buyWalls[0].price, distance: ((price - buyWalls[0].price) / price) * 100 };
    }
    if (sellWalls.length > 0 && price > 0) {
        wallDistance.nearestSellWall = { price: sellWalls[0].price, distance: ((sellWalls[0].price - price) / price) * 100 };
    }

    return {
        bestBid,
        bestAsk,
        spread,
        spreadPercent: price > 0 ? (spread / price) * 100 : 0,
        bids: bids.slice(0, LEVELS_SHOWN),
        asks: asks.slice(0, LEVELS_SHOWN),
        bidDepth,
        askDepth,
        depthImbalance,
        buyWalls,
        sellWalls,
        micro: readTopLevels(bids, asks, bestBid, bestAsk),
        dominantSide: depthImbalance > 0.15 ? 'buyers' : depthImbalance < -0.15 ? 'sellers' : 'balanced',
        wallDistance,
        fetchedAt: Date.now(),
        available: true,
    };
};

const hasBadNumber = (value: unknown): boolean => {
    if (typeof value === 'number') return !Number.isFinite(value);
    return !!value && typeof value === 'object' && Object.values(value).some(hasBadNumber);
};

/** Everything is measured from the futures price. A failure answers `available: false`. */
export const fetchOrderBookDepth = async (symbol: string): Promise<OrderBookData> => {
    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    const cacheKey = `orderbook_${coin}`;
    const cached = getCached<OrderBookData>(cacheKey, POINT_IN_TIME_TTL);
    if (cached) return cached;
    try {
        const response = await robustFuturesFetch(`/fapi/v1/depth?symbol=${coin}&limit=100`, POINT_IN_TIME_FETCH_MS);
        const data = await response.json();
        const mark = await fetchMarkIndex(coin);
        const book = readBook(toLevels(data.bids), toLevels(data.asks), mark.available ? mark.markPrice : 0);
        if (hasBadNumber(book)) {
            console.warn(`[MarketDataService] order book for ${coin} contains non-finite numbers; not caching`);
            return unavailableBook();
        }
        setCache(cacheKey, book);
        return book;
    } catch (error) {
        if (isUnknownSymbol(error)) throw error;
        console.warn(`Failed to fetch order book for ${coin}:`, error);
        return unavailableBook();
    }
};
