import { Kline } from '../types';

export interface DetectedPattern {
    name: string;
    type: 'bullish' | 'bearish' | 'neutral';
    confidence: number;
    description: string;
    significance: string;
    /** Counted by `countTouchesOnLine`. */
    touches: number;
    /** The swings of the pattern, with their time, so that it can be drawn. */
    anchors?: PatternAnchor[];
    /**
     * The line that the pattern depends on, such as the neckline or the flat side of a triangle. `draw_detected` draws
     * it. `anchors` holds all swings, so its first and last point may be a high and a low.
     */
    line?: { a: PatternAnchor; b: PatternAnchor };
}

export interface PatternAnchor {
    price: number;
    /** Index in the candles that were given. */
    index: number;
    /** Unix seconds. */
    time: number;
}

/**
 * How often the price came to a line between two swings. Candles in a row at the line are one visit. A new one starts
 * after the price has left it.
 */
const countTouchesOnLine = (
    klines: Kline[],
    a: { price: number; index: number },
    b: { price: number; index: number },
    tolPct: number,
    side: 'high' | 'low',
): number => {
    const i0 = Math.min(a.index, b.index);
    const i1 = Math.max(a.index, b.index);
    if (i1 <= i0) return 0;
    const anchored = a.index <= b.index ? a : b;
    const slope = (b.price - a.price) / (i1 - i0);
    const band = tolPct / 100;
    let touches = 0;
    let inVisit = false;
    for (let i = i0; i <= i1; i++) {
        const k = klines[i];
        if (!k) continue;
        const linePrice = anchored.price + slope * (i - anchored.index);
        if (!Number.isFinite(linePrice) || linePrice <= 0) continue;
        const reaches = side === 'high'
            ? k.high >= linePrice * (1 - band)
            : k.low <= linePrice * (1 + band);
        if (!reaches) { inVisit = false; continue; }
        if (inVisit) continue;
        inVisit = true;
        touches++;
    }
    return touches;
};

/** How close counts as reaching the line, in percent. */
const TOUCH_TOL_PCT = 0.35;

const anchorsOf = (klines: Kline[], pivots: { price: number; index: number }[]): PatternAnchor[] =>
    pivots
        .filter(p => klines[p.index] !== undefined)
        .map(p => ({ price: p.price, index: p.index, time: klines[p.index]!.time }));

const anchorOf = (klines: Kline[], p: { price: number; index: number }): PatternAnchor =>
    ({ price: p.price, index: p.index, time: klines[p.index]?.time ?? 0 });

/** Two swings can line up by chance. With fewer touches than this the pattern is called an assumption. */
export const TOUCHES_TO_CONFIRM = 3;

export const patternStatus = (pattern: DetectedPattern): 'confirmed' | 'assumption' =>
    pattern.touches >= TOUCHES_TO_CONFIRM ? 'confirmed' : 'assumption';

/** `index` counts in the candles that were given to the detector. */
export interface Pivot {
    price: number;
    index: number;
}

// Highs and lows that stand out from the bars on both sides.
const findPivots = (klines: readonly { high: number; low: number }[], leftBars: number = 5, rightBars: number = 2) => {
    const highs: Pivot[] = [];
    const lows: Pivot[] = [];

    for (let i = leftBars; i < klines.length - rightBars; i++) {
        const current = klines[i];
        
        let isHigh = true;
        for (let j = 1; j <= leftBars; j++) if (klines[i - j].high > current.high) isHigh = false;
        for (let j = 1; j <= rightBars; j++) if (klines[i + j].high > current.high) isHigh = false;
        if (isHigh) highs.push({ price: current.high, index: i });

        let isLow = true;
        for (let j = 1; j <= leftBars; j++) if (klines[i - j].low < current.low) isLow = false;
        for (let j = 1; j <= rightBars; j++) if (klines[i + j].low < current.low) isLow = false;
        if (isLow) lows.push({ price: current.low, index: i });
    }
    return { highs, lows };
};

