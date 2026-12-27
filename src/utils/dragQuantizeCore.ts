/**
 * While a size is dragged it changes in steps of 8 px, so that chart and lists aren't laid out for every pixel. At the
 * end it gets the exact size.
 */

export const DEFAULT_DRAG_QUANTIZE_STEP_PX = 8;

export function quantizeDragDimension(
    rawPx: number,
    minPx: number,
    maxPx: number,
    dragging: boolean,
    stepPx = DEFAULT_DRAG_QUANTIZE_STEP_PX,
): number {
    const clamped = Math.min(maxPx, Math.max(minPx, Math.round(rawPx)));
    if (!dragging || stepPx <= 1) return clamped;
    const quantized = Math.round(clamped / stepPx) * stepPx;
    return Math.min(maxPx, Math.max(minPx, quantized));
}
