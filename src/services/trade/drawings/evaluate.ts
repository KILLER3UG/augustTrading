/** What a drawing means for the price right now: where it is, how far away, and how often the price touched it. */

import { atrOrMeanTrueRangeOf } from '../chartIndicators';
import { computePositionBoxMetrics, type PositionBoxMetrics } from '../positionBoxMath';
import {
    interpolateScalePrice, projectDiagonalPrice, timeToLogicalIndex, type EvalCandle, type PriceScaleMode,
} from './projection';
import { ensureStableShortIds } from './shortIds';
import { FIB_EXTENSION_RATIOS, FIB_RATIOS, type ChartDrawing, type DrawPoint } from './types';
import { isDrawingVisibleOnTf, tfSecondsSafe } from './visibility';

interface FibLevel {
    ratio: number;
    price: number;
    distanceAtr: number | null;
    /** An extension goes on past the end of the move, a retracement comes back from it. */
    kind: 'retracement' | 'extension';
}

export interface DrawingEvaluatedAtNow {
    id: string;
    shortId: string;
    kind: ChartDrawing['kind'];
    origin: 'user' | 'agent';
    label?: string;
    createdOnTf: string | null;
    visibleOnActiveTf: boolean;
    /** The price of the drawing at the newest candle. */
    projectedPrice: number | null;
    /** For shapes with a height. */
    bounds?: { upper: number; lower: number };
    fibLevels?: FibLevel[];
    /** For `long_position` and `short_position`. */
    positionMetrics?: PositionBoxMetrics;
    /** Above zero when the drawing is above the live price. */
    distancePrice: number | null;
    /** In hundredths of a percent of the live price, with the same sign. */
    distanceBps: number | null;
    /** In ATR(14), without a sign. */
    distanceAtr: number | null;
    /** Where the drawing is, seen from the live price. */
    sideRelativeToMark: 'above' | 'below' | 'inside' | 'at' | 'unknown';
    /** Candles since the first point that touched it. */
    touchesCount: number;
    /** 4 hours old, or the price moved 2 × ATR since (1% without an ATR). */
    stale: boolean;
}

export interface ChartEvaluationContext {
    symbol: string;
    activeTf: string;
    candles: ReadonlyArray<EvalCandle>;
    markPrice: number | null;
    priceScaleMode: PriceScaleMode;
    atr14?: number | null;
    tickSize?: number;
    nowMs?: number;
}

const STALE_AGE_MS = 4 * 60 * 60 * 1000;
const STALE_FALLBACK_PCT = 1;
const STALE_ATR_MULTIPLIER = 2.0;
const TOUCH_ATR_MULTIPLIER = 0.15;

/** ATR(14) as the chart shows it, or the average range with 15 candles or fewer. Null when there is none. */
export const computeAtr14 = (candles: ReadonlyArray<Pick<EvalCandle, 'high' | 'low' | 'close'>>): number | null =>
    atrOrMeanTrueRangeOf(candles.map(c => c.high), candles.map(c => c.low), candles.map(c => c.close), 14);

/** How near counts as a touch: 0.15 × ATR, or 0.15% of the price without one, but at least one tick. */
export const touchToleranceFor = (
    atr14: number | null,
    referencePrice: number,
    tickSize = 0,
): number => {
    const floor = Number.isFinite(tickSize) && tickSize > 0 ? tickSize : 0;
    if (atr14 !== null && Number.isFinite(atr14) && atr14 > 0) {
        return Math.max(TOUCH_ATR_MULTIPLIER * atr14, floor);
    }
    const fallback = Number.isFinite(referencePrice) && referencePrice > 0 ? referencePrice * 0.0015 : 0;
    return Math.max(fallback, floor);
};

/** Two decimals from 1000, four from 1, and six digits that count below that. */
const roundPrice = (n: number): number => {
    if (!Number.isFinite(n)) return n;
    if (Math.abs(n) >= 1000) return Math.round(n * 100) / 100;
    if (Math.abs(n) >= 1) return Math.round(n * 10000) / 10000;
    return Number(n.toPrecision(6));
};

const round2 = (n: number): number => Math.round(n * 100) / 100;

const boundsOf = (points: readonly DrawPoint[]): { upper: number; lower: number } => ({
    upper: roundPrice(Math.max(...points.map(p => p.p))),
    lower: roundPrice(Math.min(...points.map(p => p.p))),
});

export const isDrawingStale = (
    d: ChartDrawing,
    markPrice: number | null,
    atr14: number | null,
    nowMs: number,
): boolean => {
    if (nowMs - (d.createdAt || nowMs) >= STALE_AGE_MS) return true;
    if (d.drawnPrice == null || d.drawnPrice <= 0 || markPrice == null || !Number.isFinite(markPrice)) return false;
    const drift = Math.abs(markPrice - d.drawnPrice);
    return atr14 !== null && atr14 > 0
        ? drift >= STALE_ATR_MULTIPLIER * atr14
        : (drift / d.drawnPrice) * 100 >= STALE_FALLBACK_PCT;
};