export const detectChartPatterns = (klines: Kline[]): DetectedPattern[] => {
    const patterns: DetectedPattern[] = [];
    const { highs, lows } = findPivots(klines, 5, 3); // These widths suit 15m and 1h charts.
    const recentHighs = highs.slice(-5);
    const recentLows = lows.slice(-5);

    if (klines.length < 50) return patterns;

    // Head and shoulders: the middle high is above two similar highs.
    if (recentHighs.length >= 3) {
        const [ls, head, rs] = recentHighs.slice(-3);
        
        const isHeadHighest = head.price > ls.price && head.price > rs.price;
        const shouldersLevel = Math.abs(ls.price - rs.price) / ls.price < 0.03;
        const notTooFar = (klines.length - rs.index) < 20; // The pattern is recent.

        if (isHeadHighest && shouldersLevel && notTooFar) {
            patterns.push({
                name: 'Head and Shoulders',
                type: 'bearish',
                confidence: 0.85,
                description: `Shoulders at ~${ls.price.toFixed(2)}, Head at ${head.price.toFixed(2)}`,
                significance: 'Major Bearish Reversal',
                touches: countTouchesOnLine(klines, ls, rs, TOUCH_TOL_PCT, 'high'),
                anchors: anchorsOf(klines, [ls, head, rs]),
                line: { a: anchorOf(klines, ls), b: anchorOf(klines, rs) },
            });
        }
    }

    // The same upside down.
    if (recentLows.length >= 3) {
        const [ls, head, rs] = recentLows.slice(-3);
        
        const isHeadLowest = head.price < ls.price && head.price < rs.price;
        const shouldersLevel = Math.abs(ls.price - rs.price) / ls.price < 0.03;
        const notTooFar = (klines.length - rs.index) < 20;

        if (isHeadLowest && shouldersLevel && notTooFar) {
            patterns.push({
                name: 'Inverse Head & Shoulders',
                type: 'bullish',
                confidence: 0.85,
                description: `Shoulders at ~${ls.price.toFixed(2)}, Head at ${head.price.toFixed(2)}`,
                significance: 'Major Bullish Reversal',
                touches: countTouchesOnLine(klines, ls, rs, TOUCH_TOL_PCT, 'low'),
                anchors: anchorsOf(klines, [ls, head, rs]),
                line: { a: anchorOf(klines, ls), b: anchorOf(klines, rs) },
            });
        }
    }

    // Double top: two similar highs.
    if (recentHighs.length >= 2) {
        const [peak1, peak2] = recentHighs.slice(-2);
        const priceDiff = Math.abs(peak1.price - peak2.price) / peak1.price;
        const timeDiff = peak2.index - peak1.index;
        const notTooFar = (klines.length - peak2.index) < 15;

        if (priceDiff < 0.015 && timeDiff > 5 && notTooFar) {
            patterns.push({
                name: 'Double Top',
                type: 'bearish',
                confidence: 0.8,
                description: `Resistance zone detected at ~${peak1.price.toFixed(2)}`,
                significance: 'Bearish Reversal',
                touches: countTouchesOnLine(klines, peak1, peak2, TOUCH_TOL_PCT, 'high'),
                anchors: anchorsOf(klines, [peak1, peak2]),
                line: { a: anchorOf(klines, peak1), b: anchorOf(klines, peak2) },
            });
        }
    }

    // Double bottom.
    if (recentLows.length >= 2) {
        const [trough1, trough2] = recentLows.slice(-2);
        const priceDiff = Math.abs(trough1.price - trough2.price) / trough1.price;
        const timeDiff = trough2.index - trough1.index;
        const notTooFar = (klines.length - trough2.index) < 15;

        if (priceDiff < 0.015 && timeDiff > 5 && notTooFar) {
            patterns.push({
                name: 'Double Bottom',
                type: 'bullish',
                confidence: 0.8,
                description: `Support zone detected at ~${trough1.price.toFixed(2)}`,
                significance: 'Bullish Reversal',
                touches: countTouchesOnLine(klines, trough1, trough2, TOUCH_TOL_PCT, 'low'),
                anchors: anchorsOf(klines, [trough1, trough2]),
                line: { a: anchorOf(klines, trough1), b: anchorOf(klines, trough2) },
            });
        }
    }

    // Triangles, from the last three highs and lows.
    if (recentHighs.length >= 3 && recentLows.length >= 3) {
        const hp = recentHighs.slice(-3);
        const lp = recentLows.slice(-3);
        const h1 = hp[0].price, h2 = hp[1].price, h3 = hp[2].price;

        const l1 = lp[0].price, l2 = lp[1].price, l3 = lp[2].price;

        const lowerHighs = h2 < h1 * 0.998 && h3 < h2 * 0.998;
        const flatHighs = Math.abs(h1 - h2) / h1 < 0.005 && Math.abs(h2 - h3) / h2 < 0.005;

        const higherLows = l2 > l1 * 1.002 && l3 > l2 * 1.002;
        const flatLows = Math.abs(l1 - l2) / l1 < 0.005 && Math.abs(l2 - l3) / l2 < 0.005;

        // An ascending triangle depends on its flat top and a descending one on its flat bottom, so only that side is
        // counted. The sloping side often has two swings only. With no flat side, the weaker line counts.
        const edgeTouches = (a: { price: number; index: number }, b: { price: number; index: number }, side: 'high' | 'low'): number =>
            countTouchesOnLine(klines, a, b, TOUCH_TOL_PCT, side);
        const topTouches = Math.max(edgeTouches(hp[0], hp[2], 'high'), edgeTouches(hp[1], hp[2], 'high'));
        const baseTouches = Math.max(edgeTouches(lp[0], lp[2], 'low'), edgeTouches(lp[1], lp[2], 'low'));
        const triAnchors = anchorsOf(klines, [...hp, ...lp]);

        if (flatHighs && higherLows) {
            patterns.push({
                name: 'Ascending Triangle',
                type: 'bullish',
                confidence: 0.75,
                description: 'Flat resistance with higher lows.',
                significance: 'Bullish Continuation',
                touches: topTouches,
                anchors: triAnchors,
                line: { a: anchorOf(klines, hp[0]), b: anchorOf(klines, hp[2]) },
            });
        } else if (lowerHighs && flatLows) {
            patterns.push({
                name: 'Descending Triangle',
                type: 'bearish',
                confidence: 0.75,
                description: 'Flat support with lower highs.',
                significance: 'Bearish Continuation',
                touches: baseTouches,
                anchors: triAnchors,
                line: { a: anchorOf(klines, lp[0]), b: anchorOf(klines, lp[2]) },
            });
        } else if (lowerHighs && higherLows) {
             patterns.push({
                name: 'Symmetrical Triangle',
                type: 'neutral',
                confidence: 0.7,
                description: 'Price coiling with lower highs and higher lows.',
                significance: 'Breakout Imminent',
                touches: Math.min(topTouches, baseTouches),
                anchors: triAnchors,
                line: topTouches <= baseTouches
                    ? { a: anchorOf(klines, hp[0]), b: anchorOf(klines, hp[2]) }
                    : { a: anchorOf(klines, lp[0]), b: anchorOf(klines, lp[2]) },
            });
        }
    }

    return patterns;
};

