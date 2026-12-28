import type { Kline } from '../../../types';
import { atr14, closedCandles, highest, lowest, usd } from './candles';

const LOOKBACK = 40;
const MAX_BLOCKS = 2;
const MIN_MOVE_ATR = 2;

/** The last candle before a strong move the other way. */
export interface OrderBlock {
    direction: 'bullish' | 'bearish';
    top: number;
    bottom: number;
    /** Among the last closed candles that were looked at. */
    index: number;
    /** Size of the move that confirms it, in ATR. */
    displacementAtr: number;
}

/** A strong move is three candles that cover at least 2 × ATR and close further and further away. Newest first. */
export const detectOrderBlocks = (klines: Kline[]): OrderBlock[] => {
    const ks = closedCandles(klines, LOOKBACK);
    const atr = atr14(klines);
    if (ks.length < 8 || atr <= 0) return [];
    const blocks: OrderBlock[] = [];
    for (let i = ks.length - 5; i >= 0 && blocks.length < MAX_BLOCKS; i--) {
        const block = ks[i];
        const move = ks.slice(i + 1, i + 4);
        const displacementAtr = (highest(move) - lowest(move)) / atr;
        if (displacementAtr < MIN_MOVE_ATR) continue;
        const isUp = move.every(k => k.close > block.close) && move[2].close > move[0].close;
        const isDown = move.every(k => k.close < block.close) && move[2].close < move[0].close;
        const isBullish = block.close < block.open && isUp;
        const isBearish = block.close > block.open && isDown;
        if (!isBullish && !isBearish) continue;
        blocks.push({
            direction: isBullish ? 'bullish' : 'bearish', top: block.high, bottom: block.low, index: i, displacementAtr,
        });
    }
    return blocks;
};

export const describeOrderBlock = (o: OrderBlock): string =>
    `${o.direction} OB ${usd(o.bottom)}–${usd(o.top)} (${o.displacementAtr.toFixed(1)}×ATR displacement leg)`;
