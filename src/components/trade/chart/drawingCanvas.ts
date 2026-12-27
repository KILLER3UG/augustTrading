/** Drawing in CSS pixels on the chart's own canvas, which counts in device pixels. */

import type { CanvasRenderingTarget2D } from 'fancy-canvas';
import { chartFont } from '../../../utils/themeColors';
import type { ScreenXY } from '../drawingHitTest';

type BitmapScope = Parameters<Parameters<CanvasRenderingTarget2D['useBitmapCoordinateSpace']>[0]>[0];

export interface DrawingCanvas {
    ctx: CanvasRenderingContext2D;
    plotW: number;
    plotH: number;
    /** Vertical device pixels for each CSS pixel. */
    vpr: number;
    sx: (x: number) => number;
    sy: (y: number) => number;
    fontScale: number;
    strokePolyline: (pts: ReadonlyArray<ScreenXY>, stroke: string, lineW: number, dash: number[]) => void;
    /** A small label with its top left corner at `x`, `y`, kept inside the plot. */
    drawTagChip: (x: number, y: number, text: string, fg: string, bg: string, dashedBorder?: boolean) => void;
}

export const createDrawingCanvas = ({
    context: ctx, bitmapSize, mediaSize, horizontalPixelRatio: hpr, verticalPixelRatio: vpr,
}: BitmapScope): DrawingCanvas => {
    const sx = (x: number): number => x * hpr;
    const sy = (y: number): number => y * vpr;
    const fontScale = Math.max(1, (hpr + vpr) / 2);

    const strokePolyline = (
        pts: ReadonlyArray<ScreenXY>,
        stroke: string,
        lineW: number,
        dash: number[],
    ): void => {
        if (pts.length < 2) return;
        ctx.strokeStyle = stroke;
        ctx.lineWidth = Math.max(1, lineW * fontScale);
        ctx.setLineDash(dash.map(d => d * fontScale));
        ctx.beginPath();
        ctx.moveTo(sx(pts[0].x), sy(pts[0].y));
        for (let i = 1; i < pts.length; i += 1) {
            ctx.lineTo(sx(pts[i].x), sy(pts[i].y));
        }
        ctx.stroke();
        ctx.setLineDash([]);
    };

    const drawTagChip = (
        x: number,
        y: number,
        text: string,
        fg: string,
        bg: string,
        dashedBorder = false,
    ): void => {
        ctx.font = chartFont(Math.round(9.5 * fontScale), 600);
        const padX = 4 * fontScale;
        const h = 14 * fontScale;
        const w = Math.ceil(ctx.measureText(text).width) + padX * 2;
        const bx = Math.max(2 * hpr, Math.min(bitmapSize.width - w - 2 * hpr, sx(x)));
        const by = Math.max(2 * vpr, Math.min(bitmapSize.height - h - 2 * vpr, sy(y)));
        ctx.fillStyle = bg;
        ctx.fillRect(bx, by, w, h);
        ctx.strokeStyle = dashedBorder ? 'rgba(161, 161, 170, 0.5)' : 'rgba(255, 255, 255, 0.10)';
        ctx.lineWidth = Math.max(1, 0.9 * fontScale);
        if (dashedBorder) {
            ctx.setLineDash([2.5 * fontScale, 2 * fontScale]);
        }
        ctx.strokeRect(bx + 0.5, by + 0.5, w - 1, h - 1);
        if (dashedBorder) {
            ctx.setLineDash([]);
        }
        ctx.fillStyle = fg;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, bx + padX, by + h / 2 + 0.5);
        ctx.textBaseline = 'alphabetic';
    };

    return { ctx, plotW: mediaSize.width, plotH: mediaSize.height, vpr, sx, sy, fontScale, strokePolyline, drawTagChip };
};
