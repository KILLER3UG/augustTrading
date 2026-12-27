/** A candle as one line of text. `Kline.time` is in milliseconds, as `phtStamp` wants it; only the chart uses seconds. */

import { phtStamp } from './timezone';

interface KlineRowInput {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
}

const rounded = (v: number): number =>
    v >= 1000 ? Math.round(v) : Number(v.toFixed(v >= 1 ? 2 : 4));

/** Compact row for the multi-timeframe compendium: rounded prices + volume. */
export const compactKlineRow = (k: KlineRowInput): string =>
    `${phtStamp(k.time)} O${rounded(k.open)} H${rounded(k.high)} L${rounded(k.low)} C${rounded(k.close)} V${Math.round(k.volume)}`;

/** Full row for get_chart_view: exact OHLC and volume, same PHT stamp. */
export const fullKlineRow = (k: KlineRowInput): string =>
    `${phtStamp(k.time)} O${k.open} H${k.high} L${k.low} C${k.close} V${k.volume}`;
