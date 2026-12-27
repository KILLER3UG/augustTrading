/**
 * The rules for watching a plan's levels: which ones there are, when the price reaches them, and what the model is
 * told. `levelWatchService` runs them. They only warn.
 */

import { intervalMsOf } from '../../utils/chartIntervals';
import { phtClock, phtStamp } from '../../utils/timezone';
// The canonical price reader. The drawing tools were the one place that used a
// bare Number(), which is why "69,000" parsed everywhere else and not here.
import { parsePrice } from '../../utils/analysisUtils';
import type { ChartDrawing } from './chartDrawings';
import { toMs } from '../analysis/taLibrary';
import {
    interpolateScalePrice,
    projectDiagonalPrice,
    timeToLogicalIndex,
    type EvalCandle,
    type PriceScaleMode,
} from './chartGeometry';

export interface PlanLevel {
    /** Stable id the model quotes back: `${planId}:ENTRY|:SL|:TP1..N`. */
    id: string;
    kind: 'entry' | 'sl' | 'tp';
    label: string;
    price: number;
    tpIndex?: number;
}

export interface WatchPlan {
    planId: string;
    /** The dock session that armed this plan, when it came from a turn. An
     *  unbound plan (a Chat-surface verdict) drains to the active thread. */
    sid?: string;
    symbol: string;
    direction: 'Long' | 'Short';
    entry: number;
    stopLoss: number;
    takeProfits: number[];
    /** Epoch ms the watch was first armed (stamped by levelWatchService.arm). */
    armedAt?: number;
    /** Such as `15m`. It sets how long the entry stays valid. */
    interval?: string;
    /** After this time a plan without an entry is over. A filled plan never ends this way. */
    validUntil?: number;
}

/**
 * How long an entry stays valid: 24 candles, at least 2 hours and at most 7 days. 24 hours when the timeframe is
 * unknown.
 */
export const PLAN_VALIDITY_BARS = 24;
const PLAN_VALIDITY_MIN_MS = 2 * 3_600_000;
const PLAN_VALIDITY_MAX_MS = 7 * 86_400_000;
const PLAN_VALIDITY_DEFAULT_MS = 86_400_000;
export const planValidityMs = (interval?: string | null): number => {
    const bar = interval ? intervalMsOf(interval.trim().toLowerCase()) ?? intervalMsOf(interval.trim()) : undefined;
    if (!bar) return PLAN_VALIDITY_DEFAULT_MS;
    return Math.min(PLAN_VALIDITY_MAX_MS, Math.max(PLAN_VALIDITY_MIN_MS, bar * PLAN_VALIDITY_BARS));
};

/**
 * When the entry stops being valid, in milliseconds. The model's own time goes first. Null when it isn't known when the
 * plan was made. It never ends a filled position.
 */
export const entryWindowEndsAt = (
    createdAt: string | undefined,
    validityDurationMinutes?: number,
    interval?: string | null,
): number | null => {
    const start = createdAt ? new Date(createdAt).getTime() : NaN;
    if (!Number.isFinite(start)) return null;
    const stated = typeof validityDurationMinutes === 'number' && Number.isFinite(validityDurationMinutes) && validityDurationMinutes > 0
        ? validityDurationMinutes * 60_000
        : null;
    return start + (stated ?? planValidityMs(interval));
};

/** The note the model reads when a plan's entry window closes untouched. */
export const formatPlanExpiryForModel = (p: WatchPlan, nowMs: number): string => {
    const hours = p.armedAt ? Math.max(1, Math.round((nowMs - p.armedAt) / 3_600_000)) : null;
    return [
        `[HARNESS SIGNAL — plan expired, not the user] Plan ${p.planId} (${p.direction} ${p.symbol}): entry ${p.entry} was never reached${hours ? ` in ${hours} h` : ''}. The watch is disarmed and the plan is recorded as a no-fill.`,
        'Tell the user in one sentence, and say whether the setup is still worth re-planning at a new level or is gone.',
    ].join('\n');
};

export interface LevelHit {
    levelId: string;
    kind: PlanLevel['kind'];
    label: string;
    /** The plan's level price. */
    price: number;
    /** The tick that touched it. */
    hitPrice: number;
    /** Epoch ms. */
    at: number;
}

/**
 * Why this can't be a price, or null when it can. 0 and -1 are numbers, but no prices. Every price that a model gives
 * must pass this. `field` names it in the message.
 */
export const priceArgError = (raw: unknown, field = 'price'): string | null => {
    const n = usablePrice(raw);
    if (n === null) return `${field} must be a positive number`;
    return null;
};

