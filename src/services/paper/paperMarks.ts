/**
 * paperMarks — the one live price the paper displays use for a coin: the desk's
 * stream when it is fresh, else the last price asked for. The chart and the
 * positions panel both read it, so one trade cannot show two profits.
 */
import { fetchMarkIndex } from '../analysis/MarketDataService';
import { getPaperLiveFrame } from '../trade/futuresStreams';

const STREAM_FRESH_MS = 10_000;
/** Older than this an asked-for price is dropped: none beats a stale one. */
const POLLED_FRESH_MS = 45_000;
const polled = new Map<string, { price: number; at: number }>();

const usable = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

export const hasPaperStream = (symbol: string): boolean => {
    const frame = getPaperLiveFrame(symbol, STREAM_FRESH_MS);
    return usable(frame?.mark ?? frame?.last);
};

/** The live price of a coin, or null when nothing recent is known. */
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

/** Ask the exchange for a coin the desk is not streaming. */
export const pollPaperMark = async (symbol: string): Promise<void> => {
    const info = await fetchMarkIndex(symbol).catch(() => null);
    if (info?.available) rememberPaperMark(symbol, info.markPrice);
};
