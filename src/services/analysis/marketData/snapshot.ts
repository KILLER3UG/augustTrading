/** Everything a full analysis starts from: price, funding and four timeframes of candles. */
import { devLog } from '../../../utils/devLog';
import { normalizeSymbol } from '../marketDataSymbols';
import { fetchFuturesOHLCV } from './candles';
import { fetchFundingRate } from './funding';
import { fetchFuturesTicker24h, fetchMarketData } from './prices';
import type { Kline, MarketData } from './types';

type SnapshotTimeframe = '15m' | '1h' | '4h' | '1d';

interface MarketSnapshot {
    marketData: MarketData;
    klines: Record<SnapshotTimeframe, Kline[]>;
    /** Null when it can't be read. Zero is a real rate. */
    fundingRate: number | null;
    availability: {
        marketData: boolean;
        klines: Record<SnapshotTimeframe, boolean>;
        fundingRate: boolean;
    };
}

/** All of it comes from the futures market, like the chart. A part that fails is left empty so the analysis can
 *  go on. Only the price is required: it falls back to spot, and throws when that fails too. */
export const fetchCompleteMarketSnapshot = async (symbol: string): Promise<MarketSnapshot> => {
    const coin = normalizeSymbol(symbol);
    devLog(`[MarketDataService] Fetching complete snapshot for ${coin}`);

    const orElse = <T>(read: Promise<T>, fallback: T, note: string): Promise<T> => read.catch(err => {
        console.warn(`[MarketData] ${note}:`, err?.message || err);
        return fallback;
    });
    const candles = (timeframe: SnapshotTimeframe): Promise<Kline[]> =>
        orElse(fetchFuturesOHLCV(coin, timeframe, 300), [], `${timeframe} klines failed, continuing without them`);

    const [futures, m15, h1, h4, d1, fundingRate] = await Promise.all([
        orElse<MarketData | null>(fetchFuturesTicker24h(coin), null, 'futures ticker failed, falling back to spot'),
        candles('15m'),
        candles('1h'),
        candles('4h'),
        candles('1d'),
        orElse(fetchFundingRate(coin), null, 'funding rate failed, reporting unavailable'),
    ]);
    const marketData = futures ?? await fetchMarketData(coin);

    return {
        marketData,
        klines: { '15m': m15, '1h': h1, '4h': h4, '1d': d1 },
        fundingRate,
        availability: {
            marketData: marketData.available !== false,
            klines: { '15m': m15.length > 0, '1h': h1.length > 0, '4h': h4.length > 0, '1d': d1.length > 0 },
            fundingRate: fundingRate !== null,
        },
    };
};
