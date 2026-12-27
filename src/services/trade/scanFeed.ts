/**
 * scanFeed — candles for a market-wide scan (the screener and the market
 * watch). `fetchKlinesTagged` races three Binance hosts per read, which is
 * right for one chart and wrong for 500 coins: the weight limit is per IP, so
 * one scan would spend it three times over and could earn a ban. This reads
 * one host at a time at bulk priority (`robustFuturesFetch` › `bulkLimit`).
 *
 * Under 500 bars a read costs weight 2, so the whole market is about 1,100.
 */
import { fetchKlinesTagged, type TaggedKlines } from '../analysis/KlineService';
import { FUTURES_BULK_WEIGHT_LIMIT, FUTURES_DESK_SCAN_WEIGHT_LIMIT, robustFuturesFetch } from '../analysis/marketData/binanceFetch';
import { coerceCandles } from '../../utils/candleShape';
import type { Kline } from '../analysis/MarketDataService';

type Row = [time: number, open: string, high: string, low: string, close: string, volume: string,
    closeTime: number, quote: string, trades: number, takerBuy: string, ...rest: unknown[]];

/** Every kind reads Binance futures first, whatever venue the chart is on: the
 *  coin list is Binance's, and another venue lists too few of its coins to tell
 *  "not listed" from "did not answer". `watch`: Binance futures or nothing, since
 *  a stand-in may not raise a perp alert. `panel`: the trader's full table.
 *  `desk`: a tool call with a deadline. */
export type ScanKind = 'watch' | 'panel' | 'desk';

/** The fetch's own timeout ends at the first byte; a body can still stall. */
const BODY_TIMEOUT_MS = 10_000;
const bodyOf = (response: Response): Promise<Row[]> => Promise.race([
    response.json() as Promise<Row[]>,
    new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('candle body stalled')), BODY_TIMEOUT_MS); }),
]);

/** One coin's candles, the open one last. A rate limit answers `unavailable`
 *  instead of falling through to the mirrors, which share the same limit. */
export const fetchScanKlines = async (symbol: string, interval: string, bars: number, kind: ScanKind): Promise<TaggedKlines> => {
    const limit = kind === 'desk' ? FUTURES_DESK_SCAN_WEIGHT_LIMIT : FUTURES_BULK_WEIGHT_LIMIT;
    try {
        const response = await robustFuturesFetch(`/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${bars}`, 8000, true, limit);
        const rows = await bodyOf(response);
        const candles: Kline[] = rows.map(r => ({
            time: r[0], open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]),
            volume: Number(r[5]), takerBuyVolume: Number(r[9]),
        }));
        const { kept } = coerceCandles(candles);
        if (kept.length > 0) return { candles: kept, source: 'futures' };
    } catch (error) {
        if (error instanceof Error && error.name === 'FuturesRateLimitedError') return { candles: [], source: 'unavailable' };
    }
    if (kind === 'watch') return { candles: [], source: 'unavailable' };
    return fetchKlinesTagged(symbol, interval, bars);
};

/** Run `work` over every item, `width` at a time, until the signal aborts. */
export const eachLimit = async <T>(items: readonly T[], width: number, work: (item: T) => Promise<void>, signal?: AbortSignal): Promise<void> => {
    let cursor = 0;
    const worker = async (): Promise<void> => {
        while (!signal?.aborted && cursor < items.length) {
            const item = items[cursor];
            cursor += 1;
            await work(item);
        }
    };
    await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
};
