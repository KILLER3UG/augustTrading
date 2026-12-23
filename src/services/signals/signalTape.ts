/**
 * signalTape — the prices one signal is graded on.
 *
 * The recent 5m window holds 300 bars (25 hours). A call older than that, say
 * after August was closed for a weekend, is graded on Binance's history of its
 * own window instead of staying open for good.
 */
import type { SignalRecord } from '../../types/signal';
import { SIGNAL_BAR_MS, type SignalCandle } from './signalResolver';
import { fetchBinanceCandles, fetchBinanceCandlesFrom, fetchOkxCandles, okxInstId } from './signalMarketData';

const TAPE_BARS = 300;

export interface SignalTape {
    candles: SignalCandle[];
    source: 'okx' | 'binance';
}

/** Is every closed 5m bar between the call and `to` here? A late start, an
 *  early stop and a hole all fail: any of them could hide the entry or the
 *  exit and read as "never triggered". */
export const tapeCoversWindow = (candles: readonly SignalCandle[], emittedAt: number, to: number): boolean => {
    const first = Math.ceil(emittedAt / SIGNAL_BAR_MS) * SIGNAL_BAR_MS;
    const end = Math.floor(to / SIGNAL_BAR_MS) * SIGNAL_BAR_MS;
    return candles.length > 0
        && candles.filter(c => c.time >= first && c.time < end).length >= (end - first) / SIGNAL_BAR_MS;
};

/** OKX first, Binance second, Binance's history last. null when none of them
 *  has the whole window. Past 25 hours only Binance is asked, so a coin that
 *  only OKX lists stays open. */
export const fetchSignalTape = async (
    signal: Pick<SignalRecord, 'coin' | 'emittedAt' | 'expiresAt'>,
    now: number = Date.now(),
): Promise<SignalTape | null> => {
    // While the call is live the newest bar may not be confirmed yet, and
    // cannot decide "never triggered" either.
    const to = now >= signal.expiresAt ? signal.expiresAt : now - SIGNAL_BAR_MS;
    const covers = (candles: readonly SignalCandle[]): boolean => tapeCoversWindow(candles, signal.emittedAt, to);
    if (now - signal.emittedAt < TAPE_BARS * SIGNAL_BAR_MS) {
        const instId = okxInstId(signal.coin);
        if (instId) {
            const okx = await fetchOkxCandles(instId, '5m', TAPE_BARS);
            if (okx.ok && covers(okx.candles)) return { candles: okx.candles, source: 'okx' };
        }
        const recent = await fetchBinanceCandles(signal.coin, '5m', TAPE_BARS);
        if (recent && covers(recent)) return { candles: recent, source: 'binance' };
    }
    const end = Math.min(now, signal.expiresAt + 2 * SIGNAL_BAR_MS);
    const past = await fetchBinanceCandlesFrom(signal.coin, '5m', Math.min(signal.emittedAt - SIGNAL_BAR_MS, end - TAPE_BARS * SIGNAL_BAR_MS), end);
    return past && covers(past) ? { candles: past, source: 'binance' } : null;
};
