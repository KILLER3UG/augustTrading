/** The bars a tracker pass reads: signals from OKX, then Binance; journal trades from the app's market data. */

import type { Kline } from '../../types';
import type { TrackedPosition } from '../../types/tracking';
import { fetchFuturesOHLCVFromTime } from '../analysis/MarketDataService';
import {
    fetchBinanceCandles,
    fetchOkxCandles,
    okxInstId,
    tapeCoversEmission,
} from '../signals/signalMarketData';
import type { SignalCandle } from '../signals/signalResolver';
import { TRACKED_BAR_MS } from './positionBasics';
import { signalBarsToKlines } from './signalTracking';

const SIGNAL_CANDLES = 300;
/** About 5.2 days of 5m bars. A trade held longer cannot be read from its start, and the tracker then refuses it. */
const JOURNAL_CANDLES = 1500;

/** 5m bars that reach back to the signal, or null when neither exchange has them. */
export const fetchSignalBars = async (position: TrackedPosition): Promise<Kline[] | null> => {
    const instId = okxInstId(position.symbol);
    if (instId) {
        const okx = await fetchOkxCandles(instId, '5m', SIGNAL_CANDLES);
        if (okx.ok && tapeCoversEmission(okx.candles, position.openedAt)) return signalBarsToKlines(okx.candles);
    }
    const binance = await fetchBinanceCandles(position.symbol, '5m', SIGNAL_CANDLES);
    return binance && tapeCoversEmission(binance, position.openedAt) ? signalBarsToKlines(binance) : null;
};

/** The 1m bars inside the 5m bar that decided the exit. Empty when none could be read. */
export const fetchSignalDrill = async (position: TrackedPosition, exitAt: number): Promise<SignalCandle[]> => {
    const instId = okxInstId(position.symbol);
    const okx = instId ? await fetchOkxCandles(instId, '1m', SIGNAL_CANDLES) : null;
    const candles = okx?.ok ? okx.candles : await fetchBinanceCandles(position.symbol, '1m', SIGNAL_CANDLES);
    return (candles ?? []).filter(c => c.time >= exitAt && c.time < exitAt + TRACKED_BAR_MS);
};

/** 5m bars from just before the trade was opened. Empty when they could not be read. */
export const fetchJournalBars = async (position: TrackedPosition): Promise<Kline[]> => {
    const start = Math.max(position.openedAt - TRACKED_BAR_MS, Date.now() - JOURNAL_CANDLES * TRACKED_BAR_MS);
    try {
        return await fetchFuturesOHLCVFromTime(position.symbol, '5m', start);
    } catch {
        return [];
    }
};
