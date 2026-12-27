/** Where the price is in this week, this month and the current 1h candle. */
import type { Kline } from '../MarketDataService';

interface HighLow {
    high: number;
    low: number;
}

export interface PriceRange extends HighLow {
    open: number;
}

/** Weeks start on Monday, in UTC. A period with no candles is null. */
export interface MarketContext {
    week: PriceRange | null;
    prevWeek: HighLow | null;
    month: PriceRange | null;
    prevMonth: HighLow | null;
}

export interface LiveCandle extends PriceRange {
    price: number;
    minutesLeft: number;
    /** Where the price is in the candle's range: 0 at its low, 100 at its high. */
    percentTraveled: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const rangeBetween = (candles: Kline[], start: number, end: number): PriceRange | null => {
    const inside = candles.filter(k => k.time >= start && k.time < end);
    if (inside.length === 0) return null;
    return {
        open: inside[0].open,
        high: Math.max(...inside.map(k => k.high)),
        low: Math.min(...inside.map(k => k.low)),
    };
};

const highLowBetween = (candles: Kline[], start: number, end: number): HighLow | null => {
    const range = rangeBetween(candles, start, end);
    return range && { high: range.high, low: range.low };
};

/** 300 candles of 4h reach back 50 days. The previous month can start before that, so it is read from 1d. */
export const buildMarketContext = (klines4h: Kline[], klines1d: Kline[], now = new Date()): MarketContext => {
    const [year, month] = [now.getUTCFullYear(), now.getUTCMonth()];
    const daysSinceMonday = (now.getUTCDay() + 6) % 7;
    const weekStart = Date.UTC(year, month, now.getUTCDate()) - daysSinceMonday * DAY_MS;
    const monthStart = Date.UTC(year, month, 1);
    const end = now.getTime() + DAY_MS;

    return {
        week: rangeBetween(klines4h, weekStart, end),
        prevWeek: highLowBetween(klines4h, weekStart - 7 * DAY_MS, weekStart),
        month: rangeBetween(klines4h, monthStart, end),
        prevMonth: highLowBetween(klines1d, Date.UTC(year, month - 1, 1), monthStart),
    };
};

export const readLive1h = (klines1h: Kline[], price: number): LiveCandle | undefined => {
    const candle = klines1h[klines1h.length - 1];
    if (!candle) return undefined;
    const { open, high, low } = candle;
    return {
        open, high, low, price,
        minutesLeft: Math.max(0, Math.round((candle.time + HOUR_MS - Date.now()) / 60_000)),
        percentTraveled: high > low ? Math.min(100, Math.max(0, ((price - low) / (high - low)) * 100)) : 0,
    };
};