/** Reads a price from a number or a text such as "69,000". Null when it is none. */
export const usablePrice = (raw: unknown): number | null => {
    if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null;
    if (typeof raw !== 'string') return null;
    const n = parsePrice(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
};

/** One row per watchable level, ids stable for the plan's whole life. */
export const buildPlanLevels = (p: WatchPlan): PlanLevel[] => {
    const levels: PlanLevel[] = [
        { id: `${p.planId}:ENTRY`, kind: 'entry', label: 'Entry', price: p.entry },
        { id: `${p.planId}:SL`, kind: 'sl', label: 'Stop loss', price: p.stopLoss },
    ];
    p.takeProfits.forEach((tp, i) => levels.push({
        id: `${p.planId}:TP${i + 1}`, kind: 'tp', label: `TP${i + 1}`, price: tp, tpIndex: i + 1,
    }));
    return levels;
};

/**
 * Whether the price is at or past the level. On a long the entry and the stop are below the price and the targets
 * above.
 */
const touches = (level: PlanLevel, price: number, direction: 'Long' | 'Short'): boolean => {
    if (!Number.isFinite(level.price) || level.price <= 0) return false;
    const beyond = direction === 'Long'
        ? (level.kind === 'tp' ? price >= level.price : price <= level.price)
        : (level.kind === 'tp' ? price <= level.price : price >= level.price);
    return beyond;
};

/** The levels that this price reaches and that weren't reported. The same price twice changes nothing. */
export const detectLevelHits = (
    levels: PlanLevel[],
    direction: 'Long' | 'Short',
    prev: number | null,
    price: number,
    isFired: (levelId: string) => boolean,
): LevelHit[] => {
    if (!Number.isFinite(price) || price <= 0) return [];
    if (prev !== null && prev === price) return [];
    const at = Date.now();
    return levels
        .filter(l => !isFired(l.id) && touches(l, price, direction))
        .map(l => ({ levelId: l.id, kind: l.kind, label: l.label, price: l.price, hitPrice: price, at }));
};

// Below: did the price ever reach a level that a model drew?

/** How a model-drawn level fared once the market had time to reach it. */
export type DrawnLevelVerdict = 'untouched' | 'touched' | 'pending';

export interface DrawnLevelScore {
    verdict: DrawnLevelVerdict;
    /** Closest the market came, in percent of the level's price. 0 = touched. */
    missPct: number;
    /** Bars examined since the shape was drawn. */
    barsSince: number;
}

/**
 * Looks at the whole range of each candle since the drawing was made. The range must contain the level. A candle that
 * only traded on the other side of it doesn't count.
 */
export const scoreDrawnLevel = (
    levelPrice: number,
    candles: ReadonlyArray<{ time: number; high: number; low: number }>,
    drawnAtSeconds: number,
    minBars = 3,
): DrawnLevelScore => {
    if (!Number.isFinite(levelPrice) || levelPrice <= 0) {
        return { verdict: 'untouched', missPct: Infinity, barsSince: 0 };
    }
    // The candles come in milliseconds or in seconds.
    const drawnAtMs = drawnAtSeconds * 1000;
    const after = candles.filter(c => toMs(c.time) >= drawnAtMs);
    if (after.length < minBars) {
        return { verdict: 'pending', missPct: Infinity, barsSince: after.length };
    }
    let miss = Infinity;
    for (const c of after) {
        if (c.high >= levelPrice && c.low <= levelPrice) { miss = 0; break; }
        // The gap from the level to the nearest end of the candle, in percent.
        miss = Math.min(miss, (Math.max(levelPrice - c.high, c.low - levelPrice) / levelPrice) * 100);
    }
    const missPct = Math.max(0, Math.abs(miss));
    return { verdict: missPct === 0 ? 'touched' : 'untouched', missPct, barsSince: after.length };
};

export interface ScoreDrawnShapeOptions {
    /** Bar interval in seconds (used for logical-index diagonal projection). */
    barSeconds: number;
    /** Price scale mode (`normal` | `logarithmic`) for diagonal/fib projection. */
    priceScaleMode?: PriceScaleMode;
    /** Minimum post-creation bars required before leaving `'pending'`. Default 3. */
    minBars?: number;
    /** Optional creation timestamp in unix seconds override (defaults to drawing.createdAt / 1000). */
    drawnAtSeconds?: number;
}

const barMissPctToPrice = (bar: Pick<EvalCandle, 'high' | 'low'>, target: number): number => {
    if (!Number.isFinite(target) || target <= 0) return Infinity;
    if (bar.high >= target && bar.low <= target) return 0;
    return (Math.max(target - bar.high, bar.low - target) / target) * 100;
};

const barMissPctToZone = (bar: Pick<EvalCandle, 'high' | 'low'>, lower: number, upper: number): number => {
    const lo = Math.min(lower, upper);
    const hi = Math.max(lower, upper);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo <= 0) return Infinity;
    // Any overlap between [bar.low, bar.high] and [lo, hi] is a touch.
    if (bar.high >= lo && bar.low <= hi) return 0;
    if (bar.high < lo) return ((lo - bar.high) / lo) * 100;
    return ((bar.low - hi) / hi) * 100;
};

