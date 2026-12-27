import type { IPrimitivePaneRenderer, IPrimitivePaneView, PrimitivePaneViewZOrder } from 'lightweight-charts';
import type { ChartDrawing } from '../../../services/trade/chartDrawings';
import { isPositionBoxKind } from '../../../services/trade/positionBoxMath';
import { classifyAiPlanLevelLabel } from '../../../services/trade/positionHandleCore';
import { createDrawingCanvas, type DrawingCanvas } from './drawingCanvas';
import { paintShape, shapeStyleOf, type PriceScale, type ShapeStyle } from './drawingShapes';
import { layoutHorizontalPills, paintHorizontalPill } from './horizontalPills';
import { fmtPriceCompact, type ProjectedShape } from './projectedShape';

export interface PlanOverlayOptions {
    /** Plain names on the model's plan lines. */
    guide: boolean;
    /** Color between entry and stop, and entry and target. */
    bands: boolean;
}

export interface DrawingScene extends PriceScale {
    shapes: ProjectedShape[];
    /** The drawing whose #D number is under the pointer in the chat. */
    spotlightId: string | null;
    planOverlay: PlanOverlayOptions;
}

export const EMPTY_SCENE: DrawingScene = {
    shapes: [],
    priceScaleMode: 'normal',
    priceAtCoord: () => null,
    priceToCoord: () => null,
    spotlightId: null,
    sizing: null,
    planOverlay: { guide: false, bands: false },
};

/** These kinds say it all in their own shape, or in a horizontal line's label. */
const hasNameAndPrice = (kind: ChartDrawing['kind']): boolean =>
    kind !== 'hline' && kind !== 'text' && kind !== 'fib' && kind !== 'price_range' && !isPositionBoxKind(kind);

const paintNameAndPrice = ({ drawTagChip }: DrawingCanvas, { drawing, pts }: ProjectedShape, { stroke, isAgent }: ShapeStyle): void => {
    const anchor = pts[0];
    const labelParts: string[] = [];
    if (isAgent) labelParts.push('AI');
    if (drawing.label) labelParts.push(drawing.label);
    if (labelParts.length > 0) {
        drawTagChip(
            anchor.x + 4,
            anchor.y - 17,
            labelParts.join(' · '),
            isAgent ? '#d4d4d8' : stroke,
            isAgent ? 'rgba(24, 24, 27, 0.88)' : 'rgba(9, 9, 11, 0.78)',
            isAgent,
        );
    }
    const dp = drawing.points[0]?.p;
    if (Number.isFinite(dp)) {
        drawTagChip(
            anchor.x + 2,
            anchor.y + 3,
            fmtPriceCompact(dp),
            stroke,
            'rgba(9, 9, 11, 0.65)',
            false,
        );
    }
};

/** Every drawing, in the chart's main layer, so snapshots include them. */
export class CommittedDrawingsView implements IPrimitivePaneView, IPrimitivePaneRenderer {
    scene: DrawingScene = EMPTY_SCENE;

    zOrder(): PrimitivePaneViewZOrder {
        return 'normal';
    }

    renderer(): IPrimitivePaneRenderer {
        return this;
    }

    draw(target: Parameters<IPrimitivePaneRenderer['draw']>[0]): void {
        if (this.scene.shapes.length === 0) return;
        target.useBitmapCoordinateSpace(scope => {
            const { shapes, planOverlay, spotlightId } = this.scene;
            const canvas = createDrawingCanvas(scope);
            const { ctx, fontScale } = canvas;
            if (planOverlay.bands) this.paintPlanBands(canvas);
            ctx.save();
            ctx.textAlign = 'left';
            ctx.textBaseline = 'alphabetic';
            ctx.beginPath();
            ctx.rect(0, 0, scope.bitmapSize.width, scope.bitmapSize.height);
            ctx.clip();
            const pills = layoutHorizontalPills(shapes, canvas.plotH, planOverlay.guide);
            for (const item of shapes) {
                if (item.pts.length === 0) continue;
                const isSpotlight = item.drawing.id === spotlightId;
                const style = shapeStyleOf(item, isSpotlight);
                if (isSpotlight) {
                    ctx.save();
                    ctx.shadowColor = 'rgba(250, 250, 250, 0.45)';
                    ctx.shadowBlur = 8 * fontScale;
                }
                paintShape(canvas, item, style, this.scene);
                const pill = item.drawing.kind === 'hline' ? pills.get(item.drawing.id) : undefined;
                if (pill) paintHorizontalPill(canvas, pill, item.pts[0]);
                else if (hasNameAndPrice(item.drawing.kind)) paintNameAndPrice(canvas, item, style);
                if (isSpotlight) ctx.restore();
            }
            ctx.restore();
        });
    }

    /** Red from entry to stop and green from entry to the first target, for the model's plan. */
    private paintPlanBands({ ctx, plotW, sx, sy }: DrawingCanvas): void {
        const yOf = (kind: string): number | null => {
            const hit = this.scene.shapes.find(it => it.origin === 'agent' && it.drawing.kind === 'hline'
                && classifyAiPlanLevelLabel(it.drawing.label) === kind && it.pts.length > 0);
            return hit ? hit.pts[0].y : null;
        };
        const entryY = yOf('entry');
        const band = (to: number | null, fill: string): void => {
            if (entryY === null || to === null) return;
            ctx.fillStyle = fill;
            ctx.fillRect(0, sy(Math.min(entryY, to)), sx(plotW), sy(Math.abs(to - entryY)));
        };
        band(yOf('sl'), 'rgba(244, 63, 94, 0.07)');
        band(yOf('tp1'), 'rgba(16, 185, 129, 0.07)');
    }
}
