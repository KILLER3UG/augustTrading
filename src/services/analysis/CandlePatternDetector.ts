/**
 * CandlePatternDetector - Lightweight classical pattern recognition over a
 * rolling window of OHLCV candles.
 *
 * This is the "what a human trader would see on the chart" layer that
 * bridges the raw kline feed and the AI prompt. The detector intentionally
 * trades a bit of nuance for cheap, explainable rules so the model can
 * reason about *which* pattern fired and *where* (index in the window).
 *
 * Scope (the standard classical set a human trader would name on a chart):
 *   - single-candle: pin bar, hammer, hanging man, shooting star,
 *                    inverted hammer, doji, spinning top, marubozu,
 *                    belt hold
 *   - two-candle:    bullish / bearish engulfing, tweezer top / bottom,
 *                    bullish / bearish harami, piercing line,
 *                    dark cloud cover
 *   - three-candle:  morning star, evening star, three white soldiers,
 *                    three black crows, three inside up / down,
 *                    bullish / bearish fair value gap (FVG)
 *   - structure:     double top, double bottom, higher-high / higher-low
 *                    trend, lower-high / lower-low trend, BOS (break of
 *                    structure), CHoCH (change of character), SFP
 *                    (sweep of liquidity / failed break) on the recent swing
 *
 * Everything is deterministic and order-N (single pass over the window),
 * so it can run on every analysis without measurable cost.
 */

import { Kline } from './MarketDataService';

export type PatternDirection = 'bullish' | 'bearish' | 'neutral';

export interface DetectedCandlePattern {
    /** Stable name used in the prompt. Always one of the documented set. */
    name: string;
    /** Index in the analyzed window. 0 = most recent candle. */
    index: number;
    /** Direction bias implied by the pattern. */
    direction: PatternDirection;
    /** 0-1 confidence. Lower for ambiguous shapes, higher for textbook. */
    strength: number;
    /** Human-readable price anchor(s) — the level(s) the pattern forms at. */
    priceLevel?: number;
    /** Short reasoning for transparency. */
    note?: string;
}

export interface CandlePatternScan {
    windowSize: number;
    patterns: DetectedCandlePattern[];
    /** Last 30 completed candles' compact OHLCV, oldest first. */
    candles: Kline[];
    /** Quick visual sequence the model can "imagine" — same idea as the
     *  existing `candleHistory.sequence`, but built on the larger window.
     *  '⚪' = doji (close === open): a NEUTRAL print, not a bearish one. */
    sequence: ('🟢' | '🔴' | '⚪')[];
    bullishCount: number;
    bearishCount: number;
    dominantTrend: 'bullish' | 'bearish' | 'neutral';
    /** Pivot highs / lows the structural patterns were anchored to. */
    recentSwingHigh?: number;
    recentSwingLow?: number;
    /** Higher-high / higher-low counts used by the trend-structure call. */
    higherHighs: number;
    higherLows: number;
    lowerHighs: number;
    lowerLows: number;
}

const DEFAULT_WINDOW = 30;

const bodyPct = (k: Kline): number => (k.open === 0 ? 0 : ((k.close - k.open) / k.open) * 100);
const upperWickPct = (k: Kline): number => {
    const r = k.high - k.low;
    return r === 0 ? 0 : ((k.high - Math.max(k.open, k.close)) / r) * 100;
};
const lowerWickPct = (k: Kline): number => {
    const r = k.high - k.low;
    return r === 0 ? 0 : ((Math.min(k.open, k.close) - k.low) / r) * 100;
};
const isBullish = (k: Kline): boolean => k.close > k.open;
const isBearish = (k: Kline): boolean => k.close < k.open;

// ---------------------------------------------------------------------------
// DIRECTION-KEYED MIRRORS
// ---------------------------------------------------------------------------

/**
 * A mirrored family is one geometry with opposite meaning. Instead of
 * repeating the condition and the push for each side, a family is ONE table
 * keyed by direction; the detector walks both keys in order. `level` is the
 * family's default price anchor (the current candle's close) and a variant
 * overrides `priceLevel` only when it anchors somewhere else (a wick, a gap
 * midpoint).
 */
type DirectionKey = 'bullish' | 'bearish';

const DIRECTIONS: DirectionKey[] = ['bullish', 'bearish'];

interface MirrorRule<Ctx extends { level: number }> {
    /** Whether this direction of the family fired on the given candles. */
    matches: (ctx: Ctx) => boolean;
    name: string;
    strength: number;
    note: string | ((ctx: Ctx) => string);
    priceLevel?: (ctx: Ctx) => number;
}

type MirrorTable<Ctx extends { level: number }> = Record<DirectionKey, MirrorRule<Ctx>>;

function emitMirrored<Ctx extends { level: number }>(
    out: DetectedCandlePattern[],
    idx: number,
    table: MirrorTable<Ctx>,
    ctx: Ctx
): void {
    for (const direction of DIRECTIONS) {
        const rule = table[direction];
        if (!rule.matches(ctx)) continue;
        out.push({
            name: rule.name,
            index: idx,
            direction,
            strength: rule.strength,
            priceLevel: rule.priceLevel ? rule.priceLevel(ctx) : ctx.level,
            note: typeof rule.note === 'function' ? rule.note(ctx) : rule.note,
        });
    }
}

// ---------------------------------------------------------------------------
// SINGLE-CANDLE PATTERNS
// ---------------------------------------------------------------------------

/**
 * Net direction of the up-to-5 candles *before* `idx` in the recent-first
 * window. Some one-candle shapes (hammer vs hanging man, shooting star vs
 * inverted hammer) are the same geometry with opposite meaning depending on
 * the trend that preceded them — a human reads them in context.
 */
function priorTrendOf(window: Kline[], idx: number): 'bullish' | 'bearish' | 'neutral' {
    const prior = window.slice(idx + 1, idx + 6); // older candles follow the current one
    if (prior.length === 0) return 'neutral';
    let up = 0;
    let down = 0;
    for (const k of prior) {
        if (k.close > k.open) up++;
        else if (k.close < k.open) down++;
    }
    if (up > down) return 'bullish';
    if (down > up) return 'bearish';
    return 'neutral';
}

