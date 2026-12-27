/** Where the lines, fills and labels of a channel, an arrow and a measured move go. No canvas, so it can be tested. */
import { chartFont } from '../../utils/themeColors';
import type { DrawKind } from '../../services/trade/chartDrawings';
import { fmtRiskReward } from '../../utils/riskReward';

interface XY { x: number; y: number }

type Polyline = XY[];
interface Polygon { points: XY[]; fill?: string }
export interface Label { at: XY; text: string; font: string; color: string; anchor?: 'left' | 'center' }

interface ShapeGeometry {
    lines: Polyline[];
    dashed?: Polyline[];
    polygons: Polygon[];
    fills: Polygon[];
    labels: Label[];
}

const empty = (): ShapeGeometry => ({ lines: [], polygons: [], fills: [], labels: [] });

/** The height of a channel's two lines at `x`, or null when it is upright. The first line goes through both points. The
 *  second is the first one moved by the height between them, so the band keeps its width. */
export const channelLinesAt = (a: XY, b: XY, x: number): { first: number; second: number } | null => {
    const dx = b.x - a.x;
    if (Math.abs(dx) < 0.001) return null;
    const first = a.y + ((b.y - a.y) / dx) * (x - a.x);
    return { first, second: first + a.y - b.y };
};

/** Two parallel lines across the plot, with the band between them filled. */
const channelGeometry = (pts: XY[], plotW: number, stroke: string): ShapeGeometry => {
    const g = empty();
    if (pts.length < 2) return g;
    const [a, b] = pts;
    const left = channelLinesAt(a, b, 0);
    const right = channelLinesAt(a, b, plotW);
    if (!left || !right) {
        g.lines.push([a, b]);
        return g;
    }
    const first: Polyline = [{ x: 0, y: left.first }, { x: plotW, y: right.first }];
    const second: Polyline = [{ x: 0, y: left.second }, { x: plotW, y: right.second }];
    g.lines.push(first, second);
    g.fills.push({ points: [first[0], first[1], second[1], second[0]], fill: `${stroke}1f` });
    return g;
};

/** The head grows with the shaft, within limits. */
const arrowGeometry = (pts: XY[], stroke: string): ShapeGeometry => {
    const g = empty();
    if (pts.length < 2) return g;
    const [a, b] = pts;
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    const head = Math.max(7, Math.min(14, Math.hypot(b.x - a.x, b.y - a.y) * 0.32));
    g.lines.push([a, b]);
    g.fills.push({
        points: [
            b,
            { x: b.x - head * Math.cos(angle - 0.42), y: b.y - head * Math.sin(angle - 0.42) },
            { x: b.x - head * Math.cos(angle + 0.42), y: b.y - head * Math.sin(angle + 0.42) },
        ],
        fill: stroke,
    });
    return g;
};

const formatLeg = (from: number, to: number, entry: number): string => {
    const abs = (v: number): string => (Math.abs(v) >= 1000 ? Math.abs(v).toFixed(0) : Math.abs(v).toFixed(2));
    const pct = entry > 0 ? ` ${Math.abs(((to - from) / entry) * 100).toFixed(2)}%` : '';
    return `${abs(to - from)}${pct}`;
};

/** From entry to stop and from entry to target, each with its distance and percent, and the R:R on the target. */
const measuredMoveGeometry = (
    pts: XY[],
    priceAt: (y: number) => number,
    plotW: number,
    stroke: string,
    font = chartFont(10),
): ShapeGeometry => {
    const g = empty();
    if (pts.length < 3) return g;
    const [entry, stop, target] = pts;
    const e = priceAt(entry.y);
    const s = priceAt(stop.y);
    const t = priceAt(target.y);
    const labelX = entry.x + 14;
    g.lines.push([{ x: entry.x - 4, y: entry.y }, { x: labelX, y: stop.y }]);
    g.lines.push([{ x: entry.x - 4, y: entry.y }, { x: labelX, y: target.y }]);
    const finite = [e, s, t].every(Number.isFinite);
    if (finite) {
        const risk = Math.abs(e - s);
        const reward = Math.abs(t - e);
        const ratio = risk > 0 ? reward / risk : 0;
        g.labels.push({
            at: { x: labelX, y: (entry.y + stop.y) / 2 },
            text: `risk ${formatLeg(e, s, e)}`,
            font,
            color: stroke,
        });
        g.labels.push({
            at: { x: labelX, y: (entry.y + target.y) / 2 },
            text: `reward ${formatLeg(e, t, e)}${ratio ? ` · ${fmtRiskReward(ratio, 1)}` : ''}`,
            font,
            color: stroke,
        });
    }
    void plotW;
    return g;
};

export const shapeGeometry = (kind: DrawKind, pts: XY[], opts: {
    plotW: number; stroke: string; priceAt?: (y: number) => number;
}): ShapeGeometry | null => {
    switch (kind) {
        case 'channel': return channelGeometry(pts, opts.plotW, opts.stroke);
        case 'arrow': return arrowGeometry(pts, opts.stroke);
        case 'measured_move': return measuredMoveGeometry(pts, opts.priceAt ?? (() => NaN), opts.plotW, opts.stroke);
        default: return null;
    }
};