/** The context of one drawing, with the gaps filled. */
interface Scene {
    candles: ReadonlyArray<EvalCandle>;
    barSeconds: number;
    scale: PriceScaleMode;
    atr: number | null;
    tickSize: number;
    mark: number | null;
}

type Reading = Pick<DrawingEvaluatedAtNow, 'projectedPrice' | 'touchesCount' | 'bounds' | 'fibLevels' | 'positionMetrics'>;

const inAtr = (distance: number, atr: number | null): number | null =>
    atr !== null && atr > 0 ? round2(Math.abs(distance) / atr) : null;

/** Candles from the first of `anchors` on that touched the band between `lower` and `upper`. */
const countTouches = (
    scene: Scene,
    anchors: readonly DrawPoint[],
    bandAt: (idx: number) => { lower: number; upper: number; reference: number } | null,
): number => {
    const { candles, barSeconds, atr, tickSize } = scene;
    const firstIdx = Math.min(...anchors.map(p => timeToLogicalIndex(p.t, candles, barSeconds) ?? 0));
    let touches = 0;
    for (let i = Math.max(0, Math.floor(firstIdx)); i < candles.length; i += 1) {
        const band = bandAt(i);
        if (!band) continue;
        const tolerance = touchToleranceFor(atr, band.reference, tickSize);
        if (candles[i].high >= band.lower - tolerance && candles[i].low <= band.upper + tolerance) touches += 1;
    }
    return touches;
};

const lineBand = (price: number | null): { lower: number; upper: number; reference: number } | null =>
    price !== null && Number.isFinite(price) && price > 0 ? { lower: price, upper: price, reference: price } : null;

const readSlopedLine = (kind: ChartDrawing['kind'], [a, b]: readonly DrawPoint[], scene: Scene): Reading => {
    const priceAt = (idx: number): number | null =>
        projectDiagonalPrice(a, b, idx, scene.candles, scene.barSeconds, scene.scale);
    const now = priceAt(Math.max(0, scene.candles.length - 1));
    const projectedPrice = now !== null ? roundPrice(now) : null;
    // The chart draws a channel as a band around the line through both points. Its height comes from the points.
    const halfBand = Math.abs(b.p - a.p) * 0.25;
    return {
        projectedPrice,
        touchesCount: countTouches(scene, [a, b], idx => lineBand(priceAt(idx))),
        ...(kind === 'channel' && projectedPrice !== null ? {
            bounds: {
                upper: roundPrice(projectedPrice + halfBand),
                lower: roundPrice(Math.max(0, projectedPrice - halfBand)),
            },
        } : {}),
    };
};

const readZone = (points: readonly DrawPoint[], scene: Scene): Reading => {
    const upper = Math.max(points[0].p, points[1].p);
    const lower = Math.min(points[0].p, points[1].p);
    const middle = roundPrice(interpolateScalePrice(lower, upper, 0.5, scene.scale) ?? (upper + lower) / 2);
    return {
        projectedPrice: middle,
        bounds: boundsOf(points.slice(0, 2)),
        touchesCount: countTouches(scene, points.slice(0, 2), () => ({ lower, upper, reference: middle })),
    };
};

/**
 * Retracements lie between the end and the start: on a move from 100 to 200, 0.382 is 161.8. Extensions go on past the
 * end, also downwards. A level at or below zero is left out.
 */
const readFib = ([a, b]: readonly DrawPoint[], scene: Scene): Reading => {
    const { mark, atr, scale } = scene;
    const level = (kind: FibLevel['kind'], from: number, to: number) => (ratio: number): FibLevel => {
        const price = roundPrice(interpolateScalePrice(from, to, ratio, scale) ?? from + (to - from) * ratio);
        return { ratio, kind, price, distanceAtr: mark === null ? null : inAtr(price - mark, atr) };
    };
    const fibLevels = [
        ...FIB_RATIOS.map(level('retracement', b.p, a.p)),
        ...FIB_EXTENSION_RATIOS.map(level('extension', a.p, b.p)),
    ].filter(l => l.price > 0);
    // The level nearest to the live price stands for the drawing.
    const nearest = mark === null || fibLevels.length === 0 ? fibLevels[3] : fibLevels.reduce((best, cur) =>
        Math.abs(cur.price - mark) < Math.abs(best.price - mark) ? cur : best);
    return {
        projectedPrice: nearest?.price ?? roundPrice((a.p + b.p) / 2),
        bounds: boundsOf([a, b]),
        fibLevels,
        touchesCount: 0,
    };
};

