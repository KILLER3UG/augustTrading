/** Patterns of two candles. */

import type { Kline } from '../MarketDataService';
import {
    bodyBottom, bodyMiddle, bodySize, bodyTop, isBearish, isBullish, matchRules, percentApart,
    type DetectedCandlePattern, type PatternRule, type RuleContext,
} from './patternRules';

interface TwoCandles extends RuleContext { prev: Kline; curr: Kline }

const turnsUp = ({ prev, curr }: TwoCandles): boolean => isBearish(prev) && isBullish(curr);
const turnsDown = ({ prev, curr }: TwoCandles): boolean => isBullish(prev) && isBearish(curr);

/** Two prices this close, in percent, count as the same level. */
const SAME_LEVEL_PERCENT = 0.15;
const lowGap = ({ prev, curr }: TwoCandles): number => percentApart(curr.low, prev.low);
const highGap = ({ prev, curr }: TwoCandles): number => percentApart(curr.high, prev.high);
const closesAtSameLevel = ({ prev, curr }: TwoCandles): boolean => percentApart(curr.close, prev.close) < SAME_LEVEL_PERCENT;

const hasEngulfingBody = ({ prev, curr }: TwoCandles): boolean => bodySize(curr) > bodySize(prev) * 0.8;

/** A small body inside the large body before it. */
const isInsideBody = ({ prev, curr }: TwoCandles): boolean => {
    const prevBody = bodyTop(prev) - bodyBottom(prev);
    const prevRange = prev.high - prev.low;
    return prevRange > 0 && prevBody / prevRange > 0.4
        && bodyTop(curr) <= bodyTop(prev) && bodyBottom(curr) >= bodyBottom(prev)
        && bodyTop(curr) - bodyBottom(curr) < prevBody * 0.7;
};

/** A candle without a body, wicks and all inside the large body before it. */
const isDojiInsideBody = ({ prev, curr }: TwoCandles): boolean =>
    bodySize(curr) < 0.1 && bodySize(prev) > 0.5 && curr.high <= bodyTop(prev) && curr.low >= bodyBottom(prev);

const areBothLarge = ({ prev, curr }: TwoCandles): boolean => bodySize(prev) > 0.8 && bodySize(curr) > 0.8;

const RULES: PatternRule<TwoCandles>[] = [
    {
        name: 'bullish_engulfing',
        direction: 'bullish',
        strength: 0.8,
        note: 'Bullish candle engulfs prior bearish candle body.',
        matches: c => turnsUp(c) && c.curr.open <= c.prev.close && c.curr.close >= c.prev.open && hasEngulfingBody(c),
    },
    {
        name: 'bearish_engulfing',
        direction: 'bearish',
        strength: 0.8,
        note: 'Bearish candle engulfs prior bullish candle body.',
        matches: c => turnsDown(c) && c.curr.open >= c.prev.close && c.curr.close <= c.prev.open && hasEngulfingBody(c),
    },
    {
        name: 'tweezer_bottom',
        direction: 'bullish',
        strength: 0.7,
        note: c => `Two-candle low test within ${lowGap(c).toFixed(2)}% — buyers defended.`,
        priceLevel: ({ curr }) => curr.low,
        matches: c => turnsUp(c) && lowGap(c) < SAME_LEVEL_PERCENT,
    },
    {
        name: 'tweezer_top',
        direction: 'bearish',
        strength: 0.7,
        note: c => `Two-candle high test within ${highGap(c).toFixed(2)}% — sellers defended.`,
        priceLevel: ({ curr }) => curr.high,
        matches: c => turnsDown(c) && highGap(c) < SAME_LEVEL_PERCENT,
    },
    {
        name: 'bullish_harami',
        direction: 'bullish',
        strength: 0.65,
        note: 'Small bullish candle nested inside the prior bearish body — selling momentum paused.',
        matches: c => turnsUp(c) && isInsideBody(c),
    },
    {
        name: 'bearish_harami',
        direction: 'bearish',
        strength: 0.65,
        note: 'Small bearish candle nested inside the prior bullish body — buying momentum paused.',
        matches: c => turnsDown(c) && isInsideBody(c),
    },
    {
        name: 'piercing_line',
        direction: 'bullish',
        strength: 0.7,
        note: 'Bullish candle closed more than halfway into the prior bearish body.',
        matches: c => turnsUp(c)
            && c.curr.open < c.prev.close && c.curr.close > bodyMiddle(c.prev) && c.curr.close < c.prev.open,
    },
    {
        name: 'dark_cloud_cover',
        direction: 'bearish',
        strength: 0.7,
        note: 'Bearish candle closed more than halfway into the prior bullish body.',
        matches: c => turnsDown(c)
            && c.curr.open > c.prev.close && c.curr.close < bodyMiddle(c.prev) && c.curr.close > c.prev.open,
    },
    {
        name: 'harami_cross',
        direction: 'bullish',
        strength: 0.7,
        note: 'Doji nested inside a large bearish body — selling momentum stalled.',
        matches: c => isBearish(c.prev) && isDojiInsideBody(c),
    },
    {
        name: 'harami_cross',
        direction: 'bearish',
        strength: 0.7,
        note: 'Doji nested inside a large bullish body — buying momentum stalled.',
        matches: c => !isBearish(c.prev) && isDojiInsideBody(c),
    },
    {
        name: 'kicking_bullish',
        direction: 'bullish',
        strength: 0.85,
        note: 'Bearish marubozu gapped up into a bullish marubozu — decisive reversal.',
        matches: c => areBothLarge(c) && turnsUp(c) && c.curr.low > c.prev.high,
    },
    {
        name: 'kicking_bearish',
        direction: 'bearish',
        strength: 0.85,
        note: 'Bullish marubozu gapped down into a bearish marubozu — decisive reversal.',
        matches: c => areBothLarge(c) && turnsDown(c) && c.curr.high < c.prev.low,
    },
    {
        name: 'meeting_lines_bullish',
        direction: 'bullish',
        strength: 0.65,
        note: 'Bullish candle closed at the prior bearish close — support defended at that level.',
        matches: c => turnsUp(c) && closesAtSameLevel(c),
    },
    {
        name: 'meeting_lines_bearish',
        direction: 'bearish',
        strength: 0.65,
        note: 'Bearish candle closed at the prior bullish close — resistance defended at that level.',
        matches: c => turnsDown(c) && closesAtSameLevel(c),
    },
    {
        name: 'thrusting_line',
        direction: 'bullish',
        strength: 0.6,
        note: 'Bullish candle thrust into the prior bearish body but below its midpoint — weak recovery.',
        matches: c => turnsUp(c)
            && c.curr.open < c.prev.close && c.curr.close > c.prev.close && c.curr.close < bodyMiddle(c.prev),
    },
];

export const twoCandlePatterns = (curr: Kline, prev: Kline, index: number): DetectedCandlePattern[] =>
    matchRules(RULES, { curr, prev, level: curr.close }, index);