interface SingleCandleCtx {
    c: Kline;
    level: number;
    bodyRatio: number;
    upper: number;
    lower: number;
}

const BELT_HOLD: MirrorTable<SingleCandleCtx> = {
    bullish: {
        matches: ({ c, bodyRatio, upper, lower }) =>
            isBullish(c) && bodyRatio > 60 && bodyRatio <= 88 && lower < 10 && upper < 30,
        name: 'bullish_belt_hold',
        strength: 0.7,
        note: 'Opened at the low and closed near the high — buying commitment from the open.',
    },
    bearish: {
        matches: ({ c, bodyRatio, upper, lower }) =>
            isBearish(c) && bodyRatio > 60 && bodyRatio <= 88 && upper < 10 && lower < 30,
        name: 'bearish_belt_hold',
        strength: 0.7,
        note: 'Opened at the high and closed near the low — selling commitment from the open.',
    },
};

const MARUBOZU: MirrorTable<SingleCandleCtx> = {
    bullish: {
        matches: ({ c, bodyRatio }) => isBullish(c) && bodyRatio > 88,
        name: 'bullish_marubozu',
        strength: 0.8,
        note: ({ bodyRatio }) => `Body ${bodyRatio.toFixed(0)}% of range — strong directional conviction.`,
    },
    bearish: {
        matches: ({ c, bodyRatio }) => isBearish(c) && bodyRatio > 88,
        name: 'bearish_marubozu',
        strength: 0.8,
        note: ({ bodyRatio }) => `Body ${bodyRatio.toFixed(0)}% of range — strong directional conviction.`,
    },
};

function detectSingleCandlePatterns(
    c: Kline,
    idx: number,
    priorTrend: 'bullish' | 'bearish' | 'neutral'
): DetectedCandlePattern[] {
    const out: DetectedCandlePattern[] = [];
    const r = c.high - c.low;
    if (r === 0) return out;

    const body = Math.abs(c.close - c.open);
    const bodyRatio = (body / r) * 100;
    const upper = upperWickPct(c);
    const lower = lowerWickPct(c);

    // Doji family: tiny body. The wick placement decides the subtype —
    // gravestone (long upper, no lower), dragonfly (long lower, no upper),
    // long-legged (both), plain doji otherwise. A doji never also fires the
    // body-based patterns below (hammer, belt hold, marubozu…).
    if (bodyRatio < 10) {
        if (upper > 60 && lower < 10) {
            out.push({
                name: 'gravestone_doji',
                index: idx,
                direction: 'bearish',
                strength: 0.7,
                priceLevel: c.close,
                note: 'Doji with a long upper wick — sellers rejected the high; bearish-leaning indecision.'
            });
        } else if (lower > 60 && upper < 10) {
            out.push({
                name: 'dragonfly_doji',
                index: idx,
                direction: 'bullish',
                strength: 0.7,
                priceLevel: c.close,
                note: 'Doji with a long lower wick — buyers rejected the low; bullish-leaning indecision.'
            });
        } else if (upper > 40 && lower > 40) {
            out.push({
                name: 'long_legged_doji',
                index: idx,
                direction: 'neutral',
                strength: 0.6,
                priceLevel: c.close,
                note: 'Doji with long wicks on both sides — extreme indecision, wide range.'
            });
        } else {
            out.push({
                name: 'doji',
                index: idx,
                direction: 'neutral',
                strength: bodyRatio < 5 ? 0.85 : 0.65,
                priceLevel: c.close,
                note: 'Indecision candle — body is tiny relative to total range.'
            });
        }
        return out;
    }

    // High wave: small body with LONG wicks on both sides — volatile
    // indecision, the stronger cousin of the spinning top.
    if (bodyRatio < 25 && upper > 40 && lower > 40) {
        out.push({
            name: 'high_wave',
            index: idx,
            direction: 'neutral',
            strength: 0.6,
            priceLevel: c.close,
            note: 'Small body with long wicks on both sides — volatile indecision.'
        });
    }

    // Spinning top: small body with wicks on both sides — indecision, but
    // with a real body (doji already returned above). Not when the stricter
    // high wave already fired (both wicks > 40%).
    if (bodyRatio < 25 && lower > 25 && upper > 25 && !(upper > 40 && lower > 40)) {
        out.push({
            name: 'spinning_top',
            index: idx,
            direction: 'neutral',
            strength: 0.55,
            priceLevel: c.close,
            note: 'Small body with wicks on both sides — indecision.'
        });
    }

    // Pin bar: long lower wick, small body, body sitting at the TOP of the
    // range (close in the upper half). The wick thresholds already imply the
    // body position (lower > 60 ⇒ the body bottom sits above 60% of the
    // range), but the clause is stated explicitly so the invariant survives
    // future threshold edits.
    if (lower > 60 && bodyRatio < 35 && upper < 25 && (c.close - c.low) / r > 0.55) {
        out.push({
            name: 'bullish_pin_bar',
            index: idx,
            direction: 'bullish',
            strength: lower > 75 ? 0.9 : 0.75,
            priceLevel: c.low,
            note: `Lower wick ${lower.toFixed(0)}% of range — buyers rejected the low.`
        });
    }

    // Shooting star: long upper wick, small body, body sitting at the BOTTOM
    // of the range (implied by upper > 60, stated explicitly for the same
    // reason as the pin bar). After a downtrend the same geometry is an
    // inverted hammer instead, so this fires only outside bearish context.
    if (priorTrend !== 'bearish' && upper > 60 && bodyRatio < 35 && lower < 25 && (c.high - c.close) / r > 0.55) {
        out.push({
            name: 'bearish_shooting_star',
            index: idx,
            direction: 'bearish',
            strength: upper > 75 ? 0.9 : 0.75,
            priceLevel: c.high,
            note: `Upper wick ${upper.toFixed(0)}% of range — sellers rejected the high.`
        });
    }

    // Inverted hammer: the shooting-star geometry after a downtrend — same
    // shape, opposite meaning (bullish reversal instead of bearish rejection).
    if (priorTrend === 'bearish' && upper > 60 && bodyRatio < 35 && lower < 25 && (c.high - c.close) / r > 0.55) {
        out.push({
            name: 'inverted_hammer',
            index: idx,
            direction: 'bullish',
            strength: 0.65,
            priceLevel: c.high,
            note: `Upper wick ${upper.toFixed(0)}% of range after a downtrend — sellers failed to follow through.`
        });
    }

    // Hammer / hanging man: small body at the top of the range, long lower
    // wick. Same geometry; the prior trend decides whether the low-test is a
    // bullish hammer (after a downtrend) or a bearish hanging man (after an
    // uptrend). Skipped when the stricter pin bar already fired (same shape).
    if (lower > 50 && bodyRatio < 40 && (c.close - c.low) / r > 0.55 && !out.find(p => p.name === 'bullish_pin_bar')) {
        if (priorTrend === 'bullish') {
            out.push({
                name: 'hanging_man',
                index: idx,
                direction: 'bearish',
                strength: 0.65,
                priceLevel: c.low,
                note: 'Hammer shape after an uptrend — buyers absorbed the dip, but upside momentum is at risk.'
            });
        } else {
            out.push({
                name: 'hammer',
                index: idx,
                direction: 'bullish',
                strength: 0.7,
                priceLevel: c.low,
                note: 'Hammer formation — buyers absorbed sell pressure at the low.'
            });
        }
    }

    // Belt hold: the candle opens at/near the extreme and the body fills most
    // of the range — a strong opening commitment. (Body ≤ 88% keeps marubozu
    // the dominant "full-body" label.) Direction is mandatory: a bullish belt
    // hold OPENS AT ITS LOW, a bearish one AT ITS HIGH. Without the check a
    // bullish candle with a small upper wick fired "bearish_belt_hold", and a
    // candle with both wicks <10% fired both patterns simultaneously — two
    // contradictory signals in the same prompt.
    const singleCtx: SingleCandleCtx = { c, level: c.close, bodyRatio, upper, lower };
    emitMirrored(out, idx, BELT_HOLD, singleCtx);

    // Marubozu: very long body, tiny wicks — strong directional conviction
    emitMirrored(out, idx, MARUBOZU, singleCtx);

    return out;
}

