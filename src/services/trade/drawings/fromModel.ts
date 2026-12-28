/** Turns what a model asks for into drawings: one shape, the levels of a plan, or a pattern the app found itself. */

import { snapPriceToStructure, TOUCHES_TO_CONFIRM, type PatternAnchor } from '../../../utils/patternDetection';
import type { PlannedRiskDirection } from '../../../utils/riskReward';
import { priceArgError, usablePrice } from '../tradePlanLevels';
import { allocateDrawingShortId } from './shortIds';
import {
    createDrawingId, finiteNum, MODEL_COLOR_NAMES, type ChartDrawing, type DrawKind, type DrawPoint,
} from './types';

type Existing = ReadonlyArray<Pick<ChartDrawing, 'shortId'>>;

interface DrawingContext {
    drawnPrice?: number | null;
    symbol?: string;
    interval?: string;
    /** The drawings already there, so that a new one gets a new number. */
    existing?: Existing;
}

type Result = { drawings: ChartDrawing[]; error?: string };

const refuse = (error: string): Result => ({ drawings: [], error });

const agentDrawing = (
    shape: Pick<ChartDrawing, 'kind' | 'points' | 'color' | 'label'> & Partial<ChartDrawing>,
    ctx: DrawingContext | undefined,
    existing: Existing | undefined = ctx?.existing,
): ChartDrawing => ({
    id: createDrawingId(),
    shortId: allocateDrawingShortId(ctx?.symbol, existing),
    origin: 'agent',
    createdOnTf: ctx?.interval,
    version: 1,
    createdAt: Date.now(),
    drawnPrice: finiteNum(ctx?.drawnPrice ?? undefined) ?? undefined,
    ...shape,
});

/** The words a model uses for each shape. */
const KIND_BY_WORD: Record<string, DrawKind> = {
    hline: 'hline', horizontal: 'hline', level: 'hline',
    trend: 'trend', trendline: 'trend', line: 'trend', diagonal: 'trend',
    ray: 'ray',
    zone: 'rect', rect: 'rect', rectangle: 'rect', box: 'rect',
    fib: 'fib', retracement: 'fib', 'fib-retracement': 'fib',
    text: 'text', note: 'text', annotation: 'text',
    channel: 'channel', range: 'channel', band: 'channel', corridor: 'channel',
    arrow: 'arrow', pointer: 'arrow', marker: 'arrow',
    measured_move: 'measured_move', 'measured-move': 'measured_move', measuredmove: 'measured_move',
    riskreward: 'measured_move', 'risk-reward': 'measured_move', rr: 'measured_move',
};

/** A line covers the last 40 candles, unless the model says otherwise. */
const DEFAULT_START_BARS_AGO = 40;

/** From this distance, the model is told that the price is not at its level. */
export const PRICE_ALREADY_PAST_PCT = 2;

/**
 * Moves a level to the swing it meant, because a model reads prices off slightly wrong. The note tells the model about
 * it, and how far the price is from the level. Below 2% it says nothing about that, or the model would stop reading it.
 */
const snapLevel = (
    asked: number,
    drawnPrice: number | null,
    klines: readonly { high: number; low: number }[] | undefined,
): { price: number; note: string } => {
    if (drawnPrice === null || drawnPrice <= 0) {
        return { price: asked, note: ' NOTE: live mark unavailable — the distance/staleness note for this level was skipped.' };
    }
    if (!klines || klines.length === 0) return { price: asked, note: '' };
    const snapped = snapPriceToStructure(asked, klines);
    const price = snapped.snapped ? snapped.price : asked;
    let note = snapped.snapped
        ? ` (snapped to the swing at ${price}, ${Math.abs(((price - asked) / asked) * 100).toFixed(2)}% from your ${asked})`
        : '';
    const gapPct = Math.abs((price - drawnPrice) / drawnPrice) * 100;
    if (gapPct > PRICE_ALREADY_PAST_PCT) {
        note += ` NOTE: price is ${drawnPrice}, ${gapPct.toFixed(1)}% ${drawnPrice < price ? 'above' : 'below'} your level at ${price}. If you meant a level price is currently holding, this is not it.`;
    }
    return { price, note };
};