/** How far a named price may be from a swing and still mean that swing. */
const SNAP_TOLERANCE_PCT = 0.3;

/**
 * Moves a price that a model named to the swing it meant: "support at 62150" on a chart that shows 62147.3. Without a
 * swing nearby the price stays, because moving it would invent a level.
 */
export const snapPriceToStructure = (
    price: number,
    klines: readonly { high: number; low: number }[],
    tolerancePct: number = SNAP_TOLERANCE_PCT,
    pivotOptions: { leftBars?: number; rightBars?: number } = {},
): { price: number; snapped: boolean; pivot: Pivot | null } => {
    if (!Number.isFinite(price) || price <= 0 || klines.length === 0) {
        return { price, snapped: false, pivot: null };
    }
    const { highs, lows } = findPivots(
        klines,
        pivotOptions.leftBars ?? 5,
        pivotOptions.rightBars ?? 2,
    );
    let best: Pivot | null = null;
    let bestPct = Infinity;
    for (const p of [...highs, ...lows]) {
        const pct = Math.abs((p.price - price) / price) * 100;
        if (pct <= tolerancePct && pct < bestPct) { bestPct = pct; best = p; }
    }
    if (!best) return { price, snapped: false, pivot: null };
    return { price: best.price, snapped: true, pivot: best };
};
