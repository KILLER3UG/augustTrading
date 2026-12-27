/**
 * Requests candles from Binance and parses the answer. The futures market comes first; the spot market is a
 * stand-in, and its candles can differ from the futures price.
 */
import type { Kline } from '../../../types';
import { coerceCandles } from '../../../utils/candleShape';
import {
    BINANCE_FUTURES_REST_BASES,
    BINANCE_SPOT_DATA_BASE,
    BINANCE_SPOT_REST_BASES,
    CORS_PROXY_ALLORIGINS,
    CORS_PROXY_CODETABS,
    CORS_PROXY_CORSPROXY,
} from '../../../config/exchangeEndpoints';

const BINANCE_INTERVALS: Record<string, string> = {
    '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h',
    '1D': '1d', '3D': '3d', '1W': '1w', '1M': '1M',
};

/** The app's timeframe as Binance spells it. Never use `.toLowerCase()` for this: a month is '1M' and a minute
 *  is '1m'. A timeframe that isn't listed passes through unchanged. */
export const mapBinanceInterval = (interval: string): string => BINANCE_INTERVALS[interval] || interval;

interface KlineRequest {
    url: string;
    timeout: number;
}

const futuresRequests = (symbol: string, interval: string, limit: number): KlineRequest[] =>
    BINANCE_FUTURES_REST_BASES.map(host => ({
        url: `${host}/fapi/v1/klines?symbol=${symbol}&interval=${mapBinanceInterval(interval)}&limit=${limit}`,
        timeout: 8000,
    }));

const spotRequests = (symbol: string, interval: string, limit: number): KlineRequest[] => {
    const path = `/api/v3/klines?symbol=${symbol}&interval=${mapBinanceInterval(interval)}&limit=${limit}`;
    // This host doesn't allow browser requests, so it is reached through proxies.
    const proxied = encodeURIComponent(`${BINANCE_SPOT_REST_BASES[0]}${path}`);
    return [
        { url: `${BINANCE_SPOT_DATA_BASE}${path}`, timeout: 3000 },
        { url: `${CORS_PROXY_ALLORIGINS}?url=${proxied}&t=${Date.now()}`, timeout: 8000 },
        { url: `${CORS_PROXY_CORSPROXY}?${proxied}`, timeout: 8000 },
        { url: `${CORS_PROXY_CODETABS}?quest=${proxied}`, timeout: 8000 },
    ];
};

const fetchJson = async ({ url, timeout }: KlineRequest): Promise<unknown> => {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), timeout);
    try {
        const response = await fetch(url, {
            signal: controller.signal,
            headers: { 'Accept': 'application/json' },
        });
        if (!response.ok) throw new Error(`Status ${response.status}`);
        // Some proxies change the content type, so the body is read as text first.
        return JSON.parse(await response.text());
    } finally {
        window.clearTimeout(timeoutId);
    }
};

/** Spot and futures rows share one layout: [open time in ms, open, high, low, close, volume, …], with the
 *  taker-buy volume at index 9. A row without it leaves the field out, because 0 would read as "no buyers". */
const parseKlines = (data: unknown): Kline[] => {
    if (!Array.isArray(data) || data.length === 0 || !Array.isArray(data[0])) return [];
    return data.map((row: [number, ...string[]]) => {
        const takerBuy = row.length > 9 ? parseFloat(row[9]) : NaN;
        return {
            time: row[0],
            open: parseFloat(row[1]),
            high: parseFloat(row[2]),
            low: parseFloat(row[3]),
            close: parseFloat(row[4]),
            volume: parseFloat(row[5]),
            ...(Number.isFinite(takerBuy) ? { takerBuyVolume: takerBuy } : {}),
        };
    });
};

/** Sends every request at once and takes the first usable answer, or [] when all of them fail. */
const firstUsableAnswer = async (requests: KlineRequest[], label: string): Promise<Kline[]> => {
    const attempts = requests.map(async (request) => {
        const { kept, dropped } = coerceCandles(parseKlines(await fetchJson(request)));
        if (dropped > 0) {
            console.warn(`[KlineService] ${label}: dropped ${dropped} incoherent candle(s) (OHLC shape)`);
        }
        // An answer with nothing usable counts as a failure, so another host can still win.
        if (kept.length === 0) throw new Error('no usable candles in payload');
        return kept;
    });
    try {
        return await Promise.any(attempts);
    } catch {
        console.error(`All fetch attempts failed for ${label}`);
        return [];
    }
};

export const fetchFuturesKlines = (symbol: string, interval: string, limit: number): Promise<Kline[]> =>
    firstUsableAnswer(futuresRequests(symbol, interval, limit), `${symbol} ${interval} (futures)`);

export const fetchSpotKlines = (symbol: string, interval: string, limit: number): Promise<Kline[]> =>
    firstUsableAnswer(spotRequests(symbol, interval, limit), `${symbol} ${interval} (spot fallback)`);
