/**
 * Labels of horizontal lines. Two close prices would put their labels on top of each other, so each gets its own place
 * and stays linked to its line. All sizes are CSS pixels. The same input always gives the same places.
 */

export interface HorizontalLabelRequest {
    /** The drawing's id. */
    id: string;
    /** Where the label would like to be. `labelY` is where it ends up. */
    anchorY: number;
}

export interface HorizontalLabelPlacement {
    id: string;
    /** The same as in the request. */
    anchorY: number;
    /** The top edge of the label. */
    labelY: number;
    /** `labelY - anchorY`. When it isn't 0, a thin line must link the label to its price. */
    offsetY: number;
}

export interface HorizontalLabelLayout {
    pillHeight: number;
    minGap: number;
    /** Top and bottom of the area for labels. */
    minY: number;
    maxY: number;
}

/**
 * Moves labels apart that overlap, in order of price. Later ones move down; if the stack runs off the bottom, it moves
 * up. If there isn't room for all, they are spread evenly.
 */
export const resolveHorizontalLabelOffsets = (
    labels: ReadonlyArray<HorizontalLabelRequest>,
    layout: HorizontalLabelLayout,
): HorizontalLabelPlacement[] => {
    const pillHeight = Number.isFinite(layout.pillHeight) ? Math.max(0, layout.pillHeight) : 0;
    const minGap = Number.isFinite(layout.minGap) ? Math.max(0, layout.minGap) : 0;
    const minY = Number.isFinite(layout.minY) ? layout.minY : 0;
    const maxY = Number.isFinite(layout.maxY) ? Math.max(minY, layout.maxY) : minY;
    const step = pillHeight + minGap;

    const items = labels
        .map((label, index) => ({ ...label, index }))
        .filter(item => Number.isFinite(item.anchorY))
        .sort((a, b) => (a.anchorY - b.anchorY) || (a.index - b.index));
    if (items.length === 0) return [];

    const top = minY;
    const bottom = Math.max(minY, maxY - pillHeight);
    const needed = (items.length - 1) * step + pillHeight;
    const resolved: number[] = new Array(items.length);

    if (items.length === 1 || needed <= (maxY - minY)) {
        // Down: never above its own place, never too close to the one before.
        resolved[0] = Math.min(bottom, Math.max(top, items[0].anchorY));
        for (let i = 1; i < items.length; i += 1) {
            resolved[i] = Math.max(items[i].anchorY, resolved[i - 1] + step);
        }
        // Up: the last one comes back inside and pushes the others.
        if (resolved[items.length - 1] > bottom) {
            resolved[items.length - 1] = bottom;
            for (let i = items.length - 2; i >= 0; i -= 1) {
                resolved[i] = Math.min(resolved[i], resolved[i + 1] - step);
            }
        }
        // Down again, when that pushed the first one out.
        if (resolved[0] < top) {
            resolved[0] = top;
            for (let i = 1; i < items.length; i += 1) {
                resolved[i] = Math.max(resolved[i], resolved[i - 1] + step);
            }
        }
    } else {
        const span = bottom - top;
        for (let i = 0; i < items.length; i += 1) {
            resolved[i] = top + (span * i) / (items.length - 1);
        }
    }

    return items.map((item, i) => ({
        id: item.id,
        anchorY: item.anchorY,
        labelY: resolved[i],
        offsetY: resolved[i] - item.anchorY,
    }));
};
