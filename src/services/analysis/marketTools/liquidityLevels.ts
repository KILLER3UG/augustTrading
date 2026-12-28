import { detectEqualLevels } from '../../market/structure/equalLevels';
import { detectSweepReversals } from '../../market/structure/sweepReversals';
import type { Kline } from '../../../types/message';

interface EqualLevel { price: number; touches: number }

/** Highs or lows at nearly the same price, where many stops wait, and the moves that ran through one and came back. */
export const readLiquidityLevels = (
    candles: Kline[], atr: number,
): { equalLevels: EqualLevel[]; sweeps: ReturnType<typeof detectSweepReversals> } => {
    const { equalHighs, equalLows } = detectEqualLevels(candles, 60);
    const equalLevels = [...equalHighs, ...equalLows].map(({ level, touches }) => ({ price: level, touches }));
    const named = equalLevels.map(({ price }) => ({ price, label: 'equal_levels' }));
    return { equalLevels, sweeps: detectSweepReversals(candles, named, { atr }) };
};