const readDrawing = (drawing: ChartDrawing, scene: Scene): Reading => {
    const points = drawing.points ?? [];
    const nothing: Reading = { projectedPrice: null, touchesCount: 0 };
    if (points.length === 0) return nothing;
    const [first] = points;
    const last = points[points.length - 1];
    const touchesOfFirst = (): number => countTouches(scene, [first], () => lineBand(first.p));
    switch (drawing.kind) {
        case 'hline':
            return { projectedPrice: first.p, touchesCount: touchesOfFirst() };
        case 'text':
            return { projectedPrice: first.p, touchesCount: 0 };
        case 'arrow':
        case 'brush':
            return { projectedPrice: last.p, touchesCount: 0 };
        case 'trend':
        case 'ray':
        case 'channel':
            return points.length >= 2 ? readSlopedLine(drawing.kind, points, scene) : nothing;
        case 'rect':
            return points.length >= 2 ? readZone(points, scene) : nothing;
        case 'fib':
            return points.length >= 2 ? readFib(points, scene) : nothing;
        case 'measured_move':
            return {
                projectedPrice: first.p,
                touchesCount: 0,
                ...(points.length >= 3 ? { bounds: boundsOf(points.slice(0, 3)) } : {}),
            };
        case 'long_position':
        case 'short_position': {
            if (points.length < 3) return nothing;
            const positionMetrics = computePositionBoxMetrics(drawing.kind, points);
            return {
                projectedPrice: roundPrice(first.p),
                bounds: boundsOf(points.slice(0, 3)),
                touchesCount: touchesOfFirst(),
                ...(positionMetrics ? { positionMetrics } : {}),
            };
        }
        default:
            return nothing;
    }
};

type Distance = Pick<DrawingEvaluatedAtNow, 'distancePrice' | 'distanceBps' | 'distanceAtr' | 'sideRelativeToMark'>;

const distanceFromMark = (kind: ChartDrawing['kind'], { projectedPrice, bounds }: Reading, scene: Scene): Distance => {
    const { mark, atr, tickSize } = scene;
    if (mark === null || projectedPrice === null || !Number.isFinite(projectedPrice)) {
        return { distancePrice: null, distanceBps: null, distanceAtr: null, sideRelativeToMark: 'unknown' };
    }
    const band = kind === 'rect' || kind === 'channel' ? bounds : undefined;
    if (band && mark >= band.lower && mark <= band.upper) {
        return { distancePrice: 0, distanceBps: 0, distanceAtr: 0, sideRelativeToMark: 'inside' };
    }
    const nearest = band ? (mark > band.upper ? band.upper : band.lower) : projectedPrice;
    const diff = nearest - mark;
    const isAt = !band && Math.abs(diff) <= touchToleranceFor(atr, mark, tickSize);
    return {
        distancePrice: roundPrice(diff),
        distanceBps: Math.round((diff / mark) * 10_000 * 10) / 10,
        distanceAtr: inAtr(diff, atr),
        sideRelativeToMark: isAt ? 'at' : diff > 0 ? 'above' : 'below',
    };
};

export const evaluateDrawingAtNow = (
    drawing: ChartDrawing,
    ctx: ChartEvaluationContext,
): DrawingEvaluatedAtNow => {
    const { candles, markPrice } = ctx;
    const hasMark = markPrice !== null && Number.isFinite(markPrice) && markPrice > 0;
    const scene: Scene = {
        candles,
        barSeconds: tfSecondsSafe(ctx.activeTf) ?? 900,
        scale: ctx.priceScaleMode,
        atr: ctx.atr14 !== undefined ? ctx.atr14 : computeAtr14(candles),
        tickSize: ctx.tickSize ?? 0,
        mark: hasMark ? markPrice : candles[candles.length - 1]?.close ?? null,
    };
    const reading = readDrawing(drawing, scene);
    return {
        id: drawing.id,
        shortId: drawing.shortId || '#D?',
        kind: drawing.kind,
        origin: drawing.origin === 'agent' ? 'agent' : 'user',
        ...(drawing.label ? { label: drawing.label } : {}),
        createdOnTf: drawing.createdOnTf ?? null,
        visibleOnActiveTf: isDrawingVisibleOnTf(drawing, ctx.activeTf),
        ...reading,
        ...distanceFromMark(drawing.kind, reading, scene),
        stale: isDrawingStale(drawing, scene.mark, scene.atr, ctx.nowMs ?? Date.now()),
    };
};

/** The drawings that show on this timeframe, also those from higher ones. */
export const evaluateChartDrawings = (
    drawings: ReadonlyArray<ChartDrawing>,
    ctx: ChartEvaluationContext,
): DrawingEvaluatedAtNow[] =>
    ensureStableShortIds(drawings, ctx.symbol)
        .map(d => evaluateDrawingAtNow(d, ctx))
        .filter(ev => ev.visibleOnActiveTf);
