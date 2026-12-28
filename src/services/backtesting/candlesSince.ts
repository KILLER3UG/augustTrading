import type { Kline } from '../../types';
import { intervalMsOf } from '../../utils/chartIntervals';
import { fetchFuturesOHLCVFromTime } from '../analysis/MarketDataService';

/** Small candles first, where the order of entry, stop and target matters most. About 13 days in all. */
const STEPS = [
    { interval: '1m', count: 500 },
    { interval: '15m', count: 250 },
    { interval: '1h', count: 250 },
];

/**
 * The candles from `since` to now, in order of time. A larger candle that starts together with a smaller one is left
 * out, so the last minutes before a change of size can be missing: up to 14 minutes, and later up to 45.
 */
export const fetchCandlesSince = async (symbol: string, since: number): Promise<Kline[]> => {
    const minute = intervalMsOf('1m')!;
    const candles = new Map<number, Kline>();
    let covered = since - (since % minute);
    for (const { interval, count } of STEPS) {
        const length = intervalMsOf(interval)!;
        // Binance only gives candles that start after the time asked for, so ask from one candle earlier.
        const start = interval === '1m' ? covered : covered - length;
        const batch = (await fetchFuturesOHLCVFromTime(symbol, interval, start)).slice(0, count);
        batch.filter(candle => !candles.has(candle.time)).forEach(candle => candles.set(candle.time, candle));
        covered = batch.length > 0 ? batch[batch.length - 1].time + length : start + count * length;
    }
    return [...candles.values()];
};