/**
 * The same for every kind of drawing. A slanted line is followed the way the chart draws it, and only candles after the
 * drawing count.
 */
export const scoreDrawnShape = (
    drawing: ChartDrawing,
    candles: ReadonlyArray<EvalCandle>,
    opts: ScoreDrawnShapeOptions,
): DrawnLevelScore => {
    const minBars = opts.minBars ?? 3;
    const scaleMode: PriceScaleMode = opts.priceScaleMode ?? 'normal';
    const drawnAtSeconds = opts.drawnAtSeconds ?? Math.floor((drawing.createdAt ?? 0) / 1000);

    if (drawing.kind === 'hline') {
        const level = drawing.points[0]?.p ?? NaN;
        return scoreDrawnLevel(level, candles, drawnAtSeconds, minBars);
    }

    const postIndices: number[] = [];
    for (let i = 0; i < candles.length; i += 1) {
        if (toMs(candles[i].time) >= drawnAtSeconds * 1000) postIndices.push(i);  // either unit, see scoreDrawnLevel
    }
    if (postIndices.length < minBars) {
        return { verdict: 'pending', missPct: Infinity, barsSince: postIndices.length };
    }

    let miss = Infinity;
    const pts = drawing.points;

    if (drawing.kind === 'trend' || drawing.kind === 'ray') {
        if (pts.length < 2) return { verdict: 'untouched', missPct: Infinity, barsSince: postIndices.length };
        const [a, b] = pts;
        for (const idx of postIndices) {
            const projected = projectDiagonalPrice(a, b, idx, candles, opts.barSeconds, scaleMode);
            if (projected === null || projected <= 0) continue;
            const d = barMissPctToPrice(candles[idx], projected);
            if (d < miss) miss = d;
            if (miss === 0) break;
        }
    } else if (drawing.kind === 'channel') {
        if (pts.length < 3) return { verdict: 'untouched', missPct: Infinity, barsSince: postIndices.length };
        const [a, b, c] = pts;
        const idxC = timeToLogicalIndex(c.t, candles, opts.barSeconds);
        const baseAtC = idxC !== null
            ? projectDiagonalPrice(a, b, idxC, candles, opts.barSeconds, scaleMode)
            : null;
        const rawDelta = baseAtC !== null ? c.p - baseAtC : c.p - a.p;
        const logRatio = scaleMode === 'logarithmic' && baseAtC !== null && baseAtC > 0 && c.p > 0
            ? c.p / baseAtC
            : (scaleMode === 'logarithmic' && a.p > 0 && c.p > 0 ? c.p / a.p : null);
        for (const idx of postIndices) {
            const p1 = projectDiagonalPrice(a, b, idx, candles, opts.barSeconds, scaleMode);
            if (p1 === null || p1 <= 0) continue;
            const p2 = logRatio !== null ? p1 * logRatio : p1 + rawDelta;
            if (!Number.isFinite(p2) || p2 <= 0) continue;
            // Respecting either rail or trading inside the channel zone counts as a touch.
            const d = barMissPctToZone(candles[idx], p1, p2);
            if (d < miss) miss = d;
            if (miss === 0) break;
        }
    } else if (drawing.kind === 'rect') {
        if (pts.length < 2) return { verdict: 'untouched', missPct: Infinity, barsSince: postIndices.length };
        const lower = Math.min(pts[0].p, pts[1].p);
        const upper = Math.max(pts[0].p, pts[1].p);
        for (const idx of postIndices) {
            const d = barMissPctToZone(candles[idx], lower, upper);
            if (d < miss) miss = d;
            if (miss === 0) break;
        }
    } else if (drawing.kind === 'fib') {
        if (pts.length < 2) return { verdict: 'untouched', missPct: Infinity, barsSince: postIndices.length };
        const keyRatios = [0.382, 0.5, 0.618];
        const keyLevels = keyRatios
            .map(r => interpolateScalePrice(pts[0].p, pts[1].p, r, scaleMode))
            .filter((v): v is number => v !== null && v > 0);
        for (const idx of postIndices) {
            for (const lvl of keyLevels) {
                const d = barMissPctToPrice(candles[idx], lvl);
                if (d < miss) miss = d;
            }
            if (miss === 0) break;
        }
    } else if (drawing.kind === 'long_position' || drawing.kind === 'short_position') {
        const entry = pts[0]?.p ?? NaN;
        return scoreDrawnLevel(entry, candles, drawnAtSeconds, minBars);
    }

    const missPct = Number.isFinite(miss) ? Math.max(0, Math.abs(miss)) : Infinity;
    return { verdict: missPct === 0 ? 'touched' : 'untouched', missPct, barsSince: postIndices.length };
};

