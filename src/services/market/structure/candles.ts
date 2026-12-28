/** Shared by the parts of the structure read. */

import type { Kline } from '../../../types';
import { fmtPricePlain } from '../../../utils/formatters';
import { atrSeries, lastOf } from '../../trade/chartIndicators';

/** The last candle may still be open, so it never makes an event. */
export const closedCandles = (klines: Kline[], count = Infinity): Kline[] => klines.slice(0, -1).slice(-count);

export const highest = (candles: Kline[]): number => Math.max(...candles.map(k => k.high));
export const lowest = (candles: Kline[]): number => Math.min(...candles.map(k => k.low));

export const usd = (price: number): string => `$${fmtPricePlain(price)}`;

/** How far a price is from now, such as `+1.25%`. */
export const awayFrom = (currentPrice: number, price: number): string => {
    const percent = currentPrice > 0 ? ((price - currentPrice) / currentPrice) * 100 : 0;
    return `${percent >= 0 ? '+' : ''}${percent.toFixed(2)}%`;
};

/** Average true range with Wilder's smoothing, the same series that the chart draws. 0 without enough candles. */
export const atr14 = (klines: Kline[], period = 14): number => {
    const ks = closedCandles(klines);
    if (ks.length <= period) return 0;
    const atr = lastOf(atrSeries(ks.map(k => k.high), ks.map(k => k.low), ks.map(k => k.close), period));
    return typeof atr === 'number' && Number.isFinite(atr) ? atr : 0;
};
