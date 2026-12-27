/** The labels on horizontal lines, laid out together so that close levels do not cover each other. */

import { resolveHorizontalLabelOffsets } from '../../../services/trade/chartGeometry';
import { guideLabelFor } from '../../../services/trade/positionHandleCore';
import type { ScreenXY } from '../drawingHitTest';
import type { DrawingCanvas } from './drawingCanvas';
import { fmtPriceCompact, type ProjectedShape } from './projectedShape';

/** In CSS pixels. A label sits `HLINE_PILL_OFFSET` above its line when there is room. */
const HLINE_PILL_HEIGHT = 14;
const HLINE_PILL_GAP = 3;
const HLINE_PILL_OFFSET = 17;

interface HlinePill {
    text: string;
    fg: string;
    bg: string;
    dashed: boolean;
    /** The price line. */
    anchorY: number;
    /** The top of the label. */
    labelY: number;
}

/** `guide` adds a plain name to the model's plan lines. */
export const layoutHorizontalPills = (shapes: readonly ProjectedShape[], plotH: number, guide: boolean): Map<string, HlinePill> => {
    const pills = new Map<string, HlinePill>();
    const draft = new Map<string, Omit<HlinePill, 'labelY'>>();
    for (const item of shapes) {
        const { drawing, origin, pts } = item;
        if (drawing.kind !== 'hline' || pts.length === 0) continue;
        const isAgent = origin === 'agent';
        const price = drawing.points[0]?.p;
        const head: string[] = [];
        if (isAgent) head.push('AI');
        if (drawing.label) head.push(drawing.label);
        const plainName = isAgent && guide ? guideLabelFor(drawing.label) : null;
        if (plainName) head.push(plainName);
        const priceText = Number.isFinite(price) ? fmtPriceCompact(price as number) : '';
        const text = [head.join(' · '), priceText].filter(Boolean).join(' ');
        if (!text) continue;
        const anchor = pts[0];
        draft.set(drawing.id, {
            text,
            fg: isAgent ? '#d4d4d8' : (drawing.color || '#f4f4f5'),
            bg: isAgent ? 'rgba(24, 24, 27, 0.88)' : 'rgba(9, 9, 11, 0.78)',
            dashed: isAgent || drawing.dash === true,
            anchorY: anchor.y,
        });
    }
    const placements = resolveHorizontalLabelOffsets(
        [...draft.entries()].map(([id, pill]) => ({ id, anchorY: pill.anchorY - HLINE_PILL_OFFSET })),
        {
            pillHeight: HLINE_PILL_HEIGHT,
            minGap: HLINE_PILL_GAP,
            minY: 38,
            maxY: Math.max(38, plotH - 2),
        },
    );
    for (const placement of placements) {
        const pill = draft.get(placement.id);
        if (pill) pills.set(placement.id, { ...pill, labelY: placement.labelY });
    }
    return pills;
};

/** The label, with a thin line back to its price when it had to move. */
export const paintHorizontalPill = ({ ctx, sx, sy, fontScale, drawTagChip }: DrawingCanvas, pill: HlinePill, anchor: ScreenXY): void => {
    const moved = pill.labelY - (pill.anchorY - HLINE_PILL_OFFSET);
    if (Math.abs(moved) > 1) {
        const cx = sx(anchor.x + 7);
        const nearEdge = moved > 0 ? pill.labelY : pill.labelY + HLINE_PILL_HEIGHT;
        ctx.strokeStyle = 'rgba(161, 161, 170, 0.45)';
        ctx.lineWidth = Math.max(1, 0.9 * fontScale);
        ctx.beginPath();
        ctx.moveTo(cx, sy(nearEdge));
        ctx.lineTo(cx, sy(pill.anchorY));
        ctx.stroke();
    }
    drawTagChip(anchor.x + 4, pill.labelY, pill.text, pill.fg, pill.bg, pill.dashed);
};