/** One shape. A model gives prices and "bars ago", because it doesn't know the exact times. */
export const drawingFromChartTool = (
    args: {
        kind?: unknown;
        prices?: unknown;
        startBarsAgo?: unknown;
        endBarsAgo?: unknown;
        color?: unknown;
        label?: unknown;
    },
    ctx: DrawingContext & {
        lastBarTime: number;
        barSeconds: number;
        klines?: readonly { high: number; low: number }[];
    },
): Result & { note?: string } => {
    const kindRaw = typeof args.kind === 'string' ? args.kind : '';
    const kind = KIND_BY_WORD[kindRaw.toLowerCase().replace(/\s+/g, '_')];
    if (!kind) {
        return refuse(`unknown kind "${kindRaw}" — use hline, trend, ray, rect/zone, channel, fib, arrow, measured_move or text`);
    }

    const isLevel = kind === 'hline' || kind === 'text';
    const isMeasuredMove = kind === 'measured_move';
    const need = isLevel ? 1 : isMeasuredMove ? 3 : 2;
    const rawPrices = Array.isArray(args.prices) ? args.prices : [];
    if (rawPrices.length < need) {
        return refuse(isMeasuredMove
            ? 'measured_move needs 3 prices in "prices": [entry, stop, firstTarget]'
            : `${kind} needs ${need} price(s) in "prices"`);
    }
    const prices: number[] = [];
    for (let i = 0; i < need; i++) {
        const bad = priceArgError(rawPrices[i], `prices[${i}]`);
        if (bad) return refuse(bad);
        prices.push(Number(rawPrices[i]));
    }

    const barsAgo = (raw: unknown, fallback: number): number =>
        Number.isFinite(Number(raw)) ? Math.max(0, Number(raw)) : fallback;
    const start = barsAgo(args.startBarsAgo, DEFAULT_START_BARS_AGO);
    const end = barsAgo(args.endBarsAgo, 0);
    // The other shapes sit on one candle.
    const hasTwoTimes = !isLevel && !isMeasuredMove;
    if (hasTwoTimes && start <= end) {
        return refuse('startBarsAgo must be greater than endBarsAgo (start is the older anchor)');
    }
    const timeOf = (bars: number): number => Math.round(ctx.lastBarTime - bars * ctx.barSeconds);
    const points: DrawPoint[] = prices.map((p, i) => ({ t: timeOf(hasTwoTimes && i === 0 ? start : end), p }));

    // Only for a horizontal line. Moving one end of a slanted line would change its slope.
    let note = '';
    if (kind === 'hline') {
        const snapped = snapLevel(prices[0], finiteNum(ctx.drawnPrice), ctx.klines);
        points[0].p = snapped.price;
        note = snapped.note;
    }

    const colorName = typeof args.color === 'string' && args.color in MODEL_COLOR_NAMES
        ? args.color as keyof typeof MODEL_COLOR_NAMES
        : 'sky';
    const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim().slice(0, 40) : undefined;
    return { drawings: [agentDrawing({ kind, points, color: MODEL_COLOR_NAMES[colorName], label }, ctx)], note };
};

const parseOptionalDirection = (raw: unknown): { direction?: PlannedRiskDirection; error?: string } => {
    if (raw === undefined || raw === null || raw === '') return {};
    if (typeof raw !== 'string') return { error: 'direction must be "Long" or "Short"' };
    const norm = raw.trim().toLowerCase();
    if (norm === 'long') return { direction: 'Long' };
    if (norm === 'short') return { direction: 'Short' };
    return { error: `invalid direction "${raw}" — use "Long" or "Short"` };
};

