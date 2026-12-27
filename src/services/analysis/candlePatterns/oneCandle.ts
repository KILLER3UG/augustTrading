/** Patterns of a single candle. All its sizes are percents of the whole candle, high to low. */

import type { Kline } from '../MarketDataService';
import {
    isBearish, isBullish, lowerWick, matchRules, upperWick,
    type DetectedCandlePattern, type PatternDirection, type PatternRule, type RuleContext,
} from './patternRules';

interface OneCandle extends RuleContext {
    candle: Kline;
    body: number;
    upper: number;
    lower: number;
    /** Where the close sits: 0 at the low, 1 at the high. */
    closeFromLow: number;
    closeFromHigh: number;
    /** What the candles before it did. The same shape can mean the opposite after another trend. */
    trendBefore: PatternDirection;
}

/** Which colour most of the five candles before this one had. */
export const trendBefore = (newestFirst: readonly Kline[], index: number): PatternDirection => {
    const before = newestFirst.slice(index + 1, index + 6);
    const up = before.filter(isBullish).length;
    const down = before.filter(isBearish).length;
    return up > down ? 'bullish' : down > up ? 'bearish' : 'neutral';
};

const isGravestone = ({ upper, lower }: OneCandle): boolean => upper > 60 && lower < 10;
const isDragonfly = ({ upper, lower }: OneCandle): boolean => lower > 60 && upper < 10;
const hasTwoLongWicks = ({ upper, lower }: OneCandle): boolean => upper > 40 && lower > 40;

/** A candle with almost no body. It gets one of these names and no other. */
const DOJI_RULES: PatternRule<OneCandle>[] = [
    {
        name: 'gravestone_doji',
        direction: 'bearish',
        strength: 0.7,
        note: 'Doji with a long upper wick — sellers rejected the high; bearish-leaning indecision.',
        matches: isGravestone,
    },
    {
        name: 'dragonfly_doji',
        direction: 'bullish',
        strength: 0.7,
        note: 'Doji with a long lower wick — buyers rejected the low; bullish-leaning indecision.',
        matches: isDragonfly,
    },
    {
        name: 'long_legged_doji',
        direction: 'neutral',
        strength: 0.6,
        note: 'Doji with long wicks on both sides — extreme indecision, wide range.',
        matches: hasTwoLongWicks,
    },
    {
        name: 'doji',
        direction: 'neutral',
        strength: ({ body }) => (body < 5 ? 0.85 : 0.65),
        note: 'Indecision candle — body is tiny relative to total range.',
        matches: c => !isGravestone(c) && !isDragonfly(c) && !hasTwoLongWicks(c),
    },
];

const isPinBar = ({ body, upper, lower, closeFromLow }: OneCandle): boolean =>
    lower > 60 && body < 35 && upper < 25 && closeFromLow > 0.55;
const hasRejectedHigh = ({ body, upper, lower, closeFromHigh }: OneCandle): boolean =>
    upper > 60 && body < 35 && lower < 25 && closeFromHigh > 0.55;
/** A pin bar has the same shape but clearer, so it keeps its own name. */
const isHammerShape = (c: OneCandle): boolean => c.lower > 50 && c.body < 40 && c.closeFromLow > 0.55 && !isPinBar(c);
const isBeltHold = (body: number, wickAtOpen: number, wickAtClose: number): boolean =>
    body > 60 && body <= 88 && wickAtOpen < 10 && wickAtClose < 30;

const BODY_RULES: PatternRule<OneCandle>[] = [
    {
        name: 'high_wave',
        direction: 'neutral',
        strength: 0.6,
        note: 'Small body with long wicks on both sides — volatile indecision.',
        matches: c => c.body < 25 && hasTwoLongWicks(c),
    },
    {
        name: 'spinning_top',
        direction: 'neutral',
        strength: 0.55,
        note: 'Small body with wicks on both sides — indecision.',
        matches: c => c.body < 25 && c.lower > 25 && c.upper > 25 && !hasTwoLongWicks(c),
    },
    {
        name: 'bullish_pin_bar',
        direction: 'bullish',
        strength: ({ lower }) => (lower > 75 ? 0.9 : 0.75),
        note: ({ lower }) => `Lower wick ${lower.toFixed(0)}% of range — buyers rejected the low.`,
        priceLevel: ({ candle }) => candle.low,
        matches: isPinBar,
    },
    {
        name: 'bearish_shooting_star',
        direction: 'bearish',
        strength: ({ upper }) => (upper > 75 ? 0.9 : 0.75),
        note: ({ upper }) => `Upper wick ${upper.toFixed(0)}% of range — sellers rejected the high.`,
        priceLevel: ({ candle }) => candle.high,
        matches: c => c.trendBefore !== 'bearish' && hasRejectedHigh(c),
    },
    {
        name: 'inverted_hammer',
        direction: 'bullish',
        strength: 0.65,
        note: ({ upper }) => `Upper wick ${upper.toFixed(0)}% of range after a downtrend — sellers failed to follow through.`,
        priceLevel: ({ candle }) => candle.high,
        matches: c => c.trendBefore === 'bearish' && hasRejectedHigh(c),
    },
    {
        name: 'hanging_man',
        direction: 'bearish',
        strength: 0.65,
        note: 'Hammer shape after an uptrend — buyers absorbed the dip, but upside momentum is at risk.',
        priceLevel: ({ candle }) => candle.low,
        matches: c => c.trendBefore === 'bullish' && isHammerShape(c),
    },
    {
        name: 'hammer',
        direction: 'bullish',
        strength: 0.7,
        note: 'Hammer formation — buyers absorbed sell pressure at the low.',
        priceLevel: ({ candle }) => candle.low,
        matches: c => c.trendBefore !== 'bullish' && isHammerShape(c),
    },
    {
        name: 'bullish_belt_hold',
        direction: 'bullish',
        strength: 0.7,
        note: 'Opened at the low and closed near the high — buying commitment from the open.',
        matches: ({ candle, body, upper, lower }) => isBullish(candle) && isBeltHold(body, lower, upper),
    },
    {
        name: 'bearish_belt_hold',
        direction: 'bearish',
        strength: 0.7,
        note: 'Opened at the high and closed near the low — selling commitment from the open.',
        matches: ({ candle, body, upper, lower }) => isBearish(candle) && isBeltHold(body, upper, lower),
    },
    {
        name: 'bullish_marubozu',
        direction: 'bullish',
        strength: 0.8,
        note: ({ body }) => `Body ${body.toFixed(0)}% of range — strong directional conviction.`,
        matches: ({ candle, body }) => isBullish(candle) && body > 88,
    },
    {
        name: 'bearish_marubozu',
        direction: 'bearish',
        strength: 0.8,
        note: ({ body }) => `Body ${body.toFixed(0)}% of range — strong directional conviction.`,
        matches: ({ candle, body }) => isBearish(candle) && body > 88,
    },
];

export const oneCandlePatterns = (candle: Kline, before: PatternDirection, index: number): DetectedCandlePattern[] => {
    const range = candle.high - candle.low;
    if (range === 0) return [];
    const body = (Math.abs(candle.close - candle.open) / range) * 100;
    return matchRules(body < 10 ? DOJI_RULES : BODY_RULES, {
        candle,
        level: candle.close,
        body,
        upper: upperWick(candle),
        lower: lowerWick(candle),
        closeFromLow: (candle.close - candle.low) / range,
        closeFromHigh: (candle.high - candle.close) / range,
        trendBefore: before,
    }, index);
};
