/** Paints one drawing. */

import { chartFont } from '../../../utils/themeColors';
import { drawWidthOf, FIB_RATIOS } from '../../../services/trade/chartDrawings';
import { interpolateScalePrice, type PriceScaleMode } from '../../../services/trade/chartGeometry';
import { computePositionBoxMetrics, isPositionBoxKind } from '../../../services/trade/positionBoxMath';
import { computePositionBoxReadout, type PositionBoxSizing } from '../../../services/trade/positionHandleCore';
import { shapeGeometry } from '../drawingGeometry';
import type { DrawingCanvas } from './drawingCanvas';
import { fmtPriceCompact, type ProjectedShape } from './projectedShape';

export interface PriceScale {
    priceScaleMode: PriceScaleMode;
    priceAtCoord: (y: number) => number | null;
    priceToCoord: (p: number) => number | null;
    /** The trader's risk settings, for the size shown on a position box. */
    sizing: PositionBoxSizing | null;
}

export interface ShapeStyle {
    stroke: string;
    baseWidth: number;
    /** The model's drawings are always dashed. The trader's only when they chose it. */
    dashed: boolean;
    agentDash: number[];
    isAgent: boolean;
}

export const shapeStyleOf = ({ drawing, origin, isHovered }: ProjectedShape, isSpotlight: boolean): ShapeStyle => {
    const isAgent = origin === 'agent';
    const dashed = isAgent || drawing.dash === true;
    return {
        stroke: isSpotlight ? '#fafafa' : (drawing.color || '#f4f4f5'),
        baseWidth: drawWidthOf(drawing) + (isHovered ? 0.5 : 0) + (isSpotlight ? 1.5 : 0),
        dashed,
        agentDash: dashed ? [6, 4] : [],
        isAgent,
    };
};

const paintRay = (
    { plotW, plotH, strokePolyline }: DrawingCanvas, { pts }: ProjectedShape, { stroke, baseWidth, agentDash }: ShapeStyle,
): void => {
    if (pts.length < 2) return;
    const [a, b] = pts;
    const dx = b.x - a.x;
    if (Math.abs(dx) < 0.001) {
        strokePolyline([a, { x: a.x, y: b.y >= a.y ? plotH : 0 }], stroke, baseWidth, agentDash);
    } else {
        const edgeX = dx >= 0 ? plotW : 0;
        const slope = (b.y - a.y) / dx;
        strokePolyline([a, { x: edgeX, y: a.y + slope * (edgeX - a.x) }], stroke, baseWidth, agentDash);
    }
};

const paintRect = (
    { ctx, sx, sy, fontScale }: DrawingCanvas, { pts }: ProjectedShape, { stroke, baseWidth, dashed, isAgent }: ShapeStyle,
): void => {
    if (pts.length < 2) return;
    const [a, b] = pts;
    const left = sx(Math.min(a.x, b.x));
    const top = sy(Math.min(a.y, b.y));
    const rw = sx(Math.abs(b.x - a.x));
    const rh = sy(Math.abs(b.y - a.y));
    ctx.fillStyle = isAgent ? `${stroke}16` : `${stroke}22`;
    ctx.fillRect(left, top, rw, rh);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = Math.max(1, baseWidth * fontScale);
    if (dashed) ctx.setLineDash([6 * fontScale, 4 * fontScale]);
    ctx.strokeRect(left, top, rw, rh);
    ctx.setLineDash([]);
};

const paintPriceRange = (
    { ctx, sx, sy, strokePolyline, drawTagChip }: DrawingCanvas, { drawing, pts }: ProjectedShape, { dashed }: ShapeStyle,
): void => {
    if (pts.length < 2 || drawing.points.length < 2) return;
    const [a, b] = pts;
    const [da, db] = drawing.points;
    const leftCss = Math.min(a.x, b.x);
    const rightCss = Math.max(a.x, b.x);
    const topCss = Math.min(a.y, b.y);
    const botCss = Math.max(a.y, b.y);
    const delta = db.p - da.p;
    const pct = da.p > 0 ? (delta / da.p) * 100 : 0;
    const up = delta >= 0;
    const rangeFill = up ? 'rgba(16, 185, 129, 0.12)' : 'rgba(244, 63, 94, 0.12)';
    const rangeStroke = up ? '#10b981' : '#f43f5e';
    ctx.fillStyle = rangeFill;
    ctx.fillRect(sx(leftCss), sy(topCss), sx(Math.max(4, rightCss - leftCss)), sy(Math.max(2, botCss - topCss)));
    strokePolyline([{ x: leftCss, y: a.y }, { x: rightCss, y: a.y }], rangeStroke, 1.2, dashed ? [5, 3] : []);
    strokePolyline([{ x: leftCss, y: b.y }, { x: rightCss, y: b.y }], rangeStroke, 1.2, dashed ? [5, 3] : []);
    const midX = (leftCss + rightCss) / 2;
    strokePolyline([{ x: midX, y: a.y }, { x: midX, y: b.y }], rangeStroke, 1, [3, 3]);
    const sign = delta >= 0 ? '+' : '';
    const summary = `${sign}${pct.toFixed(2)}% (${sign}${fmtPriceCompact(Math.abs(delta))})`;
    drawTagChip(
        leftCss + 6,
        topCss - 16,
        summary,
        up ? '#a7f3d0' : '#fecdd3',
        'rgba(9, 9, 11, 0.90)',
        false,
    );
};