/** What is wrong with the order of the levels, or null. Without a direction, the side of the stop decides it. */
const levelOrderError = (
    entry: number,
    stop: number | null,
    targets: number[],
    askedDirection: PlannedRiskDirection | undefined,
): string | null => {
    if (stop === entry) return `stopLoss (${stop}) cannot equal entry (${entry})`;
    if (targets.includes(entry)) return `takeProfit (${entry}) cannot equal entry (${entry})`;

    const direction = askedDirection ?? (stop === null ? null : stop < entry ? 'Long' : 'Short');
    if (direction === null) {
        const firstAbove = targets[0] > entry;
        return targets.some(tp => (tp > entry) !== firstAbove)
            ? `takeProfits sit on both sides of entry (${entry}); specify direction or keep all targets on one side`
            : null;
    }
    const isLong = direction === 'Long';
    if (stop !== null && (stop < entry) !== isLong) {
        return `inverted ${direction} bracket: stopLoss (${stop}) must be ${isLong ? 'below' : 'above'} entry (${entry})`;
    }
    const badTarget = targets.find(tp => (tp > entry) !== isLong);
    return badTarget === undefined
        ? null
        : `inverted ${direction} bracket: takeProfit (${badTarget}) must be ${isLong ? 'above' : 'below'} entry (${entry})`;
};

/** Lines for entry, stop and targets, when they are on the right sides. */
export const drawingsFromLevelTool = (
    args: { entry?: unknown; stopLoss?: unknown; takeProfits?: unknown; direction?: unknown },
    ctx?: DrawingContext,
): Result => {
    const { direction, error } = parseOptionalDirection(args.direction);
    if (error) return refuse(error);

    const entry = usablePrice(args.entry);
    const stop = usablePrice(args.stopLoss);
    // One bad target doesn't drop the good ones.
    const targets = (Array.isArray(args.takeProfits) ? args.takeProfits : [])
        .filter((raw, i) => !priceArgError(raw, `takeProfits[${i}]`))
        .map(Number)
        .slice(0, 5);
    if (entry === null) {
        // A missing entry and an entry of 0 are different mistakes, so the model gets different messages.
        const absent = args.entry === undefined || args.entry === null || args.entry === '';
        return refuse((absent ? null : priceArgError(args.entry, 'entry')) ?? 'entry price is required');
    }
    if (stop === null && targets.length === 0) return refuse('provide stopLoss and/or takeProfits');
    const orderError = levelOrderError(entry, stop, targets, direction);
    if (orderError) return refuse(orderError);

    const symbol = ctx?.symbol?.trim().toUpperCase() || undefined;
    const levels = [
        { price: entry, label: 'Entry', color: MODEL_COLOR_NAMES.sky },
        ...(stop === null ? [] : [{ price: stop, label: 'SL', color: MODEL_COLOR_NAMES.rose }]),
        ...targets.map((price, i) => ({ price, label: `TP${i + 1}`, color: MODEL_COLOR_NAMES.amber })),
    ];
    return {
        drawings: levels.map(({ price, label, color }) => agentDrawing({
            kind: 'hline',
            points: [{ t: Date.now() / 1000, p: price }],
            color,
            label,
            // The stop of a plan made on 15m is still the stop on 1h.
            persistAcrossTf: true,
            ...(symbol ? { symbol } : {}),
        }, ctx)),
    };
};

/**
 * Draws a pattern from the points that the detector found. The model only says which pattern it means. If it gave the
 * prices itself, they could be slightly wrong. Green has enough touches, blue doesn't yet.
 */
export const drawingsFromDetectedPattern = (
    pattern: {
        name: string;
        touches: number;
        anchors?: PatternAnchor[];
        line?: { a: PatternAnchor; b: PatternAnchor };
    },
    ctx?: DrawingContext,
): Result => {
    const anchors = pattern.line ? [pattern.line.a, pattern.line.b] : pattern.anchors ?? [];
    if (anchors.length < 2) {
        return refuse(`"${pattern.name}" has no drawable line — the detector found the shape but kept no anchors. Re-run the scan, or place it by hand with draw_on_chart.`);
    }
    const first = anchors[0];
    const last = anchors[anchors.length - 1];
    // With almost the same price at both ends it is a level.
    const flat = Math.abs(last.price - first.price) / Math.max(1e-9, first.price) < 0.0005;
    return {
        drawings: [agentDrawing({
            kind: flat ? 'hline' : 'trend',
            points: (flat ? [first] : [first, last]).map(a => ({ t: a.time, p: a.price })),
            color: pattern.touches >= TOUCHES_TO_CONFIRM ? MODEL_COLOR_NAMES.emerald : MODEL_COLOR_NAMES.sky,
            label: `${pattern.name} · ${pattern.touches} touch${pattern.touches === 1 ? '' : 'es'}`,
        }, ctx)],
    };
};