// ---------------------------------------------------------------------------
// TWO-CANDLE PATTERNS
// ---------------------------------------------------------------------------

interface TwoCandleCtx {
    curr: Kline;
    prev: Kline;
    level: number;
    lowDelta: number;
    highDelta: number;
    closeDelta: number;
}

const ENGULFING: MirrorTable<TwoCandleCtx> = {
    bullish: {
        matches: ({ curr, prev }) =>
            isBearish(prev) && isBullish(curr) &&
            curr.open <= prev.close && curr.close >= prev.open &&
            Math.abs(bodyPct(curr)) > Math.abs(bodyPct(prev)) * 0.8,
        name: 'bullish_engulfing',
        strength: 0.8,
        note: 'Bullish candle engulfs prior bearish candle body.',
    },
    bearish: {
        matches: ({ curr, prev }) =>
            isBullish(prev) && isBearish(curr) &&
            curr.open >= prev.close && curr.close <= prev.open &&
            Math.abs(bodyPct(curr)) > Math.abs(bodyPct(prev)) * 0.8,
        name: 'bearish_engulfing',
        strength: 0.8,
        note: 'Bearish candle engulfs prior bullish candle body.',
    },
};

const TWEEZER: MirrorTable<TwoCandleCtx> = {
    bullish: {
        matches: ({ curr, prev, lowDelta }) => isBearish(prev) && isBullish(curr) && lowDelta < 0.15,
        name: 'tweezer_bottom',
        strength: 0.7,
        priceLevel: ({ curr }) => curr.low,
        note: ({ lowDelta }) => `Two-candle low test within ${lowDelta.toFixed(2)}% — buyers defended.`,
    },
    bearish: {
        matches: ({ curr, prev, highDelta }) => isBullish(prev) && isBearish(curr) && highDelta < 0.15,
        name: 'tweezer_top',
        strength: 0.7,
        priceLevel: ({ curr }) => curr.high,
        note: ({ highDelta }) => `Two-candle high test within ${highDelta.toFixed(2)}% — sellers defended.`,
    },
};

const haramiMatches = ({ curr, prev }: TwoCandleCtx): boolean => {
    const prevTop = Math.max(prev.open, prev.close);
    const prevBottom = Math.min(prev.open, prev.close);
    const prevRange = prev.high - prev.low;
    const currTop = Math.max(curr.open, curr.close);
    const currBottom = Math.min(curr.open, curr.close);
    return (
        prevRange > 0 &&
        (prevTop - prevBottom) / prevRange > 0.4 &&
        currTop <= prevTop && currBottom >= prevBottom &&
        (currTop - currBottom) < (prevTop - prevBottom) * 0.7
    );
};

const HARAMI: MirrorTable<TwoCandleCtx> = {
    bullish: {
        matches: ctx => isBearish(ctx.prev) && isBullish(ctx.curr) && haramiMatches(ctx),
        name: 'bullish_harami',
        strength: 0.65,
        note: 'Small bullish candle nested inside the prior bearish body — selling momentum paused.',
    },
    bearish: {
        matches: ctx => isBullish(ctx.prev) && isBearish(ctx.curr) && haramiMatches(ctx),
        name: 'bearish_harami',
        strength: 0.65,
        note: 'Small bearish candle nested inside the prior bullish body — buying momentum paused.',
    },
};

