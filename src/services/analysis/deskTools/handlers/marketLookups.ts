import { getSessionContext } from '../../../infrastructure/SessionService';
import { calculateCorrelationRisk } from '../../CorrelationRiskService';
import {
    estimateBookSlippage, fetchDeribitOptionsContext, fetchDerivativesData, fetchFundingRate, fetchFuturesOHLCV,
    fetchFuturesTicker24h, fetchOrderBookDepth, fetchRecentLiquidations,
} from '../../MarketDataService';

/** Single market lookups. Each returns JSON for the model, with the time it was read. */

export async function runDerivatives(symbol: string): Promise<string> {
    // The futures price, like the funding rate and the open interest. The spot price would differ a little.
    const [market, funding, derivatives] = await Promise.all([
        fetchFuturesTicker24h(symbol),
        fetchFundingRate(symbol),
        fetchDerivativesData(symbol),
    ]);
    return JSON.stringify({
        symbol,
        price: market.currentPrice,
        change24hPct: market.priceChangePercent24h,
        // Null when it could not be fetched. Zero is a real funding rate.
        fundingRate: funding,
        openInterest: derivatives.openInterest,
        openInterestValue: derivatives.openInterestValue,
        longShortRatio: derivatives.longShortRatio,
        topTraderRatio: derivatives.topTraderRatio,
        takerBuySell: derivatives.takerBuySell,
        overallSentiment: derivatives.overallSentiment,
        sentimentScore: derivatives.sentimentScore,
        available: derivatives.available,
        ...(derivatives.unavailableReason ? { unavailableReason: derivatives.unavailableReason } : {}),
        checkedAt: new Date().toISOString(),
    }, null, 2);
}

const BOOK_WALLS = 5;
const BOOK_LEVELS = 8;
/** An order is priced on a book that is at most this old. */
const MAX_BOOK_AGE_MS = 5_000;

/** The order book, and with `notionalUsd` also what a market order of that size would cost. */
export async function runOrderBook(symbol: string, notionalUsd?: number, side: 'buy' | 'sell' = 'buy'): Promise<string> {
    const book = await fetchOrderBookDepth(symbol);
    const largestWalls = (walls: typeof book.buyWalls) =>
        [...(walls ?? [])].sort((a, b) => (b.usdValue || 0) - (a.usdValue || 0)).slice(0, BOOK_WALLS);
    // What an order of this size would cost. An old book can't answer that.
    const bookAgeMs = book.fetchedAt ? Date.now() - book.fetchedAt : null;
    const bookFresh = bookAgeMs !== null && bookAgeMs <= MAX_BOOK_AGE_MS && (book.bids?.length ?? 0) > 0;
    const impact = notionalUsd !== undefined
        ? bookFresh
            ? estimateBookSlippage(book.bids, book.asks, side, notionalUsd)
            : {
                side, notionalUsd, available: false,
                reason: `book snapshot is ${bookAgeMs === null ? 'missing a fetch timestamp' : `${bookAgeMs}ms old`} (> 5s point-in-time TTL) or empty — refusing to price a fill against a stale book`,
                referencePrice: null, referenceSource: 'unavailable' as const,
                vwapFillPrice: null, slippageVsMidBps: null, impactVsTopBps: null, worstFillPrice: null,
                levelsConsumed: 0, baseQuantity: 0, notionalFilledUsd: 0, remainingUsd: notionalUsd,
            }
        : undefined;
    return JSON.stringify({
        checkedAt: new Date().toISOString(),
        symbol,
        bestBid: book.bestBid,
        bestAsk: book.bestAsk,
        spread: book.spread,
        spreadPercent: book.spreadPercent,
        bidDepth: book.bidDepth,
        askDepth: book.askDepth,
        depthImbalance: book.depthImbalance,
        dominantSide: book.dominantSide,
        micro: book.micro,
        buyWalls: largestWalls(book.buyWalls),
        sellWalls: largestWalls(book.sellWalls),
        bids: (book.bids ?? []).slice(0, BOOK_LEVELS),
        asks: (book.asks ?? []).slice(0, BOOK_LEVELS),
        totalBidLevels: Array.isArray(book.bids) ? book.bids.length : 0,
        totalAskLevels: Array.isArray(book.asks) ? book.asks.length : 0,
        ...(impact !== undefined ? { impact } : {}),
    }, null, 2);
}

export async function runLiquidations(symbol: string): Promise<string> {
    const liq = await fetchRecentLiquidations(symbol);
    return JSON.stringify({ checkedAt: new Date().toISOString(), ...liq }, null, 2);
}

export async function runBtcContext(symbol: string): Promise<string> {
    const risk = await calculateCorrelationRisk(symbol);
    // Only BTC and ETH have options data. For other coins this says that there is none.
    const optionsContext = await fetchDeribitOptionsContext(symbol);
    return JSON.stringify({ checkedAt: new Date().toISOString(), ...risk, optionsContext }, null, 2);
}

export function runSession(): string {
    return JSON.stringify(getSessionContext(), null, 2);
}

export const PRICE_SNAPSHOT_INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d'] as const;
export type PriceSnapshotInterval = (typeof PRICE_SNAPSHOT_INTERVALS)[number];

export const normalizePriceSnapshotInterval = (raw: string): PriceSnapshotInterval | null => {
    const trimmed = raw.trim();
    const mapped = trimmed === '1D' ? '1d' : trimmed;
    return (PRICE_SNAPSHOT_INTERVALS as readonly string[]).includes(mapped)
        ? (mapped as PriceSnapshotInterval)
        : null;
};

export async function runPriceSnapshot(symbol: string, interval: string): Promise<string> {
    const tf = normalizePriceSnapshotInterval(interval);
    if (!tf) {
        return JSON.stringify({
            error: `unsupported interval "${interval}"`,
            supportedIntervals: [...PRICE_SNAPSHOT_INTERVALS],
            checkedAt: new Date().toISOString(),
        }, null, 2);
    }
    // Futures data, because the live price on the chart is the futures price too.
    const [market, klines] = await Promise.all([
        fetchFuturesTicker24h(symbol),
        fetchFuturesOHLCV(symbol, tf, 24),
    ]);
    if (!Array.isArray(klines) || klines.length === 0) {
        return JSON.stringify({
            symbol,
            interval: tf,
            price: market.currentPrice,
            change24hPct: market.priceChangePercent24h,
            window: null,
            data_quality: { available: false, reason: 'no candles returned' },
            checkedAt: new Date().toISOString(),
        }, null, 2);
    }
    const last = klines[klines.length - 1];
    const first = klines[0];
    let high = -Infinity;
    let low = Infinity;
    for (const k of klines) {
        if (Number.isFinite(k.high) && k.high > high) high = k.high;
        if (Number.isFinite(k.low) && k.low < low) low = k.low;
    }
    return JSON.stringify({
        symbol,
        interval: tf,
        price: market.currentPrice,
        change24hPct: market.priceChangePercent24h,
        window: {
            bars: klines.length,
            open: first?.open,
            close: last?.close,
            high: Number.isFinite(high) ? high : null,
            low: Number.isFinite(low) ? low : null,
            lastVolume: last?.volume,
        },
        checkedAt: new Date().toISOString(),
    }, null, 2);
}
