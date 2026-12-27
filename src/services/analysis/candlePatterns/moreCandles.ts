/** Patterns of three, four and five candles. */

import type { Kline } from '../MarketDataService';
import {
    bodyBottom, bodyMiddle, bodySize, bodyTop, isBearish, isBullish, lowerWick, matchRules, percentApart, upperWick,
    type DetectedCandlePattern, type PatternRule, type RuleContext,
} from './patternRules';

// ─── Three candles ──────────────────────────────────────────────────────────

interface ThreeCandles extends RuleContext { prev: Kline; mid: Kline; curr: Kline }

const all = (c: ThreeCandles, test: (k: Kline) => boolean): boolean => [c.prev, c.mid, c.curr].every(test);
const closesRise = ({ prev, mid, curr }: ThreeCandles): boolean => curr.close > mid.close && mid.close > prev.close;
const closesFall = ({ prev, mid, curr }: ThreeCandles): boolean => curr.close < mid.close && mid.close < prev.close;

const isDoji = (k: Kline): boolean => bodySize(k) < 0.1;
const isWithinBody = (price: number, k: Kline): boolean => price >= bodyBottom(k) && price <= bodyTop(k);
const isBodyInside = (inner: Kline, outer: Kline): boolean => isWithinBody(bodyTop(inner), outer) && isWithinBody(bodyBottom(inner), outer);

const isStar = ({ prev, mid, curr }: ThreeCandles): boolean =>
    bodySize(prev) > 0.5 && bodySize(curr) > 0.5 && bodySize(mid) < bodySize(prev) * 0.4;

/** Three clear candles, each of which opens inside the body before it. */
const isSteadyMarch = (c: ThreeCandles): boolean =>
    all(c, k => bodySize(k) > 0.3) && isWithinBody(c.mid.open, c.prev) && isWithinBody(c.curr.open, c.mid);

const THREE_CANDLE_RULES: PatternRule<ThreeCandles>[] = [
    {
        name: 'morning_star',
        direction: 'bullish',
        strength: 0.85,
        note: 'Bearish → indecision → bullish reversal pattern.',
        matches: c => isBearish(c.prev) && isBullish(c.curr) && isStar(c) && c.curr.close > bodyMiddle(c.prev),
    },
    {
        name: 'evening_star',
        direction: 'bearish',
        strength: 0.85,
        note: 'Bullish → indecision → bearish reversal pattern.',
        matches: c => isBullish(c.prev) && isBearish(c.curr) && isStar(c) && c.curr.close < bodyMiddle(c.prev),
    },
    {
        name: 'three_white_soldiers',
        direction: 'bullish',
        strength: 0.8,
        note: 'Three strong bullish candles, each opening within the prior body and closing near its high.',
        matches: c => all(c, isBullish) && isSteadyMarch(c) && all(c, k => upperWick(k) < 30) && closesRise(c),
    },
    {
        name: 'three_black_crows',
        direction: 'bearish',
        strength: 0.8,
        note: 'Three strong bearish candles, each opening within the prior body and closing near its low.',
        matches: c => all(c, isBearish) && isSteadyMarch(c) && all(c, k => lowerWick(k) < 30) && closesFall(c),
    },
    {
        name: 'three_inside_up',
        direction: 'bullish',
        strength: 0.75,
        note: 'Small bullish candle inside the bearish body, then a close above it — reversal.',
        matches: ({ prev, mid, curr }) =>
            isBearish(prev) && isBullish(mid) && isBullish(curr) && isBodyInside(mid, prev) && curr.close > prev.open,
    },
    {
        name: 'three_inside_down',
        direction: 'bearish',
        strength: 0.75,
        note: 'Small bearish candle inside the bullish body, then a close below it — reversal.',
        matches: ({ prev, mid, curr }) =>
            isBullish(prev) && isBearish(mid) && isBearish(curr) && isBodyInside(mid, prev) && curr.close < prev.open,
    },
    {
        name: 'bullish_fvg',
        direction: 'bullish',
        strength: 0.6,
        note: ({ prev, mid }) => `Unfilled gap zone between ${prev.high} and ${mid.low} — bullish fair value gap.`,
        priceLevel: ({ prev, mid }) => (prev.high + mid.low) / 2,
        matches: ({ prev, mid, curr }) => mid.low > prev.high && curr.low > prev.high,
    },
    {
        name: 'bearish_fvg',
        direction: 'bearish',
        strength: 0.6,
        note: ({ prev, mid }) => `Unfilled gap zone between ${mid.high} and ${prev.low} — bearish fair value gap.`,
        priceLevel: ({ prev, mid }) => (mid.high + prev.low) / 2,
        matches: ({ prev, mid, curr }) => mid.high < prev.low && curr.high < prev.low,
    },
    {
        name: 'abandoned_baby_bullish',
        direction: 'bullish',
        strength: 0.9,
        note: 'Gap down, doji, gap up — sellers abandoned the move, buyers took over.',
        matches: ({ prev, mid, curr }) =>
            isDoji(mid) && isBearish(prev) && mid.high < prev.low && isBullish(curr) && curr.low > mid.high,
    },
    {
        name: 'abandoned_baby_bearish',
        direction: 'bearish',
        strength: 0.9,
        note: 'Gap up, doji, gap down — buyers abandoned the move, sellers took over.',
        matches: ({ prev, mid, curr }) =>
            isDoji(mid) && isBullish(prev) && mid.low > prev.high && isBearish(curr) && curr.high < mid.low,
    },
    {
        name: 'tri_star_bullish',
        direction: 'bullish',
        strength: 0.6,
        note: 'Three dojis with rising closes — indecision drifting bullish.',
        matches: c => all(c, isDoji) && closesRise(c),
    },
    {
        name: 'tri_star_bearish',
        direction: 'bearish',
        strength: 0.6,
        note: 'Three dojis with falling closes — indecision drifting bearish.',
        matches: c => all(c, isDoji) && closesFall(c),
    },
    {
        name: 'upside_gap_two_crows',
        direction: 'bearish',
        strength: 0.7,
        note: 'Two bearish candles gapped up after strength and faded into the gap — bearish warning.',
        matches: ({ prev, mid, curr }) => isBullish(prev) && isBearish(mid) && isBearish(curr)
            && mid.low > prev.high && isWithinBody(curr.open, mid) && curr.close < mid.close && curr.close > prev.close,
    },
    {
        name: 'stick_sandwich',
        direction: 'bullish',
        strength: 0.7,
        note: 'Middle bearish candle closed at the first bullish open, then buyers returned — the dip was bought.',
        matches: ({ prev, mid, curr }) => isBullish(prev) && isBearish(mid) && isBullish(curr)
            && percentApart(mid.close, prev.open) < 0.15 && curr.close > prev.close,
    },
];

