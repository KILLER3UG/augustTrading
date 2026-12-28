import type { Kline } from '../../types';
import { intervalMsOf } from '../../utils/chartIntervals';
import { fetchFuturesOHLCVFromTime } from '../analysis/MarketDataService';

/** Small candles first, where the order of entry, stop and target matters most. About 13 days in all. */
const STEPS = [
    { length: '1m', count: 500, next: '15m' },
    { length: '15m', count: 250, next: '1h' },
    { length: '1h', count: 250, next: '1h' },
];

/**
 * The candles from `since` to now, in order of time, without a hole or an overlap. Each size stops where a candle of the
 * next one starts.
 */
export const fetchCandlesSince = async (symbol: string, since: number): Promise<Kline[]> => {
    const minute = intervalMsOf('1m')!;
    const candles: Kline[] = [];
    let start = since - (since % minute);
    for (const { length, count, next } of STEPS) {
        const batch = (await fetchFuturesOHLCVFromTime(symbol, length, start)).slice(0, count);
        // Fewer than asked for: these reach until now. None at all can also be a failed read, and going on after it would
        // leave a hole where a stop was hit unseen.
        if (batch.length < count) return [...candles, ...batch];
        const covered = batch[count - 1].time + intervalMsOf(length)!;
        const end = covered - (covered % intervalMsOf(next)!);
        candles.push(...batch.filter(candle => candle.time < end));
        start = end;
    }
    return candles;
};
