import type { ChartDrawing } from '../../../services/trade/chartDrawings';
import type { ScreenXY } from '../drawingHitTest';

/** A drawing with its points already placed on screen. */
export interface ProjectedShape {
    drawing: ChartDrawing;
    origin: 'user' | 'agent';
    pts: ScreenXY[];
    isSelected: boolean;
    isHovered: boolean;
}

export const fmtPriceCompact = (p: number): string => {
    if (!Number.isFinite(p)) return '—';
    if (Math.abs(p) >= 1000) return p.toFixed(1);
    if (Math.abs(p) >= 1) return p.toFixed(2);
    return p.toFixed(5);
};
