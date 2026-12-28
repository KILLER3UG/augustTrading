/** Public market data from Binance, or from the exchange the trader chose. One door to `marketData/`. */
import { readLiquidations, type LiquidationData } from '../market/liquidationStream';
import { clearMarketDataCache, clearMarketDataInFlight } from './marketData/cache';
import { ensureKnownSymbol, normalizeSymbol } from './marketData/symbols';

export { __futuresRateLimitTestHooks, FUTURES_WEIGHT_THROTTLE_THRESHOLD } from './marketData/binanceFetch';
export {
    ensureKnownSymbol,
    fetchAllFuturesSymbols,
    fetchSymbolUnits,
    normalizeSymbol,
    verifySymbolAgainstUniverse,
} from './marketData/symbols';
export type { SymbolMeta, SymbolTicker, SymbolUnits, SymbolUniverseVerdict } from './marketData/symbols';
export { fetchLongShortRatio, fetchTakerBuySellRatio, fetchTopTraderRatio } from './marketData/ratios';
export { computeMicroprice, estimateBookSlippage, type BookSlippageEstimate } from './marketData/bookMath';
export {
    fetchFuturesOHLCV,
    fetchFuturesOHLCVFromTime,
    fetchOHLCV,
    fetchOHLCVFromTime,
    fetchSpotOHLCV,
} from './marketData/candles';
export { fetchDerivativesData, fetchOpenInterest, fetchOpenInterestHistory } from './marketData/derivatives';
export { fetchFundingInfo, fetchFundingRate, fetchFundingRateHistory } from './marketData/funding';
export { fetchDeribitOptionsContext, optionsContextGate, parseDeribitVolIndex, type OptionsContext } from './marketData/options';
export { fetchOrderBookDepth } from './marketData/orderBook';
export { fetchFuturesTicker24h, fetchMarkIndex, fetchMarketData } from './marketData/prices';
export { fetchCompleteMarketSnapshot } from './marketData/snapshot';
export { extractSymbolFromPrompt } from './marketData/symbolFromText';
export type { DerivativesData, Kline, MarketData, MarkIndexData, OrderBookData } from './marketData/types';
export type { LiquidationData };

/** Forced closes heard on the live stream. Binance has no list to ask for. */
export const fetchRecentLiquidations = async (symbol: string): Promise<LiquidationData> => {
    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    return readLiquidations(coin);
};

export const __resetMarketDataForTests = (): void => {
    clearMarketDataCache();
    clearMarketDataInFlight();
};
