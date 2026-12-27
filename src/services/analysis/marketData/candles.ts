/**
 * Candles from Binance spot and futures. Anything that judges a futures trade must use the futures functions,
 * because the two prices differ.
 */
import { coerceCandles } from '../../../utils/candleShape';
import { devLog } from '../../../utils/devLog';
import { getSelectedMarketVenue } from '../../../utils/marketVenue';
import { cachedCandles, fetchOnceInFlight } from '../marketDataCache';
import { robustBinanceFetch, robustFuturesFetch } from '../marketDataFetch';
import { ensureKnownSymbol, isUnknownSymbol, normalizeSymbol } from '../marketDataSymbols';
import type { Kline } from './types';

/** Spot and futures send the same row. Prices and volumes are text. */
type BinanceKlineRow = [
    openTime: number, open: string, high: string, low: string, close: string, volume: string,
    closeTime: number, quoteVolume: string, trades: number, takerBuyBaseVolume: string,
    ...rest: unknown[],
];

const toKline = (row: BinanceKlineRow): Kline => {
    const takerBuyVolume = parseFloat(row[9]);
    return {
        time: row[0],
        open: parseFloat(row[1]),
        high: parseFloat(row[2]),
        low: parseFloat(row[3]),
        close: parseFloat(row[4]),
        volume: parseFloat(row[5]),
        takerBuyVolume: Number.isFinite(takerBuyVolume) ? takerBuyVolume : undefined,
    };
};

/** Drops impossible candles. An empty answer means the read failed, not that the market was quiet. */
const readCandles = async (response: Response, label: string): Promise<Kline[]> => {
    const rows = await response.json() as BinanceKlineRow[];
    const { kept, dropped } = coerceCandles(rows.map(toKline));
    if (dropped > 0) console.warn(`[MarketDataService] ${label}: dropped ${dropped} incoherent candle(s) (OHLC shape)`);
    return kept;
};

/** Spot candles. Throws when they can't be read. */
export const fetchOHLCV = async (symbol: string, timeframe: string = '1h', limit: number = 100): Promise<Kline[]> => {
    const coin = normalizeSymbol(symbol);
    try {
        return await cachedCandles<Kline>(`ohlcv_${coin}_${timeframe}_${limit}`, timeframe, async () =>
            readCandles(
                await robustBinanceFetch(`/api/v3/klines?symbol=${coin}&interval=${timeframe}&limit=${limit}`),
                `spot klines ${coin} ${timeframe}`));
    } catch (error) {
        console.error(`Failed to fetch OHLCV for ${coin}:`, error);
        throw error;
    }
};

/** Futures candles from the exchange the trader chose. Throws when they can't be read. */
export const fetchFuturesOHLCV = async (symbol: string, timeframe: string = '1h', limit: number = 100): Promise<Kline[]> => {
    const venue = getSelectedMarketVenue();
    if (venue !== 'binance') {
        // Imported here because that file imports MarketDataService.
        const { fetchVenueKlines } = await import('../../market/ExchangeAdapterService');
        const read = await fetchVenueKlines(symbol, timeframe, limit, venue);
        if (!read.ok) throw new Error(`[${venue}] ${read.error}`);
        return read.klines;
    }
    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    try {
        return await cachedCandles<Kline>(`futohlcv_${coin}_${timeframe}_${limit}`, timeframe, async () =>
            readCandles(
                await robustFuturesFetch(`/fapi/v1/klines?symbol=${coin}&interval=${timeframe}&limit=${limit}`),
                `futures klines ${coin} ${timeframe}`));
    } catch (error) {
        if (!isUnknownSymbol(error)) console.error(`Failed to fetch futures OHLCV for ${coin}:`, error);
        throw error;
    }
};

/** Spot candles to compare with futures. Answers [] when they can't be read or the coin has no spot market. */
export const fetchSpotOHLCV = async (symbol: string, timeframe: string = '1h', limit: number = 100): Promise<Kline[]> => {
    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    try {
        return await cachedCandles<Kline>(`spotohlcv_${coin}_${timeframe}_${limit}`, timeframe, async () =>
            readCandles(
                await robustBinanceFetch(`/api/v3/klines?symbol=${coin}&interval=${timeframe}&limit=${limit}`),
                `spot klines ${coin} ${timeframe}`));
    } catch (error) {
        if (isUnknownSymbol(error)) throw error;
        console.error(`Failed to fetch spot OHLCV for ${coin}:`, error);
        return [];
    }
};

/** Checks on open trades ask for the same past candles every minute. Rounding the end time down to the minute
 *  lets them share one saved copy. */
const historyKey = (prefix: string, coin: string, timeframe: string, startTime: number, endTime: number): string =>
    `${prefix}_${coin}_${timeframe}_${startTime}_${Math.floor(endTime / 60_000) * 60_000}`;

const logHistoryRequest = (market: string, coin: string, startTime: number, endTime: number): void =>
    devLog(`[MarketDataService] Fetching ${market}historical klines for ${coin} from ${new Date(startTime).toISOString()} to ${new Date(endTime).toISOString()}`);

/** Past spot candles, up to 1,000. Times are epoch ms, and no end time means now. Throws when they can't be read. */
export const fetchOHLCVFromTime = async (
    symbol: string, timeframe: string, startTime: number, endTime?: number,
): Promise<Kline[]> => {
    const coin = normalizeSymbol(symbol);
    const end = endTime || Date.now();
    return fetchOnceInFlight(
        historyKey('ohlcvfrom', coin, timeframe, startTime, end),
        async () => {
            logHistoryRequest('', coin, startTime, end);
            const response = await robustBinanceFetch(`/api/v3/klines?symbol=${coin}&interval=${timeframe}&startTime=${startTime}&endTime=${end}&limit=1000`);
            return readCandles(response, `historical klines ${coin} ${timeframe}`);
        },
        (error) => {
            console.error(`Failed to fetch historical OHLCV for ${coin}:`, error);
            throw error;
        },
    );
};

/** Past futures candles, up to 1,500. They decide whether a trade hit its stop or target, so a failed read
 *  answers [] ("can't tell yet") and never spot candles, which could change the result. */
export const fetchFuturesOHLCVFromTime = async (
    symbol: string, timeframe: string, startTime: number, endTime?: number,
): Promise<Kline[]> => {
    const coin = normalizeSymbol(symbol);
    await ensureKnownSymbol(coin);
    const end = endTime || Date.now();
    return fetchOnceInFlight(
        historyKey('futures_ohlcvfrom', coin, timeframe, startTime, end),
        async () => {
            logHistoryRequest('FUTURES ', coin, startTime, end);
            const response = await robustFuturesFetch(`/fapi/v1/klines?symbol=${coin}&interval=${timeframe}&startTime=${startTime}&endTime=${end}&limit=1500`);
            return readCandles(response, `futures historical klines ${coin} ${timeframe}`);
        },
        (error) => {
            if (isUnknownSymbol(error)) throw error;
            console.error(`Failed to fetch Futures OHLCV for ${coin}:`, error);
            return [];
        },
    );
};