const PIERCING_LINE: MirrorTable<TwoCandleCtx> = {
    bullish: {
        matches: ({ curr, prev }) => {
            if (!isBearish(prev) || !isBullish(curr)) return false;
            const prevMid = (prev.open + prev.close) / 2;
            return curr.open < prev.close && curr.close > prevMid && curr.close < prev.open;
        },
        name: 'piercing_line',
        strength: 0.7,
        note: 'Bullish candle closed more than halfway into the prior bearish body.',
    },
    bearish: {
        matches: ({ curr, prev }) => {
            if (!isBullish(prev) || !isBearish(curr)) return false;
            const prevMid = (prev.open + prev.close) / 2;
            return curr.open > prev.close && curr.close < prevMid && curr.close > prev.open;
        },
        name: 'dark_cloud_cover',
        strength: 0.7,
        note: 'Bearish candle closed more than halfway into the prior bullish body.',
    },
};

const haramiCrossMatches = ({ curr, prev }: TwoCandleCtx): boolean => {
    if (!(Math.abs(bodyPct(curr)) < 0.1 && Math.abs(bodyPct(prev)) > 0.5)) return false;
    const prevTop = Math.max(prev.open, prev.close);
    const prevBottom = Math.min(prev.open, prev.close);
    return curr.high <= prevTop && curr.low >= prevBottom;
};

const HARAMI_CROSS: MirrorTable<TwoCandleCtx> = {
    bullish: {
        matches: ctx => isBearish(ctx.prev) && haramiCrossMatches(ctx),
        name: 'harami_cross',
        strength: 0.7,
        note: 'Doji nested inside a large bearish body — selling momentum stalled.',
    },
    bearish: {
        matches: ctx => !isBearish(ctx.prev) && haramiCrossMatches(ctx),
        name: 'harami_cross',
        strength: 0.7,
        note: 'Doji nested inside a large bullish body — buying momentum stalled.',
    },
};

const KICKING: MirrorTable<TwoCandleCtx> = {
    bullish: {
        matches: ({ curr, prev }) =>
            Math.abs(bodyPct(prev)) > 0.8 && Math.abs(bodyPct(curr)) > 0.8 &&
            isBearish(prev) && isBullish(curr) && curr.low > prev.high,
        name: 'kicking_bullish',
        strength: 0.85,
        note: 'Bearish marubozu gapped up into a bullish marubozu — decisive reversal.',
    },
    bearish: {
        matches: ({ curr, prev }) =>
            Math.abs(bodyPct(prev)) > 0.8 && Math.abs(bodyPct(curr)) > 0.8 &&
            isBullish(prev) && isBearish(curr) && curr.high < prev.low,
        name: 'kicking_bearish',
        strength: 0.85,
        note: 'Bullish marubozu gapped down into a bearish marubozu — decisive reversal.',
    },
};

const MEETING_LINES: MirrorTable<TwoCandleCtx> = {
    bullish: {
        matches: ({ curr, prev, closeDelta }) => closeDelta < 0.15 && isBearish(prev) && isBullish(curr),
        name: 'meeting_lines_bullish',
        strength: 0.65,
        note: 'Bullish candle closed at the prior bearish close — support defended at that level.',
    },
    bearish: {
        matches: ({ curr, prev, closeDelta }) => closeDelta < 0.15 && isBullish(prev) && isBearish(curr),
        name: 'meeting_lines_bearish',
        strength: 0.65,
        note: 'Bearish candle closed at the prior bullish close — resistance defended at that level.',
    },
};

const TWO_CANDLE_MIRRORS: MirrorTable<TwoCandleCtx>[] = [
    ENGULFING, TWEEZER, HARAMI, PIERCING_LINE, HARAMI_CROSS, KICKING, MEETING_LINES,
];

function detectTwoCandlePatterns(curr: Kline, prev: Kline, idx: number): DetectedCandlePattern[] {
    const out: DetectedCandlePattern[] = [];
    const ctx: TwoCandleCtx = {
        curr,
        prev,
        level: curr.close,
        lowDelta: Math.abs(prev.low - curr.low) / (prev.low || 1) * 100,
        highDelta: Math.abs(prev.high - curr.high) / (prev.high || 1) * 100,
        closeDelta: Math.abs(curr.close - prev.close) / (prev.close || 1) * 100,
    };
    for (const table of TWO_CANDLE_MIRRORS) emitMirrored(out, idx, table, ctx);

    // Thrusting line: a WEAK piercing — the bull closes INTO the prior
    // bearish body but BELOW its midpoint (piercing requires above).
    if (isBearish(prev) && isBullish(curr)) {
        const prevMid = (prev.open + prev.close) / 2;
        if (curr.open < prev.close && curr.close > prev.close && curr.close < prevMid) {
            out.push({
                name: 'thrusting_line',
                index: idx,
                direction: 'bullish',
                strength: 0.6,
                priceLevel: curr.close,
                note: 'Bullish candle thrust into the prior bearish body but below its midpoint — weak recovery.'
            });
        }
    }

    return out;
}

// ---------------------------------------------------------------------------
// THREE-CANDLE PATTERNS
// ---------------------------------------------------------------------------

interface ThreeCandleCtx {
    curr: Kline;
    mid: Kline;
    prev: Kline;
    level: number;
}

const STAR: MirrorTable<ThreeCandleCtx> = {
    bullish: {
        matches: ({ curr, mid, prev }) => {
            if (!isBearish(prev) || !isBullish(curr)) return false;
            const prevBody = Math.abs(bodyPct(prev));
            const currBody = Math.abs(bodyPct(curr));
            const midBody = Math.abs(bodyPct(mid));
            return prevBody > 0.5 && currBody > 0.5 && midBody < prevBody * 0.4 &&
                curr.close > (prev.open + prev.close) / 2;
        },
        name: 'morning_star',
        strength: 0.85,
        note: 'Bearish → indecision → bullish reversal pattern.',
    },
    bearish: {
        matches: ({ curr, mid, prev }) => {
            if (!isBullish(prev) || !isBearish(curr)) return false;
            const prevBody = Math.abs(bodyPct(prev));
            const currBody = Math.abs(bodyPct(curr));
            const midBody = Math.abs(bodyPct(mid));
            return prevBody > 0.5 && currBody > 0.5 && midBody < prevBody * 0.4 &&
                curr.close < (prev.open + prev.close) / 2;
        },
        name: 'evening_star',
        strength: 0.85,
        note: 'Bullish → indecision → bearish reversal pattern.',
    },
};

