/** Where a new long or short box goes. */

import type { DrawKind, DrawPoint } from '../../../services/trade/chartDrawings';
import { seedPositionBoxPoints } from '../../../services/trade/positionBoxMath';

interface PlacementInput {
    kind: Extract<DrawKind, 'long_position' | 'short_position'>;
    entry: DrawPoint;
    /** Where the trader dragged to. Null for a click. */
    dragTo: DrawPoint | null;
    atr: number | null;
    barSeconds: number;
}

/** Entry, stop and target. A click sizes the box from the ATR. A drag sets the target, and puts the stop
 *  half as far on the other side. */
export const positionBoxPoints = ({ kind, entry, dragTo, atr, barSeconds }: PlacementInput): DrawPoint[] => {
    if (!dragTo) {
        const risk = atr && atr > 0 ? atr : Math.max(Math.abs(entry.p) * 0.008, 1e-6);
        return seedPositionBoxPoints(kind, entry, entry.t + barSeconds * 16, risk);
    }
    const right = Math.max(dragTo.t, entry.t + barSeconds * 4);
    const dragged = Math.abs(dragTo.p - entry.p);
    const target = dragged > 0 ? dragged : (atr && atr > 0 ? atr * 2 : entry.p * 0.012);
    const stop = target * 0.5;
    const isLong = kind === 'long_position';
    return [
        entry,
        { t: right, p: isLong ? Math.max(1e-8, entry.p - stop) : entry.p + stop },
        { t: right, p: isLong ? entry.p + target : Math.max(1e-8, entry.p - target) },
    ];
};
