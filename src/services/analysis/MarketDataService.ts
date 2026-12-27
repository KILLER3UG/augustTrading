/** Public market data from Binance, or from the exchange the trader chose. One door to `marketData/`. */
import { BINANCE_SPOT_REST_BASES } from '../../config/exchangeEndpoints';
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

const PING_ATTEMPTS = 3;

const answersPing = async (host: string): Promise<boolean> => {
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3000);
        const response = await fetch(`${host}/api/v3/ping`, { method: 'GET', signal: controller.signal });
        clearTimeout(timeoutId);
        return response.ok;
    } catch {
        return false;
    }
};

/** Whether Binance can be reached. Each attempt picks a host at random. */
export const pingBinanceAPI = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < PING_ATTEMPTS; attempt++) {
        const host = BINANCE_SPOT_REST_BASES[Math.floor(Math.random() * BINANCE_SPOT_REST_BASES.length)];
        if (await answersPing(host)) return true;
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    console.warn('[MarketDataService] All Binance ping attempts failed.');
    return false;
};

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