const opensInsidePrevious = (prev: Kline, mid: Kline, curr: Kline): boolean =>
    mid.open >= Math.min(prev.open, prev.close) && mid.open <= Math.max(prev.open, prev.close) &&
    curr.open >= Math.min(mid.open, mid.close) && curr.open <= Math.max(mid.open, mid.close);

const SOLDIERS_CROWS: MirrorTable<ThreeCandleCtx> = {
    bullish: {
        matches: ({ curr, mid, prev }) => {
            if (!(isBullish(prev) && isBullish(mid) && isBullish(curr))) return false;
            const strongBodies = [prev, mid, curr].every(k => Math.abs(bodyPct(k)) > 0.3);
            const closesNearHigh = [prev, mid, curr].every(k => upperWickPct(k) < 30);
            const risingCloses = curr.close > mid.close && mid.close > prev.close;
            return strongBodies && closesNearHigh && opensInsidePrevious(prev, mid, curr) && risingCloses;
        },
        name: 'three_white_soldiers',
        strength: 0.8,
        note: 'Three strong bullish candles, each opening within the prior body and closing near its high.',
    },
    bearish: {
        matches: ({ curr, mid, prev }) => {
            if (!(isBearish(prev) && isBearish(mid) && isBearish(curr))) return false;
            const strongBodies = [prev, mid, curr].every(k => Math.abs(bodyPct(k)) > 0.3);
            const closesNearLow = [prev, mid, curr].every(k => lowerWickPct(k) < 30);
            const fallingCloses = curr.close < mid.close && mid.close < prev.close;
            return strongBodies && closesNearLow && opensInsidePrevious(prev, mid, curr) && fallingCloses;
        },
        name: 'three_black_crows',
        strength: 0.8,
        note: 'Three strong bearish candles, each opening within the prior body and closing near its low.',
    },
};

const insideBody = (inner: Kline, outer: Kline): boolean =>
    Math.max(inner.open, inner.close) <= Math.max(outer.open, outer.close) &&
    Math.min(inner.open, inner.close) >= Math.min(outer.open, outer.close);

const INSIDE: MirrorTable<ThreeCandleCtx> = {
    bullish: {
        matches: ({ curr, mid, prev }) =>
            isBearish(prev) && isBullish(mid) && isBullish(curr) && insideBody(mid, prev) && curr.close > prev.open,
        name: 'three_inside_up',
        strength: 0.75,
        note: 'Small bullish candle inside the bearish body, then a close above it — reversal.',
    },
    bearish: {
        matches: ({ curr, mid, prev }) =>
            isBullish(prev) && isBearish(mid) && isBearish(curr) && insideBody(mid, prev) && curr.close < prev.open,
        name: 'three_inside_down',
        strength: 0.75,
        note: 'Small bearish candle inside the bullish body, then a close below it — reversal.',
    },
};

const FVG: MirrorTable<ThreeCandleCtx> = {
    bullish: {
        matches: ({ curr, mid, prev }) => mid.low > prev.high && curr.low > prev.high,
        name: 'bullish_fvg',
        strength: 0.6,
        priceLevel: ({ mid, prev }) => (prev.high + mid.low) / 2,
        note: ({ mid, prev }) => `Unfilled gap zone between ${prev.high} and ${mid.low} — bullish fair value gap.`,
    },
    bearish: {
        matches: ({ curr, mid, prev }) => mid.high < prev.low && curr.high < prev.low,
        name: 'bearish_fvg',
        strength: 0.6,
        priceLevel: ({ mid, prev }) => (mid.high + prev.low) / 2,
        note: ({ mid, prev }) => `Unfilled gap zone between ${mid.high} and ${prev.low} — bearish fair value gap.`,
    },
};

const ABANDONED_BABY: MirrorTable<ThreeCandleCtx> = {
    bullish: {
        matches: ({ curr, mid, prev }) =>
            Math.abs(bodyPct(mid)) < 0.1 &&
            isBearish(prev) && mid.high < prev.low &&
            isBullish(curr) && curr.low > mid.high,
        name: 'abandoned_baby_bullish',
        strength: 0.9,
        note: 'Gap down, doji, gap up — sellers abandoned the move, buyers took over.',
    },
    bearish: {
        matches: ({ curr, mid, prev }) =>
            Math.abs(bodyPct(mid)) < 0.1 &&
            isBullish(prev) && mid.low > prev.high &&
            isBearish(curr) && curr.high < mid.low,
        name: 'abandoned_baby_bearish',
        strength: 0.9,
        note: 'Gap up, doji, gap down — buyers abandoned the move, sellers took over.',
    },
};

const TRI_STAR: MirrorTable<ThreeCandleCtx> = {
    bullish: {
        matches: ({ curr, mid, prev }) =>
            [prev, mid, curr].every(c => Math.abs(bodyPct(c)) < 0.1) &&
            curr.close > mid.close && mid.close > prev.close,
        name: 'tri_star_bullish',
        strength: 0.6,
        note: 'Three dojis with rising closes — indecision drifting bullish.',
    },
    bearish: {
        matches: ({ curr, mid, prev }) =>
            [prev, mid, curr].every(c => Math.abs(bodyPct(c)) < 0.1) &&
            curr.close < mid.close && mid.close < prev.close,
        name: 'tri_star_bearish',
        strength: 0.6,
        note: 'Three dojis with falling closes — indecision drifting bearish.',
    },
};

const THREE_CANDLE_MIRRORS: MirrorTable<ThreeCandleCtx>[] = [
    STAR, SOLDIERS_CROWS, INSIDE, FVG, ABANDONED_BABY, TRI_STAR,
];

/**
 * Candles arrive newest-first: `curr` is the most recent candle, `prev` the
 * oldest of the three (the sequence start). Patterns "complete" at `curr`, so
 * the reported index is the recent-first index of `curr` — the same anchor
 * convention the two-candle detector uses.
 */
