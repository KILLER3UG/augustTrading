/**
 * selectionQuoteCore — pure geometry & formatting for the floating
 * Quote-to-Reply bar over a settled transcript text selection (ported from
 * OpenCode's `features/annotations/src/quote/bar.rs`).
 */

export const QUOTE_SHORT_LINES = 3;
export const QUOTE_GAP_PX = 8;
export const QUOTE_MAX_CHARS = 600;

export interface RectBox {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
}

export interface QuotePlacementInput {
    readonly selectionRects: readonly RectBox[];
    readonly viewport: RectBox;
    readonly toolbarSize: { readonly width: number; readonly height: number };
    readonly backward?: boolean;
}

export interface QuotePlacement {
    readonly x: number;
    readonly y: number;
    readonly side: 'above' | 'below';
}

/**
 * Place the floating Quote button centered over visible selection lines:
 * above a short (<= 3.5 lines) or backward selection, else below, clamped
 * inside `viewport` with `QUOTE_GAP_PX` margin.
 */
export function placeQuoteToolbar(input: QuotePlacementInput): QuotePlacement | null {
    const { selectionRects, viewport, toolbarSize, backward = false } = input;
    if (selectionRects.length === 0) return null;

    const vTop = viewport.top;
    const vBottom = viewport.top + viewport.height;
    const vLeft = viewport.left;
    const vRight = viewport.left + viewport.width;

    const first = selectionRects[0];
    const last = selectionRects[selectionRects.length - 1];
    const selTop = first.top;
    const selBottom = last.top + last.height;

    const visible = selectionRects.filter(
        r => r.top + r.height > Math.max(vTop, selTop) && r.top < Math.min(vBottom, selBottom),
    );
    if (visible.length === 0) return null;

    let minLeft = Infinity;
    let maxRight = -Infinity;
    for (const r of visible) {
        if (r.left < minLeft) minLeft = r.left;
        if (r.left + r.width > maxRight) maxRight = r.left + r.width;
    }

    const lineH = Math.max(12, first.height || 18);
    const short = selBottom - selTop < lineH * (QUOTE_SHORT_LINES + 0.5);

    const w = toolbarSize.width;
    const h = toolbarSize.height;
    const aboveY = selTop - h - QUOTE_GAP_PX;
    const belowY = selBottom + QUOTE_GAP_PX;
    const fitsAbove = aboveY >= vTop + QUOTE_GAP_PX && selTop <= vBottom;
    const fitsBelow = belowY + h <= vBottom - QUOTE_GAP_PX && selBottom >= vTop;

    let y: number;
    let side: 'above' | 'below';
    if (short || backward) {
        if (fitsAbove) { y = aboveY; side = 'above'; }
        else if (fitsBelow) { y = belowY; side = 'below'; }
        else { y = Math.max(vTop + QUOTE_GAP_PX, vBottom - h - QUOTE_GAP_PX); side = 'below'; }
    } else if (fitsBelow) {
        y = belowY; side = 'below';
    } else if (fitsAbove) {
        y = aboveY; side = 'above';
    } else {
        y = Math.max(vTop + QUOTE_GAP_PX, vBottom - h - QUOTE_GAP_PX); side = 'below';
    }

    const idealX = (minLeft + maxRight - w) / 2;
    const minX = vLeft + QUOTE_GAP_PX;
    const maxX = Math.max(minX, vRight - w - QUOTE_GAP_PX);
    const x = Math.min(maxX, Math.max(minX, idealX));

    return { x: Math.round(x), y: Math.round(y), side };
}

/** Format a selected passage into a clean Markdown blockquote prefix for the composer. */
export function formatQuotedSelection(rawSelection: string, existingDraft = ''): string {
    const cleaned = rawSelection.replace(/\r\n/g, '\n').trim();
    if (!cleaned) return existingDraft;
    const clipped = cleaned.length > QUOTE_MAX_CHARS
        ? `${cleaned.slice(0, QUOTE_MAX_CHARS).trimEnd()}…`
        : cleaned;
    const quoted = clipped
        .split('\n')
        .map(line => `> ${line}`)
        .join('\n');
    const tail = existingDraft.trim();
    return tail ? `${quoted}\n\n${tail}` : `${quoted}\n\n`;
}
