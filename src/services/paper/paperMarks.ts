/**
 * The one live price that every paper display uses for a coin, so the chart and the positions panel cannot show
 * two different profits for one trade.
 */
import { fetchMarkIndex } from '../analysis/MarketDataService';
import { getPaperLiveFrame } from '../trade/futuresStreams';

const STREAM_FRESH_MS = 10_000;
/** A price that was asked for is dropped after this long. No price is better than an old one. */
const POLLED_FRESH_MS = 45_000;
const polled = new Map<string, { price: number; at: number }>();

const usable = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

export const hasPaperStream = (symbol: string): boolean => {
    const frame = getPaperLiveFrame(symbol, STREAM_FRESH_MS);
    return usable(frame?.mark ?? frame?.last);
};

/** The live stream's price, else the last one asked for, else null. */
export const paperMark = (symbol: string, nowMs: number = Date.now()): number | null => {
    const frame = getPaperLiveFrame(symbol, STREAM_FRESH_MS, nowMs);
    const streamed = frame?.mark ?? frame?.last;
    if (usable(streamed)) return streamed;
    const last = polled.get(symbol.toUpperCase());
    return last && nowMs - last.at <= POLLED_FRESH_MS ? last.price : null;
};

export const rememberPaperMark = (symbol: string, price: number, at: number = Date.now()): void => {
    if (usable(price)) polled.set(symbol.toUpperCase(), { price, at });
};

/** Ask Binance for a coin that is not being streamed. */
export const pollPaperMark = async (symbol: string): Promise<void> => {
    const info = await fetchMarkIndex(symbol).catch(() => null);
    if (info?.available) rememberPaperMark(symbol, info.markPrice);
};
