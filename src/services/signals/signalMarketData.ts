/**
 * Fetches the public prices that signals are graded on. No account is needed.
 *
 * OKX comes first, and Binance is used to check it. Only the bars that decided the result are compared, because a difference
 * on another bar changes nothing. When Binance lacks one of those bars, the check is `unavailable`, never `agree`.
 *
 * OKX gives the last 25 hours. For an older signal see `signalTape`.
 */

import type { SignalCandle } from './signalResolver';
import { fetchOHLCV, fetchOHLCVFromTime, type Kline } from '../analysis/MarketDataService';
import { coerceCandles } from '../../utils/candleShape';
import { OKX_API_BASE } from '../../config/exchangeEndpoints';

const OKX_BASE = OKX_API_BASE;
const OKX_TIMEOUT_MS = 8000;
/** 0.1%. Two exchanges never have exactly the same prices. */
export const CROSS_CHECK_TOLERANCE = 0.001;

export const normalizeCoin = (raw: string): string =>
    (raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

/** BTCUSDT as OKX writes it, BTC-USDT. Null when it is unclear, because a guess could use another coin's prices. */
export const okxInstId = (raw: string): string | null => {
    const coin = normalizeCoin(raw);
    const match = /^(.+?)(USDT|USDC|USD)$/.exec(coin);
    return match ? `${match[1]}-${match[2]}` : null;
};

export const parseOkxCandles = (json: unknown): SignalCandle[] => {
    const body = json as { code?: unknown; data?: unknown } | null;
    if (!body || body.code !== '0' || !Array.isArray(body.data)) return [];
    const out: SignalCandle[] = [];
    for (const row of body.data) {
        if (!Array.isArray(row) || row.length < 9) continue;
        // Skip a bar that is still open. The columns are: ts, open, high, low, close, vol, volCcy, volCcyQuote, confirm.
        if (String(row[8]) !== '1') continue; // closed bars only — a forming bar is not evidence
        const [time, open, high, low, close] = row.map(Number);
        const volume = Number(row[5]);
        if (![time, open, high, low, close].every(Number.isFinite)) continue;
        out.push({
            time, open, high, low, close,
            ...(Number.isFinite(volume) ? { volume } : {}),
        });
    }
    // A bar with impossible prices, such as a high below its low, is dropped.
    const { kept, dropped } = coerceCandles(out);
    if (dropped > 0) {
        console.warn(`[signalMarketData] dropped ${dropped} incoherent OKX candle(s) (OHLC shape)`);
    }
    return kept.sort((a, b) => a.time - b.time);
};

export type OkxFetched = { ok: true; candles: SignalCandle[] } | { ok: false; error: string };

export const fetchOkxCandles = async (
    instId: string,
    bar: '5m' | '1m',
    limit: number,
    signal?: AbortSignal,
): Promise<OkxFetched> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OKX_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort);
    try {
        const url = `${OKX_BASE}/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=${bar}&limit=${Math.min(300, Math.max(1, limit))}`;
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) return { ok: false, error: `OKX answered ${response.status}` };
        const candles = parseOkxCandles(await response.json());
        if (candles.length === 0) return { ok: false, error: 'OKX returned no closed candles' };
        return { ok: true, candles };
    } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
};

const fromKlines = (klines: readonly Kline[]): SignalCandle[] => {
    const rows: SignalCandle[] = klines
        .map(k => ({
            time: k.time, open: k.open, high: k.high, low: k.low, close: k.close,
            ...(Number.isFinite(k.volume) ? { volume: k.volume } : {}),
        }))
        .filter(c => [c.time, c.open, c.high, c.low, c.close].every(Number.isFinite));
    // The same check here. A broken bar would look like a difference between the exchanges.
    const { kept, dropped } = coerceCandles(rows);
    if (dropped > 0) {
        console.warn(`[signalMarketData] dropped ${dropped} incoherent Binance candle(s) (OHLC shape)`);
    }
    return kept.sort((a, b) => a.time - b.time);
};

/** An error means that no check is possible, not that the prices differ. */
export const fetchBinanceCandles = async (
    coin: string,
    interval: '5m' | '1m',
    limit: number,
): Promise<SignalCandle[] | null> => {
    try {
        return fromKlines(await fetchOHLCV(coin, interval, Math.min(1000, limit)));
    } catch {
        return null;
    }
};

/** The same candles for a time in the past, at most 1000 bars. */
export const fetchBinanceCandlesFrom = async (
    coin: string,
    interval: '5m' | '1m',
    startTime: number,
    endTime: number,
): Promise<SignalCandle[] | null> => {
    try {
        return fromKlines(await fetchOHLCVFromTime(coin, interval, startTime, endTime));
    } catch {
        return null;
    }
};

/** Whether the prices go back to the time of the signal. */
export const tapeCoversEmission = (candles: readonly SignalCandle[], emittedAt: number): boolean =>
    candles.length > 0 && candles[0].time <= emittedAt;

const withinTolerance = (a: number, b: number): boolean => {
    if (!(a > 0) || !(b > 0)) return false;
    return Math.abs(a - b) / Math.max(a, b) <= CROSS_CHECK_TOLERANCE;
};

export const crossCheckBars = (
    primary: readonly SignalCandle[],
    cross: readonly SignalCandle[] | null,
    usedBarTimes: readonly number[],
): 'agree' | 'disagree' | 'unavailable' => {
    if (!cross || cross.length === 0 || usedBarTimes.length === 0) return 'unavailable';
    const byTime = new Map(cross.map(c => [c.time, c]));
    for (const time of usedBarTimes) {
        const other = byTime.get(time);
        if (!other) return 'unavailable';
        const mine = primary.find(c => c.time === time);
        if (!mine) return 'unavailable';
        if (!withinTolerance(mine.high, other.high)
            || !withinTolerance(mine.low, other.low)
            || !withinTolerance(mine.close, other.close)) {
            return 'disagree';
        }
    }
    return 'agree';
};
