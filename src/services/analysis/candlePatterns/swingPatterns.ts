/** Patterns of the swing highs and lows: double tops, breaks of the last swing, and failed breaks. */

import type { Kline } from '../MarketDataService';
import { matchRules, percentApart, type DetectedCandlePattern, type PatternRule, type RuleContext } from './patternRules';

interface Swing { index: number; price: number }
/** Newest first. Index 0 is the newest candle. */
export interface Swings { highs: Swing[]; lows: Swing[] }

/** A swing high is higher than the two candles on each side of it. A swing low is lower. */
export const findSwings = (newestFirst: readonly Kline[]): Swings => {
    const swings: Swings = { highs: [], lows: [] };
    for (let i = 2; i < newestFirst.length - 2; i++) {
        const { high, low } = newestFirst[i];
        const around = [i - 2, i - 1, i + 1, i + 2].map(j => newestFirst[j]);
        if (around.every(k => high > k.high)) swings.highs.push({ index: i, price: high });
        if (around.every(k => low < k.low)) swings.lows.push({ index: i, price: low });
    }
    return swings;
};

/** How often a swing is higher or lower than the one before it in time. */
export const countSwingSteps = ({ highs, lows }: Swings) => {
    const steps = (swings: Swing[]) => {
        const older = swings.slice(1);
        return {
            up: older.filter((swing, i) => swings[i].price > swing.price).length,
            down: older.filter((swing, i) => swings[i].price < swing.price).length,
        };
    };
    const high = steps(highs);
    const low = steps(lows);
    return { higherHighs: high.up, higherLows: low.up, lowerHighs: high.down, lowerLows: low.down };
};

/** The newest candle against the last two swings of one side. */
interface SwingContext extends RuleContext { candle: Kline; last: Swing; before?: Swing }

/** Two swings this close, in percent, count as the same level. */
const SAME_LEVEL_PERCENT = 0.3;
const gap = ({ last, before }: SwingContext): number => before ? percentApart(before.price, last.price) : Infinity;
const isSameLevel = (c: SwingContext): boolean => gap(c) < SAME_LEVEL_PERCENT;

const DOUBLE_TOP: PatternRule<SwingContext> = {
    name: 'double_top',
    direction: 'bearish',
    strength: 0.75,
    note: c => `Two swing highs within ${gap(c).toFixed(2)}% — failed break higher.`,
    matches: isSameLevel,
};

const DOUBLE_BOTTOM: PatternRule<SwingContext> = {
    name: 'double_bottom',
    direction: 'bullish',
    strength: 0.75,
    note: c => `Two swing lows within ${gap(c).toFixed(2)}% — failed break lower.`,
    matches: isSameLevel,
};

/** The close is past the last swing, so the move goes on. */
const BREAK_UP: PatternRule<SwingContext> = {
    name: 'bullish_bos',
    direction: 'bullish',
    strength: 0.8,
    note: ({ candle, level }) => `Close ${candle.close} above recent swing high ${level}.`,
    matches: ({ candle, level }) => candle.close > level,
};

const BREAK_DOWN: PatternRule<SwingContext> = {
    name: 'bearish_bos',
    direction: 'bearish',
    strength: 0.8,
    note: ({ candle, level }) => `Close ${candle.close} below recent swing low ${level}.`,
    matches: ({ candle, level }) => candle.close < level,
};

/** A break against the way the swings were going, so the trend may have turned. */
const TURN_UP: PatternRule<SwingContext> = {
    name: 'bullish_cho_ch',
    direction: 'bullish',
    strength: 0.7,
    note: 'Close broke the most recent swing high after declining highs — change of character.',
    matches: ({ candle, last, before }) => before !== undefined && last.price < before.price && candle.close > last.price,
};

const TURN_DOWN: PatternRule<SwingContext> = {
    name: 'bearish_cho_ch',
    direction: 'bearish',
    strength: 0.7,
    note: 'Close broke the most recent swing low after rising lows — change of character.',
    matches: ({ candle, last, before }) => before !== undefined && last.price > before.price && candle.close < last.price,
};

/** The wick went past the last swing but the close came back, so the break failed. */
const FAILED_BREAK_DOWN: PatternRule<SwingContext> = {
    name: 'bullish_sfp',
    direction: 'bullish',
    strength: 0.7,
    note: ({ candle, level }) => `Low ${candle.low} swept below swing low ${level} but closed back above — failed break.`,
    matches: ({ candle, level }) => candle.low < level && candle.close > level,
};

const FAILED_BREAK_UP: PatternRule<SwingContext> = {
    name: 'bearish_sfp',
    direction: 'bearish',
    strength: 0.7,
    note: ({ candle, level }) => `High ${candle.high} swept above swing high ${level} but closed back below — failed break.`,
    matches: ({ candle, level }) => candle.high > level && candle.close < level,
};

export const swingPatterns = (candle: Kline, { highs, lows }: Swings): DetectedCandlePattern[] => {
    const match = (rule: PatternRule<SwingContext>, [last, before]: Swing[], index = 0): DetectedCandlePattern[] =>
        last ? matchRules([rule], { candle, last, before, level: last.price }, index) : [];
    return [
        ...match(DOUBLE_TOP, highs, highs[0]?.index),
        ...match(DOUBLE_BOTTOM, lows, lows[0]?.index),
        ...match(BREAK_UP, highs),
        ...match(BREAK_DOWN, lows),
        ...match(TURN_UP, highs),
        ...match(TURN_DOWN, lows),
        ...match(FAILED_BREAK_DOWN, lows),
        ...match(FAILED_BREAK_UP, highs),
    ];
};