function detectThreeCandlePatterns(
    curr: Kline,
    mid: Kline,
    prev: Kline,
    idx: number
): DetectedCandlePattern[] {
    const out: DetectedCandlePattern[] = [];
    const ctx: ThreeCandleCtx = { curr, mid, prev, level: curr.close };
    for (const table of THREE_CANDLE_MIRRORS) emitMirrored(out, idx, table, ctx);

    // Upside gap two crows: after a strong bull, two bears gap up then fade —
    // the second closes below the first but still above the original bull's
    // close. Sellers stepping in right after the gap.
    if (isBullish(prev) && isBearish(mid) && isBearish(curr)) {
        const firstCrowTop = Math.max(mid.open, mid.close);
        const firstCrowBottom = Math.min(mid.open, mid.close);
        const gapUp = mid.low > prev.high;
        const secondOpensInside = curr.open >= firstCrowBottom && curr.open <= firstCrowTop;
        const fadesBelowFirst = curr.close < mid.close;
        const holdsAboveBull = curr.close > prev.close;
        if (gapUp && secondOpensInside && fadesBelowFirst && holdsAboveBull) {
            out.push({
                name: 'upside_gap_two_crows',
                index: idx,
                direction: 'bearish',
                strength: 0.7,
                priceLevel: curr.close,
                note: 'Two bearish candles gapped up after strength and faded into the gap — bearish warning.'
            });
        }
    }

    // Stick sandwich: bull, bear, bull — the middle bear closes AT the first
    // bull's open, then buyers return and close above again. The dip was bought.
    if (isBullish(prev) && isBearish(mid) && isBullish(curr)) {
        const sandwichClose = Math.abs(mid.close - prev.open) / (prev.open || 1) * 100;
        if (sandwichClose < 0.15 && curr.close > prev.close) {
            out.push({
                name: 'stick_sandwich',
                index: idx,
                direction: 'bullish',
                strength: 0.7,
                priceLevel: curr.close,
                note: 'Middle bearish candle closed at the first bullish open, then buyers returned — the dip was bought.'
            });
        }
    }

    return out;
}

// ---------------------------------------------------------------------------
// FOUR-CANDLE PATTERNS
// ---------------------------------------------------------------------------

interface FourCandleCtx {
    c0: Kline;
    c1: Kline;
    c2: Kline;
    c3: Kline;
    level: number;
}

const THREE_LINE_STRIKE: MirrorTable<FourCandleCtx> = {
    bullish: {
        matches: ({ c0, c1, c2, c3 }) =>
            isBullish(c3) && isBullish(c2) && isBullish(c1) && isBearish(c0) &&
            c1.close > c2.close && c2.close > c3.close &&
            Math.abs(bodyPct(c0)) > 0.5 && c0.close < c3.open,
        name: 'three_line_strike_bullish',
        strength: 0.75,
        note: 'Three rising bullish candles, then a bearish candle closing below the first open — the pullback was absorbed.',
    },
    bearish: {
        matches: ({ c0, c1, c2, c3 }) =>
            isBearish(c3) && isBearish(c2) && isBearish(c1) && isBullish(c0) &&
            c1.close < c2.close && c2.close < c3.close &&
            Math.abs(bodyPct(c0)) > 0.5 && c0.close > c3.open,
        name: 'three_line_strike_bearish',
        strength: 0.75,
        note: 'Three falling bearish candles, then a bullish candle closing above the first open — the bounce failed.',
    },
};

/**
 * Candles arrive newest-first: c0 is the most recent candle, c3 the oldest
 * of the four. Patterns "complete" at c0; the reported index is c0's
 * recent-first index.
 */
function detectFourCandlePatterns(
    c0: Kline,
    c1: Kline,
    c2: Kline,
    c3: Kline,
    idx: number
): DetectedCandlePattern[] {
    const out: DetectedCandlePattern[] = [];
    emitMirrored(out, idx, THREE_LINE_STRIKE, { c0, c1, c2, c3, level: c0.close });
    return out;
}

// ---------------------------------------------------------------------------
// FIVE-CANDLE PATTERNS
// ---------------------------------------------------------------------------

interface FiveCandleCtx {
    c0: Kline;
    c1: Kline;
    c2: Kline;
    c3: Kline;
    c4: Kline;
    level: number;
}

const THREE_METHODS: MirrorTable<FiveCandleCtx> = {
    bullish: {
        matches: ({ c0, c1, c2, c3, c4 }) => {
            if (!isBullish(c4) || !isBullish(c0)) return false;
            const firstBody = Math.abs(bodyPct(c4));
            const pullbacks = [c3, c2, c1].every(c => isBearish(c) && Math.abs(bodyPct(c)) < firstBody * 0.6);
            const pullbacksInside = [c3, c2, c1].every(c => c.high <= c4.high && c.low >= c4.low);
            const finalBody = Math.abs(bodyPct(c0)) > 0.5;
            return firstBody > 0.5 && pullbacks && pullbacksInside && finalBody && c0.close > c4.close;
        },
        name: 'rising_three_methods',
        strength: 0.75,
        note: 'Strong bullish candle, three small bearish pullbacks inside its range, then a strong close above — trend resumed.',
    },
    bearish: {
        matches: ({ c0, c1, c2, c3, c4 }) => {
            if (!isBearish(c4) || !isBearish(c0)) return false;
            const firstBody = Math.abs(bodyPct(c4));
            const pullbacks = [c3, c2, c1].every(c => isBullish(c) && Math.abs(bodyPct(c)) < firstBody * 0.6);
            const pullbacksInside = [c3, c2, c1].every(c => c.high <= c4.high && c.low >= c4.low);
            const finalBody = Math.abs(bodyPct(c0)) > 0.5;
            return firstBody > 0.5 && pullbacks && pullbacksInside && finalBody && c0.close < c4.close;
        },
        name: 'falling_three_methods',
        strength: 0.75,
        note: 'Strong bearish candle, three small bullish pullbacks inside its range, then a strong close below — downtrend resumed.',
    },
};

/**
 * Candles arrive newest-first: c0 is the most recent (the final confirming
 * candle), c4 the oldest (the first candle of the pattern).
 */