/** The headline number: what share of the model's drawn levels got reached. */
export const levelAccuracy = (scores: DrawnLevelScore[]): {
    reached: number;
    judged: number;
    ratio: number | null;
} => {
    const judged = scores.filter(s => s.verdict !== 'pending');
    const reached = judged.filter(s => s.verdict === 'touched').length;
    // null rather than 0 when nothing has been judged: "0% of nothing" reads
    // as a failure of the model when it is a failure of the sample.
    return { reached, judged: judged.length, ratio: judged.length === 0 ? null : reached / judged.length };
};

/** For the model: one line saying how its own drawn levels have done. */
export const describeLevelAccuracyForModel = (scores: DrawnLevelScore[]): string => {
    const { reached, judged, ratio } = levelAccuracy(scores);
    if (judged === 0) {
        return 'No drawn level has been on the chart long enough to judge — say nothing about their accuracy yet.';
    }
    return `Of your ${judged} judged level(s) on this chart, price reached ${reached} `
        + `(${(ratio! * 100).toFixed(0)}%). Treat a level you drew as a hypothesis, not a fact: `
        + 'levels price never came back to were not read from the chart.';
};

/**
 * Levels to skip when a plan starts. When the stop or a target was already passed, all are skipped. An entry that is in
 * reach now is reported.
 */
export const staleLevelsAtArm = (p: WatchPlan, priceAtArm: number | null): string[] => {
    if (priceAtArm === null || !Number.isFinite(priceAtArm) || priceAtArm <= 0) return [];
    const levels = buildPlanLevels(p);
    const dead = levels.some(l => (l.kind === 'sl' || l.kind === 'tp') && touches(l, priceAtArm, p.direction));
    return dead ? levels.map(l => l.id) : [];
};

/** The armed-plan block the model reads with every message: the live plan,
 *  each level's id, and which levels already fired (never to be re-
 *  announced). Empty firedIds ⇒ "nothing has fired yet". */
export const describePlanForModel = (p: WatchPlan, firedIds: string[]): string => {
    const levels = buildPlanLevels(p);
    const fired = new Set(firedIds);
    const rows = levels.map(l => `${l.label} ${l.price}${fired.has(l.id) ? ' — FIRED' : ''} [${l.id}]`);
    const entryFired = levels.some(l => l.kind === 'entry' && fired.has(l.id));
    const window = !entryFired && typeof p.validUntil === 'number'
        ? `Entry valid until ${phtStamp(p.validUntil)} PHT; untouched by then, it expires as a no-fill.`
        : '';
    return [
        `[ARMED PLAN — harness level watch on ${p.direction} ${p.symbol}, plan ${p.planId}. Advisory only: the harness warns, it never places or closes anything.]`,
        rows.join(' · '),
        window,
        fired.size > 0
            ? `Already fired: ${levels.filter(l => fired.has(l.id)).map(l => l.id).join(', ')} — never re-announce these.`
            : 'No level has fired yet.',
    ].filter(Boolean).join('\n');
};

/** The exact text a level hit sends to the model (the harness signal). The
 *  level id is named explicitly so the model can say WHICH level spoke. */
export const formatLevelHitForModel = (p: WatchPlan, hit: LevelHit, firedIds: string[]): string => {
    const when = phtClock(hit.at);
    const others = firedIds.filter(id => id !== hit.levelId);
    // On its own line, because the chat shows only the first one.
    const event = [
        `[HARNESS SIGNAL — price event, not the user] Plan ${p.planId}: ${hit.label} @ ${hit.price} HIT (mark ${hit.hitPrice}, ${when} PHT).`,
        `Level id ${hit.levelId}.`,
        `Plan: Entry ${p.entry} · SL ${p.stopLoss} · TP ${p.takeProfits.join(' / ')}.`,
        others.length > 0 ? `Already fired: ${others.join(', ')}.` : 'This is the first level of this plan to fire.',
    ].join(' ');
    return `${event}
Warn the user now: what hit, the price, whether the rest of the plan holds, and refer to levels by id. Do not re-announce fired levels.`;
};
