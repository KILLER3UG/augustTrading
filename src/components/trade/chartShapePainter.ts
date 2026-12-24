/**
 * chartShapePainter — the canvas calls for the in-progress drawing shape.
 *
 * Lifted out of `TradingChart`'s repaint loop as a pure move: a shape needs
 * only the 2D context, the plot rect and one price-at-Y accessor, so it can
 * live beside `drawingGeometry` instead of inside the chart component. The
 * chart still owns WHEN to paint and the draw order.
 */
import { priceDecimals } from '../../utils/formatters';
import { chartFont } from '../../utils/themeColors';
import { FIB_RATIOS, type DrawKind } from '../../services/trade/chartDrawings';
import { computePositionBoxMetrics } from '../../services/trade/positionBoxMath';
import { shapeGeometry } from './drawingGeometry';

/** Everything a shape needs from the chart that owns it. */
interface ShapePaintContext {
    ctx: CanvasRenderingContext2D;
    plotW: number;
    plotH: number;
    /** Price at a screen Y, or NaN when the series is mid-teardown. */
    priceAt: (y: number) => number;
}

const strokeLine = (
    ctx: CanvasRenderingContext2D,
    pts: { x: number; y: number }[],
    stroke: string,
    dashed = false,
    width = 1.6,
): void => {
    if (pts.length < 2) return;
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.setLineDash(dashed ? [6, 4] : []);
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.stroke();
    ctx.setLineDash([]);
};

const priceLabel = (paint: ShapePaintContext, at: { x: number; y: number }, stroke: string): void => {
    const { ctx } = paint;
    const dp = paint.priceAt(at.y);
    if (!Number.isFinite(dp)) return;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(at.x - 2, at.y + 2, 58, 13);
    ctx.fillStyle = stroke;
    ctx.font = chartFont(10);
    ctx.fillText(dp >= 1000 ? dp.toFixed(0) : dp.toFixed(priceDecimals(dp)), at.x + 1, at.y + 12);
};