const paintFib = (
    { ctx, vpr, sx, sy, fontScale, strokePolyline }: DrawingCanvas,
    { drawing, pts }: ProjectedShape,
    { stroke, baseWidth, dashed }: ShapeStyle,
    { priceScaleMode, priceAtCoord, priceToCoord }: PriceScale,
): void => {
    if (pts.length < 2 || drawing.points.length < 2) return;
    const [a, b] = pts;
    const [da, db] = drawing.points;
    const left = Math.min(a.x, b.x);
    const right = Math.max(a.x, b.x);
    ctx.font = chartFont(Math.round(9 * fontScale));
    for (const ratio of FIB_RATIOS) {
        // From the end of the swing back to its start, as `fibLevels` counts them.
        const lvlPrice = interpolateScalePrice(db.p, da.p, ratio, priceScaleMode);
        const yFromPrice = lvlPrice !== null ? priceToCoord(lvlPrice) : null;
        const y = yFromPrice !== null ? yFromPrice : (b.y + (a.y - b.y) * ratio);
        const isEdge = ratio === 0 || ratio === 1;
        strokePolyline(
            [{ x: left, y }, { x: right, y }],
            stroke,
            Math.max(1, Math.min(baseWidth, 2)),
            dashed ? [5, 4] : (isEdge ? [] : [4, 3]),
        );
        const displayPrice = lvlPrice ?? priceAtCoord(y);
        const pxText = displayPrice !== null && Number.isFinite(displayPrice)
            ? ` ${fmtPriceCompact(displayPrice)}`
            : '';
        ctx.fillStyle = stroke;
        ctx.fillText(
            `${(ratio * 100).toFixed(1)}%${pxText}`,
            sx(left + 3),
            Math.max(10 * vpr, sy(y) - 3 * vpr),
        );
    }
};

const paintPositionBox = (
    { ctx, sx, sy, strokePolyline, drawTagChip }: DrawingCanvas,
    { drawing, pts }: ProjectedShape,
    { dashed, isAgent }: ShapeStyle,
    { sizing }: PriceScale,
): void => {
    if (pts.length < 3 || !isPositionBoxKind(drawing.kind)) return;
    const [entryPt, slPt, tpPt] = pts;
    const left = Math.min(entryPt.x, slPt.x, tpPt.x);
    const right = Math.max(entryPt.x, slPt.x, tpPt.x);
    const boxW = Math.max(16, right - left);
    const metrics = computePositionBoxMetrics(drawing.kind, drawing.points);
    const profitFill = 'rgba(16, 185, 129, 0.16)';
    const profitStroke = '#10b981';
    const riskFill = 'rgba(244, 63, 94, 0.16)';
    const riskStroke = '#f43f5e';

    const tpTop = Math.min(entryPt.y, tpPt.y);
    const tpH = Math.abs(tpPt.y - entryPt.y);
    ctx.fillStyle = profitFill;
    ctx.fillRect(sx(left), sy(tpTop), sx(boxW), sy(tpH));

    const slTop = Math.min(entryPt.y, slPt.y);
    const slH = Math.abs(slPt.y - entryPt.y);
    ctx.fillStyle = riskFill;
    ctx.fillRect(sx(left), sy(slTop), sx(boxW), sy(slH));

    strokePolyline([{ x: left, y: tpPt.y }, { x: left + boxW, y: tpPt.y }], profitStroke, 1.4, dashed ? [5, 3] : []);
    strokePolyline([{ x: left, y: slPt.y }, { x: left + boxW, y: slPt.y }], riskStroke, 1.4, dashed ? [5, 3] : []);
    strokePolyline([{ x: left, y: entryPt.y }, { x: left + boxW, y: entryPt.y }], '#e4e4e7', 1.4, dashed ? [5, 3] : []);

    // To the right of the left handle, so they do not overlap.
    const readout = computePositionBoxReadout(drawing.kind, drawing.points, sizing);
    if (readout || metrics) {
        const headLabel = drawing.label ? `${drawing.label} · ` : '';
        const prefix = isAgent ? `AI · ${headLabel}` : headLabel;
        const body = readout
            ? readout.canvasBadge
            : `${drawing.kind === 'long_position' ? 'LONG' : 'SHORT'}  Target +${metrics!.rewardPct.toFixed(2)}% · R:R ${metrics!.formattedRR} · Stop -${metrics!.riskPct.toFixed(2)}%`;
        const inverted = readout ? readout.inverted : Boolean(metrics?.inverted);
        drawTagChip(
            left + 10,
            entryPt.y - 7,
            `${prefix}${body}`,
            inverted ? '#fda4af' : '#f4f4f5',
            inverted ? 'rgba(136, 19, 55, 0.90)' : 'rgba(9, 9, 11, 0.90)',
            dashed,
        );
    }
};

