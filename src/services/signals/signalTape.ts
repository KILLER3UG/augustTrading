/**
 * Fetches the prices one signal is graded on. The usual request covers the last 25 hours. An older signal, after August
 * was closed for a weekend for example, uses Binance's history of its own time.
 */
import type { SignalRecord } from '../../types/signal';
import { SIGNAL_BAR_MS, type SignalCandle } from './signalResolver';
import { fetchBinanceCandles, fetchBinanceCandlesFrom, fetchOkxCandles, okxInstId } from './signalMarketData';

const TAPE_BARS = 300;

export interface SignalTape {
    candles: SignalCandle[];
    source: 'okx' | 'binance';
}

/** Whether every closed 5-minute bar from the signal to `to` is here. A missing bar could hide the entry or the exit, and
 *  the signal would wrongly count as never entered. */
export const tapeCoversWindow = (candles: readonly SignalCandle[], emittedAt: number, to: number): boolean => {
    const first = Math.ceil(emittedAt / SIGNAL_BAR_MS) * SIGNAL_BAR_MS;
    const end = Math.floor(to / SIGNAL_BAR_MS) * SIGNAL_BAR_MS;
    return candles.length > 0
        && candles.filter(c => c.time >= first && c.time < end).length >= (end - first) / SIGNAL_BAR_MS;
};

/** Asks OKX first, then Binance, then Binance's history. Null when none has the whole time. For an older signal only Binance
 *  is asked, so a coin that only OKX lists stays open. */
export const fetchSignalTape = async (
    signal: Pick<SignalRecord, 'coin' | 'emittedAt' | 'expiresAt'>,
    now: number = Date.now(),
): Promise<SignalTape | null> => {
    // While the signal is live, the newest bar may not be closed yet, so it is not required.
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