function detectFiveCandlePatterns(
    c0: Kline,
    c1: Kline,
    c2: Kline,
    c3: Kline,
    c4: Kline,
    idx: number
): DetectedCandlePattern[] {
    const out: DetectedCandlePattern[] = [];
    emitMirrored(out, idx, THREE_METHODS, { c0, c1, c2, c3, c4, level: c0.close });
    return out;
}

// ---------------------------------------------------------------------------
// STRUCTURE / SWING PATTERNS
// ---------------------------------------------------------------------------

interface SwingPoints {
    highs: { index: number; price: number }[];
    lows: { index: number; price: number }[];
}

/**
 * Local-swing extraction. A swing high is a candle whose high is higher
 * than the highs of the 2 candles on each side; mirror for swing low.
 * This is intentionally local-only — the model gets the recent structure,
 * not a full ZigZag of the entire history.
 *
 * Runs over the recent-first window, so the result lists are ordered
 * newest→oldest: `highs[0]` is the most recent swing high, and the index
 * on each point is a recent-first candle index (0 = most recent candle).
 */
function extractLocalSwings(candles: Kline[]): SwingPoints {
    const highs: { index: number; price: number }[] = [];
    const lows: { index: number; price: number }[] = [];
    for (let i = 2; i < candles.length - 2; i++) {
        const c = candles[i];
        if (
            c.high > candles[i - 1].high && c.high > candles[i - 2].high &&
            c.high > candles[i + 1].high && c.high > candles[i + 2].high
        ) {
            highs.push({ index: i, price: c.high });
        }
        if (
            c.low < candles[i - 1].low && c.low < candles[i - 2].low &&
            c.low < candles[i + 1].low && c.low < candles[i + 2].low
        ) {
            lows.push({ index: i, price: c.low });
        }
    }
    return { highs, lows };
}

function detectStructurePatterns(candles: Kline[], swings: SwingPoints): DetectedCandlePattern[] {
    const out: DetectedCandlePattern[] = [];
    if (candles.length === 0) return out;

    // Swings arrive newest-first (see extractLocalSwings), so [0] is the
    // most recent swing and the first entries are what the model needs to
    // reason about HH/HL vs LH/LL. Index 0 = most recent candle throughout.
    const lastHighs = swings.highs.slice(0, 3);
    const lastLows = swings.lows.slice(0, 3);

    // Double top: the two most recent swing highs within 0.3% of each other
    if (lastHighs.length >= 2) {
        const a = lastHighs[0];
        const b = lastHighs[1];
        const delta = Math.abs(a.price - b.price) / (a.price || 1) * 100;
        if (delta < 0.3) {
            out.push({
                name: 'double_top',
                index: a.index,
                direction: 'bearish',
                strength: 0.75,
                priceLevel: a.price,
                note: `Two swing highs within ${delta.toFixed(2)}% — failed break higher.`
            });
        }
    }

    // Double bottom
    if (lastLows.length >= 2) {
        const a = lastLows[0];
        const b = lastLows[1];
        const delta = Math.abs(a.price - b.price) / (a.price || 1) * 100;
        if (delta < 0.3) {
            out.push({
                name: 'double_bottom',
                index: a.index,
                direction: 'bullish',
                strength: 0.75,
                priceLevel: a.price,
                note: `Two swing lows within ${delta.toFixed(2)}% — failed break lower.`
            });
        }
    }

    // Break of structure (BOS): the most recent candle's close crosses
    // above the most recent swing high (bullish BOS) or below the most
    // recent swing low (bearish BOS). This is the highest-information
    // structural event for trend resumption.
    const lastCandle = candles[0];
    if (lastHighs.length > 0) {
        const lastHigh = lastHighs[0].price;
        if (lastCandle.close > lastHigh) {
            out.push({
                name: 'bullish_bos',
                index: 0,
                direction: 'bullish',
                strength: 0.8,
                priceLevel: lastHigh,
                note: `Close ${lastCandle.close} above recent swing high ${lastHigh}.`
            });
        }
    }
    if (lastLows.length > 0) {
        const lastLow = lastLows[0].price;
        if (lastCandle.close < lastLow) {
            out.push({
                name: 'bearish_bos',
                index: 0,
                direction: 'bearish',
                strength: 0.8,
                priceLevel: lastLow,
                note: `Close ${lastCandle.close} below recent swing low ${lastLow}.`
            });
        }
    }

    // CHoCH (change of character): the break happens *after* a sequence of
    // declining swing highs (bullish) / rising swing lows (bearish) — the
    // trend structure flipped, not just a new extreme.
    if (lastHighs.length >= 2 && lastHighs[0].price < lastHighs[1].price && lastCandle.close > lastHighs[0].price) {
        out.push({
            name: 'bullish_cho_ch',
            index: 0,
            direction: 'bullish',
            strength: 0.7,
            priceLevel: lastHighs[0].price,
            note: 'Close broke the most recent swing high after declining highs — change of character.'
        });
    }
    if (lastLows.length >= 2 && lastLows[0].price > lastLows[1].price && lastCandle.close < lastLows[0].price) {
        out.push({
            name: 'bearish_cho_ch',
            index: 0,
            direction: 'bearish',
            strength: 0.7,
            priceLevel: lastLows[0].price,
            note: 'Close broke the most recent swing low after rising lows — change of character.'
        });
    }

    // SFP (sweep of liquidity / failed break): the wick pierces the recent
    // swing level but the close returns inside — the break failed.
    if (lastLows.length > 0) {
        const lastLow = lastLows[0].price;
        if (lastCandle.low < lastLow && lastCandle.close > lastLow) {
            out.push({
                name: 'bullish_sfp',
                index: 0,
                direction: 'bullish',
                strength: 0.7,
                priceLevel: lastLow,
                note: `Low ${lastCandle.low} swept below swing low ${lastLow} but closed back above — failed break.`
            });
        }
    }
    if (lastHighs.length > 0) {
        const lastHigh = lastHighs[0].price;
        if (lastCandle.high > lastHigh && lastCandle.close < lastHigh) {
            out.push({
                name: 'bearish_sfp',
                index: 0,
                direction: 'bearish',
                strength: 0.7,
                priceLevel: lastHigh,
                note: `High ${lastCandle.high} swept above swing high ${lastHigh} but closed back below — failed break.`
            });
        }
    }

    return out;
}