export const drawShape = (
    paint: ShapePaintContext,
    kind: DrawKind,
    pts: { x: number; y: number }[],
    stroke: string,
    fill?: string,
    label?: string,
    width = 1.6,
): void => {
    const { ctx, plotW, plotH } = paint;
    if (pts.length === 0) return;
    switch (kind) {
        case 'hline':
            strokeLine(ctx, [{ x: 0, y: pts[0].y }, { x: plotW, y: pts[0].y }], stroke, true, width);
            break;
        case 'hray':
            strokeLine(ctx, [{ x: pts[0].x, y: pts[0].y }, { x: plotW, y: pts[0].y }], stroke, true, width);
            break;
        case 'vline':
            strokeLine(ctx, [{ x: pts[0].x, y: 0 }, { x: pts[0].x, y: plotH }], stroke, true, width);
            break;
        case 'price_range': {
            if (pts.length < 2) return;
            const [a, b] = pts;
            const up = b.y <= a.y;
            const rangeColor = up ? '#10b981' : '#f43f5e';
            ctx.fillStyle = up ? 'rgba(16, 185, 129, 0.12)' : 'rgba(244, 63, 94, 0.12)';
            ctx.strokeStyle = rangeColor;
            ctx.lineWidth = width;
            ctx.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
            ctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
            break;
        }
        case 'trend':
            strokeLine(ctx, pts, stroke, false, width);
            break;
        case 'ray': {
            if (pts.length < 2) return;
            const [a, b] = pts;
            const dx = b.x - a.x;
            if (Math.abs(dx) < 0.001) { strokeLine(ctx, [a, { x: a.x, y: plotH }], stroke, false, width); return; }
            const slope = (b.y - a.y) / dx;
            strokeLine(ctx, [a, { x: plotW, y: a.y + slope * (plotW - a.x) }], stroke, false, width);
            break;
        }
        case 'rect': {
            if (pts.length < 2) return;
            const [a, b] = pts;
            ctx.fillStyle = fill ?? `${stroke}22`;
            ctx.strokeStyle = stroke;
            ctx.lineWidth = width;
            ctx.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
            ctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
            break;
        }
        case 'brush':
            strokeLine(ctx, pts, stroke, false, width);
            break;
        case 'fib': {
            // Retracement levels between the two anchors — dashed
            // interior lines, solid 0%/100%, each tagged with ratio +
            // real price (like TradingView's level captions).
            if (pts.length < 2) return;
            const [a, b] = pts;
            const left = Math.min(a.x, b.x);
            const right = Math.max(a.x, b.x);
            ctx.font = chartFont(10);
            for (const r of FIB_RATIOS) {
                const y = a.y + (b.y - a.y) * r;
                ctx.strokeStyle = stroke;
                ctx.lineWidth = Math.max(1, Math.min(width, 2));
                ctx.setLineDash(r === 0 || r === 1 ? [] : [4, 3]);
                ctx.beginPath();
                ctx.moveTo(left, y);
                ctx.lineTo(right, y);
                ctx.stroke();
                ctx.setLineDash([]);
                const dp = paint.priceAt(y);
                const price = Number.isFinite(dp) ? ` ${dp >= 1000 ? dp.toFixed(0) : dp.toFixed(priceDecimals(dp))}` : '';
                ctx.fillStyle = stroke;
                ctx.fillText(`${(r * 100).toFixed(1)}%${price}`, left + 3, Math.max(8, y - 3));
            }
            return;
        }
        case 'channel':
        case 'arrow':
        case 'measured_move': {
            // The maths lives in drawingGeometry so it is unit-testable
            // without a canvas; this block only issues the draw calls.
            const geo = shapeGeometry(kind, pts, { plotW, stroke, priceAt: y => paint.priceAt(y) });
            if (!geo) return;
            for (const line of geo.lines) strokeLine(ctx, line, stroke, false, width);
            for (const poly of geo.fills) {
                ctx.beginPath();
                ctx.moveTo(poly.points[0].x, poly.points[0].y);
                for (let i = 1; i < poly.points.length; i++) ctx.lineTo(poly.points[i].x, poly.points[i].y);
                ctx.closePath();
                ctx.fillStyle = poly.fill ?? `${stroke}1f`;
                ctx.fill();
            }
            for (const lbl of geo.labels) {
                ctx.fillStyle = lbl.color;
                ctx.font = lbl.font;
                ctx.fillText(lbl.text, lbl.at.x, lbl.at.y);
            }
            priceLabel(paint, pts[0], stroke);
            return;
        }
            case 'long_position':
            case 'short_position': {
                if (pts.length < 2) return;
                const [a, b] = pts;
                const isLong = kind === 'long_position';
                const left = Math.min(a.x, b.x);
                const right = Math.max(a.x, b.x, left + 48);
                const tpY = b.y;
                const slY = a.y + (a.y - b.y) * 0.5;
                ctx.fillStyle = 'rgba(16, 185, 129, 0.16)';
                ctx.fillRect(left, Math.min(a.y, tpY), right - left, Math.abs(tpY - a.y));
                ctx.fillStyle = 'rgba(244, 63, 94, 0.16)';
                ctx.fillRect(left, Math.min(a.y, slY), right - left, Math.abs(slY - a.y));
                strokeLine(ctx, [{ x: left, y: a.y }, { x: right, y: a.y }], '#d4d4d8', false, 1.25);
                strokeLine(ctx, [{ x: left, y: tpY }, { x: right, y: tpY }], '#10b981', false, 1.25);
                strokeLine(ctx, [{ x: left, y: slY }, { x: right, y: slY }], '#f43f5e', false, 1.25);
                const ep = paint.priceAt(a.y);
                const tp = paint.priceAt(tpY);
                const sl = paint.priceAt(slY);
                if (Number.isFinite(ep) && Number.isFinite(tp) && Number.isFinite(sl)) {
                    const m = computePositionBoxMetrics(isLong ? 'long_position' : 'short_position', [
                        { t: 0, p: ep },
                        { t: 1, p: sl },
                        { t: 1, p: tp },
                    ]);
                    if (m) {
                        ctx.fillStyle = 'rgba(24, 24, 27, 0.9)';
                        ctx.fillRect(left + 4, a.y - 16, 94, 14);
                        ctx.fillStyle = '#e4e4e7';
                        ctx.font = chartFont(10);
                        ctx.fillText(`${isLong ? 'LONG' : 'SHORT'} ${m.formattedRR}`, left + 8, a.y - 5);
                    }
                }
                return;
            }
            case 'text': {
                ctx.fillStyle = stroke;
                ctx.font = chartFont(11);
                ctx.fillText(label || 'Note', pts[0].x + 4, pts[0].y - 4);
                return;
            }
        }
    if (label) {
        ctx.fillStyle = stroke;
        ctx.font = chartFont(10);
        ctx.fillText(label, pts[0].x + 4, Math.max(10, pts[0].y - 5));
    }
    priceLabel(paint, pts[0], stroke);
};
