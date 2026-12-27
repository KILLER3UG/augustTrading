import type { IPrimitivePaneRenderer, IPrimitivePaneView, PrimitivePaneViewZOrder } from 'lightweight-charts';
import { handlePointsForDrawing } from '../drawingHitTest';
import type { ProjectedShape } from './projectedShape';

/** The round handles, in the top layer, which the snapshots sent to the model leave out. */
export class SelectionHandlesView implements IPrimitivePaneView, IPrimitivePaneRenderer {
    selected: ProjectedShape | null = null;
    hovered: ProjectedShape | null = null;

    zOrder(): PrimitivePaneViewZOrder {
        return 'top';
    }

    renderer(): IPrimitivePaneRenderer {
        return this;
    }

    draw(target: Parameters<IPrimitivePaneRenderer['draw']>[0]): void {
        target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hpr, verticalPixelRatio: vpr }) => {
            const fontScale = Math.max(1, (hpr + vpr) / 2);
            const paintHandles = (item: ProjectedShape | null, mode: 'hover' | 'selected'): void => {
                if (!item || item.pts.length === 0) return;
                const handles = handlePointsForDrawing(item.drawing, item.pts);
                // Hover shows them smaller and dimmer, with a soft ring.
                const r = (mode === 'selected' ? 4.5 : 3.5) * fontScale;
                for (const h of handles) {
                    const hx = h.x * hpr;
                    const hy = h.y * vpr;
                    if (mode === 'hover') {
                        ctx.beginPath();
                        ctx.arc(hx, hy, r + 2.5 * fontScale, 0, Math.PI * 2);
                        ctx.fillStyle = 'rgba(250, 250, 250, 0.10)';
                        ctx.fill();
                    }
                    ctx.beginPath();
                    ctx.arc(hx, hy, r, 0, Math.PI * 2);
                    ctx.fillStyle = '#191919';
                    ctx.fill();
                    ctx.lineWidth = Math.max(1.5, (mode === 'selected' ? 1.6 : 1.2) * fontScale);
                    ctx.strokeStyle = mode === 'selected' ? '#fafafa' : '#a1a1aa';
                    ctx.stroke();
                }
            };
            ctx.save();
            if (this.hovered && this.hovered !== this.selected) paintHandles(this.hovered, 'hover');
            paintHandles(this.selected, 'selected');
            ctx.restore();
        });
    }
}
