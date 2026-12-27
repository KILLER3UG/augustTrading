/** Names the one pattern the newest bars show. Bars come newest first. */
import type { ChartBar } from './chartBar';

export interface BarPattern {
    type: 'consecutive' | 'engulfing' | 'inside' | 'hammer' | 'doji_star' | 'pinbar' | 'none';
    direction?: 'bullish' | 'bearish';
    /** From 0 to 1. */
    strength: number;
}

export const NO_PATTERN: BarPattern = { type: 'none', strength: 0 };

const runOfBars = (bars: ChartBar[]): BarPattern | null => {
    if (bars.length < 3) return null;
    const newest = bars.slice(0, 4);
    for (const direction of ['bullish', 'bearish'] as const) {
        const count = newest.filter(b => b.direction === direction).length;
        if (count >= 3) return { type: 'consecutive', direction, strength: count / 4 };
    }
    return null;
};

const engulfing = (current: ChartBar, previous: ChartBar): BarPattern | null => {
    if (current.bodySize <= previous.bodySize * 1.5) return null;
    if (current.direction === 'bullish' && previous.direction === 'bearish'
        && current.close > previous.open && current.open < previous.close) {
        return { type: 'engulfing', direction: 'bullish', strength: 0.8 };
    }
    if (current.direction === 'bearish' && previous.direction === 'bullish'
        && current.close < previous.open && current.open > previous.close) {
        return { type: 'engulfing', direction: 'bearish', strength: 0.8 };
    }
    return null;
};

/** The first match wins, so the order here is the order of importance. */
export const findBarPattern = (bars: ChartBar[]): BarPattern => {
    if (bars.length < 2) return NO_PATTERN;
    const [current, previous] = bars;

    const larger = runOfBars(bars) ?? engulfing(current, previous);
    if (larger) return larger;

    if (current.high < previous.high && current.low > previous.low) {
        return { type: 'inside', strength: 0.6 };
    }
    if (current.lowerWickRatio > 0.6 && current.bodySize < 30) {
        return { type: 'hammer', direction: 'bullish', strength: 0.7 };
    }
    if (current.upperWickRatio > 0.6 && current.bodySize < 30) {
        return { type: 'pinbar', direction: 'bearish', strength: 0.7 };
    }
    if (current.direction === 'doji' && previous.bodySize > 50) {
        return { type: 'doji_star', direction: previous.direction === 'bullish' ? 'bearish' : 'bullish', strength: 0.65 };
    }
    return NO_PATTERN;
};