// ---------------------------------------------------------------------------
// TREND STRUCTURE (HH/HL vs LH/LL counts)
// ---------------------------------------------------------------------------

function countTrendStructure(swings: SwingPoints): {
    higherHighs: number;
    higherLows: number;
    lowerHighs: number;
    lowerLows: number;
} {
    let higherHighs = 0;
    let lowerHighs = 0;
    let higherLows = 0;
    let lowerLows = 0;

    // Swings arrive newest-first; each entry is compared against the OLDER
    // swing that follows it in the list, so a newer swing above an older one
    // counts as a higher high — the time direction matches the chart.
    for (let i = 1; i < swings.highs.length; i++) {
        if (swings.highs[i - 1].price > swings.highs[i].price) higherHighs++;
        else if (swings.highs[i - 1].price < swings.highs[i].price) lowerHighs++;
    }
    for (let i = 1; i < swings.lows.length; i++) {
        if (swings.lows[i - 1].price > swings.lows[i].price) higherLows++;
        else if (swings.lows[i - 1].price < swings.lows[i].price) lowerLows++;
    }

    return { higherHighs, higherLows, lowerHighs, lowerLows };
}

// ---------------------------------------------------------------------------
// PUBLIC ENTRY
// ---------------------------------------------------------------------------

/**
 * Run a deterministic pattern scan over the last `window` completed
 * candles (excludes the current incomplete candle at the end of the
 * `klines` array — matches the convention used elsewhere in the
 * hybrid data layer).
 */
export function scanCandlePatterns(
    klines: Kline[],
    window: number = DEFAULT_WINDOW
): CandlePatternScan {
    if (!klines || klines.length < 3) {
        return {
            windowSize: 0,
            patterns: [],
            candles: [],
            sequence: [],
            bullishCount: 0,
            bearishCount: 0,
            dominantTrend: 'neutral',
            higherHighs: 0,
            higherLows: 0,
            lowerHighs: 0,
            lowerLows: 0,
        };
    }

    // Drop the last (incomplete) candle, then take the previous `window`
    // completed candles. The result is oldest-first.
    const completed = klines.slice(Math.max(0, klines.length - 1 - window), klines.length - 1);
    if (completed.length < 3) {
        return {
            windowSize: 0,
            patterns: [],
            candles: [],
            sequence: [],
            bullishCount: 0,
            bearishCount: 0,
            dominantTrend: 'neutral',
            higherHighs: 0,
            higherLows: 0,
            lowerHighs: 0,
            lowerLows: 0,
        };
    }

    // Re-base indices so index 0 = most recent candle. The completed
    // array above is oldest-first; reverse for the scan.
    const recentFirst = [...completed].reverse();
    const windowSize = recentFirst.length;

    const patterns: DetectedCandlePattern[] = [];

    // Single-candle patterns on every bar (prior-trend context is computed
    // from the older candles that follow the bar in the recent-first window)
    recentFirst.forEach((c, i) => {
        patterns.push(...detectSingleCandlePatterns(c, i, priorTrendOf(recentFirst, i)));
    });

    // Two-candle patterns
    for (let i = 0; i < windowSize - 1; i++) {
        patterns.push(...detectTwoCandlePatterns(recentFirst[i], recentFirst[i + 1], i));
    }

    // Three-candle patterns
    for (let i = 0; i < windowSize - 2; i++) {
        patterns.push(...detectThreeCandlePatterns(recentFirst[i], recentFirst[i + 1], recentFirst[i + 2], i));
    }

    // Four-candle patterns (three-line strike)
    for (let i = 0; i < windowSize - 3; i++) {
        patterns.push(...detectFourCandlePatterns(recentFirst[i], recentFirst[i + 1], recentFirst[i + 2], recentFirst[i + 3], i));
    }

    // Five-candle patterns (rising / falling three methods)
    for (let i = 0; i < windowSize - 4; i++) {
        patterns.push(...detectFiveCandlePatterns(recentFirst[i], recentFirst[i + 1], recentFirst[i + 2], recentFirst[i + 3], recentFirst[i + 4], i));
    }

    // Structure patterns need local swings; extraction runs over the same
    // recent-first array (swing lists come back newest-first).
    const swings = extractLocalSwings(recentFirst);
    patterns.push(...detectStructurePatterns(recentFirst, swings));

    const trendCounts = countTrendStructure(swings);

    // Sequence & counts (use the same completed-window view)
    // A doji (close === open) used to fall into the `else` bearish bucket,
    // biasing dominantTrend red on quiet/range windows. Neutral candles get
    // their own '⚪' print and count toward NEITHER side.
    const sequence: ('🟢' | '🔴' | '⚪')[] = [];
    let bullishCount = 0;
    let bearishCount = 0;
    for (const c of completed) {
        if (isBullish(c)) {
            sequence.push('🟢');
            bullishCount++;
        } else if (isBearish(c)) {
            sequence.push('🔴');
            bearishCount++;
        } else {
            sequence.push('⚪');
        }
    }
    const total = bullishCount + bearishCount;
    const bullishPct = total > 0 ? (bullishCount / total) * 100 : 50;
    const dominantTrend: CandlePatternScan['dominantTrend'] =
        bullishPct > 60 ? 'bullish' : bullishPct < 40 ? 'bearish' : 'neutral';

    const recentSwingHigh = swings.highs.length > 0
        ? swings.highs[0].price
        : undefined;
    const recentSwingLow = swings.lows.length > 0
        ? swings.lows[0].price
        : undefined;

    return {
        windowSize,
        patterns,
        candles: completed,
        sequence,
        bullishCount,
        bearishCount,
        dominantTrend,
        recentSwingHigh,
        recentSwingLow,
        ...trendCounts,
    };
}
