/** Writes the drawings down for the model, one line each. */

import { priceDecimals } from '../../../utils/formatters';
import { fmtRiskReward, plannedRiskReward, plannedRiskRewardSigned, type PlannedRiskDirection } from '../../../utils/riskReward';
import { phtStamp } from '../../../utils/timezone';
import { evaluateChartDrawings, type ChartEvaluationContext, type DrawingEvaluatedAtNow } from './evaluate';
import { FIB_EXTENSION_RATIOS, FIB_RATIOS, type ChartDrawing } from './types';

const fmt = (n: number): string => Number.isInteger(n) ? String(n) : n.toFixed(priceDecimals(n));
const fmtRatio = (ratio: number): string => `${(ratio * 100).toFixed(1).replace(/\.0$/, '')}%`;
const fmtLevels = (levels: ReadonlyArray<{ ratio: number; price: number }>): string =>
    levels.map(l => `${fmtRatio(l.ratio)}=${fmt(l.price)}`).join(', ');
const stamp = (unixSeconds: number): string => phtStamp(unixSeconds * 1000);
const count = (n: number, word: string, plural = 's'): string => `${n} ${word}${n === 1 ? '' : plural}`;

const agoLabel = (ms: number): string => {
    const mins = Math.max(0, ms) / 60_000;
    if (mins < 1) return 'moments';
    if (mins < 60) return `${Math.round(mins)} min`;
    if (mins < 24 * 60) return `${(mins / 60).toFixed(1)} hr`;
    return `${(mins / (60 * 24)).toFixed(1)} days`;
};

/** How long a line is in time. */
const spanName = (seconds: number): string => {
    const mins = seconds / 60;
    if (mins < 5) return 'a few minutes';
    if (mins < 60) return `${Math.round(mins)}m`;
    if (mins < 24 * 60) return `${(mins / 60).toFixed(1)}h`;
    return `${(mins / (60 * 24)).toFixed(1)}d`;
};

/** A drawing may be out of date when the price moved 1% or 4 hours have passed. The model gets a note, no verdict. */
export const DRAWING_STALE_DRIFT_PCT = 1;
export const DRAWING_STALE_AGE_MS = 4 * 60 * 60 * 1000;

interface PriceNow { priceNow: number | null; nowMs: number }

/** When it was drawn, and with `fresh` also how long ago that was and how far the price moved since. */
const freshnessNote = (d: ChartDrawing, fresh?: PriceNow): string => {
    if (!fresh) return ` (drawn ${phtStamp(d.createdAt)})`;
    const ageMs = fresh.nowMs - d.createdAt;
    const bits = [`drawn ${phtStamp(d.createdAt)}, ${agoLabel(ageMs)} ago`];
    const now = fresh.priceNow;
    let driftPct = 0;
    if (d.drawnPrice && now !== null && Number.isFinite(now)) {
        driftPct = ((now - d.drawnPrice) / d.drawnPrice) * 100;
        bits.push(`mark ${fmt(d.drawnPrice)}→${fmt(now)} (${driftPct >= 0 ? '+' : ''}${driftPct.toFixed(1)}%) since`);
    }
    if (Math.abs(driftPct) >= DRAWING_STALE_DRIFT_PCT || ageMs >= DRAWING_STALE_AGE_MS) {
        bits.push('POSSIBLY STALE — re-anchor against current price');
    }
    return ` (${bits.join('; ')})`;
};

const MAIN_FIB_RATIOS = new Set([0, 0.382, 0.5, 0.618, 1]);

const evaluationNote = (ev: DrawingEvaluatedAtNow | undefined): string => {
    if (!ev) return '';
    const bits: string[] = [];
    if (ev.projectedPrice !== null) bits.push(`now=${fmt(ev.projectedPrice)}`);
    if (ev.bounds) bits.push(`band=${fmt(ev.bounds.lower)}–${fmt(ev.bounds.upper)}`);
    if (ev.sideRelativeToMark !== 'unknown') {
        const dist = ev.distanceAtr !== null
            ? ` (${ev.distanceAtr.toFixed(2)} ATR)`
            : ev.distanceBps !== null ? ` (${Math.abs(ev.distanceBps).toFixed(0)} bps)` : '';
        bits.push(`${ev.sideRelativeToMark}${dist}`);
    }
    if (ev.touchesCount > 0) bits.push(count(ev.touchesCount, 'touch', 'es'));
    const mainFibs = (ev.fibLevels ?? []).filter(f => MAIN_FIB_RATIOS.has(f.ratio));
    if (mainFibs.length > 0) bits.push(`fibs[${fmtLevels(mainFibs)}]`);
    return bits.length > 0 ? ` [${bits.join(' | ')}]` : '';
};

const fibLevelsOf = (d: ChartDrawing): Array<{ ratio: number; price: number }> => {
    const [a, b] = d.points;
    return [
        ...FIB_RATIOS.map(ratio => ({ ratio, price: b.p - (b.p - a.p) * ratio })),
        ...FIB_EXTENSION_RATIOS.map(ratio => ({ ratio, price: a.p + (b.p - a.p) * ratio })),
    ].filter(l => l.price > 0);
};

