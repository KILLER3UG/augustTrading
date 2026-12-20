/**
 * dragQuantizeCore — live split-pane drag dimension quantization
 * ported from OpenCode's `features/panels/src/width.rs` (`quantize_drag_w`).
 *
 * Quantizes live drag widths/heights to `stepPx` (default 8px) buckets while
 * dragging so heavy children (`lightweight-charts` canvas, `Virtuoso` list)
 * avoid 60Hz layout thrashing, while snapping cleanly to the exact clamped
 * pixel width on release.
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