export const threeCandlePatterns = (curr: Kline, mid: Kline, prev: Kline, index: number): DetectedCandlePattern[] =>
    matchRules(THREE_CANDLE_RULES, { curr, mid, prev, level: curr.close }, index);

// ─── Four and five candles ──────────────────────────────────────────────────

/** A run of candles: the oldest, those between in order of time, and the newest. */
interface CandleRun extends RuleContext { first: Kline; between: Kline[]; last: Kline }

const strikesBack = ({ first, between, last }: CandleRun, isTrend: (k: Kline) => boolean): boolean =>
    [first, ...between].every(isTrend) && bodySize(last) > 0.5;

const FOUR_CANDLE_RULES: PatternRule<CandleRun>[] = [
    {
        name: 'three_line_strike_bullish',
        direction: 'bullish',
        strength: 0.75,
        note: 'Three rising bullish candles, then a bearish candle closing below the first open — the pullback was absorbed.',
        matches: c => strikesBack(c, isBullish) && isBearish(c.last)
            && c.between[1].close > c.between[0].close && c.between[0].close > c.first.close && c.last.close < c.first.open,
    },
    {
        name: 'three_line_strike_bearish',
        direction: 'bearish',
        strength: 0.75,
        note: 'Three falling bearish candles, then a bullish candle closing above the first open — the bounce failed.',
        matches: c => strikesBack(c, isBearish) && isBullish(c.last)
            && c.between[1].close < c.between[0].close && c.between[0].close < c.first.close && c.last.close > c.first.open,
    },
];

/** Three small candles rest inside a large one, and then the trend goes on. */
const restsInside = ({ first, between, last }: CandleRun, isAgainst: (k: Kline) => boolean): boolean =>
    bodySize(first) > 0.5 && bodySize(last) > 0.5
    && between.every(k => isAgainst(k) && bodySize(k) < bodySize(first) * 0.6 && k.high <= first.high && k.low >= first.low);

const FIVE_CANDLE_RULES: PatternRule<CandleRun>[] = [
    {
        name: 'rising_three_methods',
        direction: 'bullish',
        strength: 0.75,
        note: 'Strong bullish candle, three small bearish pullbacks inside its range, then a strong close above — trend resumed.',
        matches: c => isBullish(c.first) && isBullish(c.last) && restsInside(c, isBearish) && c.last.close > c.first.close,
    },
    {
        name: 'falling_three_methods',
        direction: 'bearish',
        strength: 0.75,
        note: 'Strong bearish candle, three small bullish pullbacks inside its range, then a strong close below — downtrend resumed.',
        matches: c => isBearish(c.first) && isBearish(c.last) && restsInside(c, isBullish) && c.last.close < c.first.close,
    },
];

/** Four or five candles, newest first. */
export const candleRunPatterns = (newestFirst: readonly Kline[], index: number): DetectedCandlePattern[] => {
    const [first, ...rest] = [...newestFirst].reverse();
    const last = newestFirst[0];
    const run: CandleRun = { first, between: rest.slice(0, -1), last, level: last.close };
    return matchRules(newestFirst.length === 4 ? FOUR_CANDLE_RULES : FIVE_CANDLE_RULES, run, index);
};
