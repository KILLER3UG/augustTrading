/** Shapes of the market data reads. A null means the number could not be read, never zero. */

export interface Kline {
    /** Open time in milliseconds. */
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    /** Volume bought by market orders. Missing when the source doesn't send it. */
    takerBuyVolume?: number;
}

export interface MarketData {
    symbol: string;
    currentPrice: number;
    price24hHigh: number;
    price24hLow: number;
    priceChange24h: number;
    priceChangePercent24h: number;
    /** In USDT. */
    volume24h: number;
    fundingRate?: number;
    /** False when these are placeholder numbers. */
    available?: boolean;
}

type AccountSentiment = 'extreme_long' | 'long_bias' | 'neutral' | 'short_bias' | 'extreme_short' | 'unavailable';

interface AccountRatio {
    longAccount: number | null;
    shortAccount: number | null;
    ratio: number | null;
    sentiment: AccountSentiment;
}

export interface FundingPoint { t: number; rate: number }
export interface OpenInterestPoint { t: number; oi: number; value: number }
export interface BasisPoint { t: number; basis: number; basisRate: number }

/** How traders are positioned in the futures market. */
export interface DerivativesData {
    openInterest: number | null;
    openInterestValue: number | null;
    oiChange24h: number | null;
    /** All accounts. */
    longShortRatio: AccountRatio;
    /** The largest accounts. */
    topTraderRatio: AccountRatio;
    /** Market orders: buying against selling. */
    takerBuySell: {
        buyVolume: number | null;
        sellVolume: number | null;
        ratio: number | null;
        pressure: 'strong_buying' | 'buying' | 'neutral' | 'selling' | 'strong_selling' | 'unavailable';
    };
    /** Newest first. */
    fundingHistory?: FundingPoint[];
    /** How many periods in a row funding kept its sign. Positive when longs pay, negative when shorts do. */
    fundingStreak?: number;
    /** Oldest first. */
    oiHistory?: OpenInterestPoint[];
    /** Percent change over `oiHistory`. */
    oiChangePct?: number;
    /** Futures price above or below spot, oldest first. */
    basis?: BasisPoint[];
    basisRateNow?: number;
    overallSentiment: 'very_bullish' | 'bullish' | 'neutral' | 'bearish' | 'very_bearish' | 'unavailable';
    /** From -100 to 100. */
    sentimentScore: number | null;
    dataTimestamp: string;
    available?: boolean;
    unavailableReason?: string;
}

export interface BookLevel { price: number; qty: number }
interface BookWall { price: number; quantity: number; usdValue: number }

export interface OrderBookData {
    bestBid: number;
    bestAsk: number;
    spread: number;
    spreadPercent: number;
    /** Best price first. */
    bids: BookLevel[];
    asks: BookLevel[];
    /** Order value within 1% of the price, in USDT. */
    bidDepth: number;
    askDepth: number;
    /** From -1 (all sellers) to 1 (all buyers). */
    depthImbalance: number;
    buyWalls: BookWall[];
    sellWalls: BookWall[];
    /** The five best levels on each side. An order book has no history to test on, so this must never go into
     *  training data. */
    micro?: {
        microprice: number;
        top5BidQty: number;
        top5AskQty: number;
        /** From -1 to 1, like `depthImbalance`. */
        top5Imbalance: number;
        note: 'live-only — no historical depth, never a training feature';
    };
    dominantSide: 'buyers' | 'sellers' | 'balanced';
    /** Distances are percent of the price. */
    wallDistance: {
        nearestBuyWall?: { price: number; distance: number };
        nearestSellWall?: { price: number; distance: number };
    };
    available?: boolean;
    /** Epoch ms. The cost of a fill is refused on a book that is too old. */
    fetchedAt?: number;
}

export interface MarkIndexData {
    markPrice: number;
    indexPrice: number;
    lastFundingRate: number;
    /** Epoch ms. */
    nextFundingTime: number;
    /** When false, the zeros above mean "not read". */
    available: boolean;
}