const paintGeometry = (
    { ctx, plotW, sx, sy, fontScale, strokePolyline }: DrawingCanvas,
    { drawing, pts }: ProjectedShape,
    { stroke, baseWidth, agentDash }: ShapeStyle,
    { priceAtCoord }: PriceScale,
): void => {
    const geo = shapeGeometry(drawing.kind, pts, {
        plotW,
        stroke,
        priceAt: y => priceAtCoord(y) ?? NaN,
    });
    if (!geo) return;
    for (const poly of geo.fills) {
        if (poly.points.length < 3) continue;
        ctx.beginPath();
        ctx.moveTo(sx(poly.points[0].x), sy(poly.points[0].y));
        for (let i = 1; i < poly.points.length; i += 1) {
            ctx.lineTo(sx(poly.points[i].x), sy(poly.points[i].y));
        }
        ctx.closePath();
        ctx.fillStyle = poly.fill ?? `${stroke}1f`;
        ctx.fill();
    }
    for (const line of geo.lines) {
        strokePolyline(line, stroke, baseWidth, agentDash);
    }
    for (const lbl of geo.labels) {
        ctx.fillStyle = lbl.color;
        ctx.font = chartFont(Math.round(9 * fontScale));
        ctx.fillText(lbl.text, sx(lbl.at.x), sy(lbl.at.y));
    }
};

export const paintShape = (canvas: DrawingCanvas, item: ProjectedShape, style: ShapeStyle, scale: PriceScale): void => {
    const { drawing, pts } = item;
    const { stroke, baseWidth, dashed, agentDash, isAgent } = style;
    const { plotW, plotH, strokePolyline, drawTagChip } = canvas;
    switch (drawing.kind) {
        case 'hline':
            strokePolyline(
                [{ x: 0, y: pts[0].y }, { x: plotW, y: pts[0].y }],
                stroke,
                baseWidth,
                dashed ? [6, 4] : [],
            );
            return;
        case 'hray':
            strokePolyline(
                [{ x: pts[0].x, y: pts[0].y }, { x: plotW, y: pts[0].y }],
                stroke,
                baseWidth,
                dashed ? [6, 4] : [],
            );
            return;
        case 'vline':
            strokePolyline(
                [{ x: pts[0].x, y: 0 }, { x: pts[0].x, y: plotH }],
                stroke,
                baseWidth,
                dashed ? [6, 4] : [4, 4],
            );
            return;
        case 'trend':
            strokePolyline(pts, stroke, baseWidth, agentDash);
            return;
        case 'ray': return paintRay(canvas, item, style);
        case 'rect': return paintRect(canvas, item, style);
        case 'price_range': return paintPriceRange(canvas, item, style);
        case 'brush':
            strokePolyline(pts, stroke, baseWidth, agentDash);
            return;
        case 'fib': return paintFib(canvas, item, style, scale);
        case 'long_position':
        case 'short_position': return paintPositionBox(canvas, item, style, scale);
        case 'channel':
        case 'arrow':
        case 'measured_move': return paintGeometry(canvas, item, style, scale);
        case 'text':
            drawTagChip(
                pts[0].x + 4,
                pts[0].y - 16,
                `${isAgent ? 'AI · ' : ''}${drawing.label || 'Note'}`,
                stroke,
                'rgba(9, 9, 11, 0.85)',
                isAgent,
            );
            return;
    }
};