/** The name of a shape, and what comes after its label. Null when points are missing. */
const describeShape = (d: ChartDrawing, ev: DrawingEvaluatedAtNow | undefined): [name: string, rest: string] | null => {
    const [a, b, c] = d.points;
    const fromTo = (word: string): string => `${fmt(a.p)} (${stamp(a.t)}) ${word} ${fmt(b.p)} (${stamp(b.t)})`;
    const spans = (): string => `, spans ${spanName(Math.abs(b.t - a.t))}`;
    switch (d.kind) {
        case 'hline':
            return ['horizontal line', ` at price ${fmt(a.p)}`];
        case 'hray':
            return ['horizontal ray', ` at price ${fmt(a.p)} from ${stamp(a.t)} extending right`];
        case 'vline':
            return ['vertical time marker', ` at ${stamp(a.t)}`];
        case 'text':
            return ['text note', ` at price ${fmt(a.p)} (${stamp(a.t)})${d.label ? `: ${d.label}` : ''}`];
        case 'trend':
        case 'ray': {
            const slope = b.p > a.p ? 'rising' : b.p < a.p ? 'falling' : 'flat';
            return d.kind === 'trend'
                ? [`${slope} trendline`, ` from ${fromTo('through')}${spans()}`]
                : [`${slope} ray`, ` from ${fromTo('through')}${spans()}, extends right`];
        }
        case 'channel':
            return [`${b.p > a.p ? 'rising' : 'falling'} channel`, ` running from ${fromTo('to')}${spans()}`];
        case 'arrow':
            return ['arrow', ` pointing ${b.p > a.p ? 'up' : 'down'} from ${fromTo('to')}`];
        case 'rect':
            return ['supply/demand zone', ` between prices ${fmt(Math.min(a.p, b.p))} and ${fmt(Math.max(a.p, b.p))}, from ${stamp(Math.min(a.t, b.t))} to ${stamp(Math.max(a.t, b.t))}`];
        case 'price_range': {
            const pct = a.p > 0 ? (((b.p - a.p) / a.p) * 100).toFixed(2) : '0.00';
            return ['price range', ` from ${fmt(a.p)} to ${fmt(b.p)} (${b.p >= a.p ? '+' : ''}${pct}%)`];
        }
        case 'brush': {
            const last = d.points[d.points.length - 1];
            return ['freehand sketch', ` (${d.points.length} points) starting at price ${fmt(a.p)} (${stamp(a.t)}), ending at ${fmt(last.p)}`];
        }
        case 'fib':
            return ['fibonacci retracement', ` from ${fmt(Math.min(a.p, b.p))} to ${fmt(Math.max(a.p, b.p))}, levels [${fmtLevels(ev?.fibLevels ?? fibLevelsOf(d))}]${spans()}`];
        case 'measured_move': {
            const change = (to: number): string => (a.p > 0 ? ` ${(((to - a.p) / a.p) * 100).toFixed(2)}%` : '');
            const ratio = plannedRiskReward({ entry: a.p, stopLoss: b.p, takeProfits: [c.p] });
            return ['measured move', `: entry ${fmt(a.p)}, stop ${fmt(b.p)} (risk ${fmt(Math.abs(a.p - b.p))}${change(b.p)}), first target ${fmt(c.p)} (reward ${fmt(Math.abs(c.p - a.p))}${change(c.p)}), ${fmtRiskReward(ratio, 2)}`];
        }
        case 'long_position':
        case 'short_position': {
            if (d.points.length < 3) return null;
            const direction: PlannedRiskDirection = d.kind === 'long_position' ? 'Long' : 'Short';
            const plan = plannedRiskRewardSigned({ entry: a.p, stopLoss: b.p, takeProfits: [c.p], direction });
            return [`${direction.toLowerCase()} position box`, `: entry ${fmt(a.p)}, SL ${fmt(b.p)}, TP ${fmt(c.p)} (${plan.inverted ? 'INVERTED' : fmtRiskReward(plan.ratio, 2)})`];
        }
        default:
            return null;
    }
};

/**
 * One line per drawing: its name, who made it, the kind and the prices. With `evalCtx` also where a line stands now,
 * how far that is in ATR and how often the price touched it.
 */
export const describeDrawingsForModel = (
    drawings: ChartDrawing[],
    fresh?: PriceNow,
    evalCtx?: ChartEvaluationContext,
): string => {
    if (drawings.length === 0) return '';
    const evalById = new Map(evalCtx ? evaluateChartDrawings(drawings, evalCtx).map(ev => [ev.id, ev]) : []);
    const linesOf = (list: ChartDrawing[]): string[] => list.flatMap(d => {
        const ev = evalById.get(d.id);
        const shape = describeShape(d, ev);
        if (!shape) return [];
        const [name, rest] = shape;
        const shortId = d.shortId || ev?.shortId;
        const timeframe = d.createdOnTf ? ` [${d.createdOnTf}]` : '';
        const label = d.label ? ` "${d.label}"` : '';
        return [`- ${shortId ? `${shortId} ` : ''}${name}${timeframe}${label}${rest}${evaluationNote(ev)}${freshnessNote(d, fresh)}`];
    });

    const total = count(drawings.length, 'shape');
    const byAgent = drawings.filter(d => d.origin === 'agent');
    if (byAgent.length === 0) {
        return [`DRAWINGS ON THE CHART (user + model — ${total}), times in Philippine time (UTC+8):`, ...linesOf(drawings)].join('\n');
    }
    const byUser = drawings.filter(d => d.origin !== 'agent');
    return [
        `DRAWINGS ON THE CHART (${total} — ${byUser.length} user, ${byAgent.length} AI), times in Philippine time (UTC+8):`,
        ...(byUser.length > 0 ? ['USER DRAWINGS:', ...linesOf(byUser)] : []),
        'AI DRAWINGS:',
        ...linesOf(byAgent),
    ].join('\n');
};
