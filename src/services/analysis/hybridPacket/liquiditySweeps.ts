/** Checks whether the last closed candle swept or broke a key level. */
import type { HarnessTimeframe } from '../../../constants/harnessDataContract';
import { fmtPricePlain } from '../../../utils/formatters';
import type { Kline } from '../MarketDataService';

interface SweepLevel {
    price: number;
    label: string;
}

type SweepRead = Pick<LiquiditySweep, 'type' | 'direction' | 'text'>;

export interface LiquiditySweep {
    timeframe: HarnessTimeframe;
    levelLabel: string;
    level: number;
    candleHigh: number;
    candleLow: number;
    close: number;
    /** `sweep_reject`: the wick went through and the close came back. `close_beyond`: it closed on the other side. */
    type: 'sweep_reject' | 'close_beyond';
    direction: 'bullish' | 'bearish';
    text: string;
}

/** Price must pass the level by 0.05% to count. */
const BEYOND = 0.0005;
/** A break must open within 0.5% of the level. Otherwise every candle above an old level would count as one. */
const OPENED_NEAR = 0.005;

const readLevel = ({ open, high, low, close }: Kline, { price, label }: SweepLevel): SweepRead | null => {
    const beyond = price * BEYOND;
    const at = `$${fmtPricePlain(price)}`;
    const closed = `$${fmtPricePlain(close)}`;

    if (high > price + beyond && close < price) {
        return {
            type: 'sweep_reject', direction: 'bearish',
            text: `wick swept ABOVE ${label} (${at} → high $${fmtPricePlain(high)}) and closed BELOW (${closed}) — rejection`,
        };
    }
    if (low < price - beyond && close > price) {
        return {
            type: 'sweep_reject', direction: 'bullish',
            text: `wick swept BELOW ${label} (${at} → low $${fmtPricePlain(low)}) and closed ABOVE (${closed}) — rejection`,
        };
    }
    if (close > price + beyond && low >= price && open <= price * (1 + OPENED_NEAR)) {
        return { type: 'close_beyond', direction: 'bullish', text: `closed ABOVE ${label} (${at}) at ${closed} — break` };
    }
    if (close < price - beyond && high <= price && open >= price * (1 - OPENED_NEAR)) {
        return { type: 'close_beyond', direction: 'bearish', text: `closed BELOW ${label} (${at}) at ${closed} — breakdown` };
    }
    return null;
};

/** The newest candle is still open, so the one before it is read. */
export const detectLiquiditySweeps = (
    entries: { timeframe: HarnessTimeframe; klines: Kline[]; levels: SweepLevel[] }[],
    maxPerTimeframe = 2,
): LiquiditySweep[] => entries.flatMap(({ timeframe, klines, levels }) => {
    const candle = klines[klines.length - 2];
    if (!candle) return [];
    return levels
        .filter(level => Number.isFinite(level.price) && level.price > 0)
        .flatMap(level => {
            const read = readLevel(candle, level);
            return read ? [{
                timeframe, levelLabel: level.label, level: level.price,
                candleHigh: candle.high, candleLow: candle.low, close: candle.close, ...read,
            }] : [];
        })
        .slice(0, maxPerTimeframe);
});
