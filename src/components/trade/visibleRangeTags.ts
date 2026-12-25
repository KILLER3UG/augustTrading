/**
 * visibleRangeTags — where the chart's highest and lowest visible prices are
 * labelled (OKX's "76,216.8" tags). The chart paints them on the overlay canvas,
 * above everything the series draws, so whatever else puts text on the candles
 * asks here which space is already spoken for.
 */
export interface Rect { x: number; y: number; w: number; h: number }
export interface VisibleRangeTag { kind: 'high' | 'low'; label: string; barX: number; flip: boolean; rect: Rect }

export const rectsOverlap = (a: Rect, b: Rect): boolean =>
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

export const visibleRangeTags = (view: {
    range: { from: number; to: number } | null;
    barAt: (index: number) => { high: number; low: number } | null | undefined;
    xOf: (index: number) => number | null;
    yOf: (price: number) => number | null;
    format: (price: number) => string;
    textWidth: (label: string) => number;
}): VisibleRangeTag[] => {
    if (!view.range) return [];
    let hi: { i: number; price: number } | null = null;
    let lo: { i: number; price: number } | null = null;
    for (let i = Math.max(0, Math.floor(view.range.from)); i <= Math.ceil(view.range.to); i += 1) {
        const bar = view.barAt(i);
        if (!bar) continue;
        if (!hi || bar.high > hi.price) hi = { i, price: bar.high };
        if (!lo || bar.low < lo.price) lo = { i, price: bar.low };
    }
    const tag = (at: { i: number; price: number } | null, kind: 'high' | 'low'): VisibleRangeTag[] => {
        const barX = at && view.xOf(at.i);
        const y = at && view.yOf(at.price);
        if (!at || barX === null || y === null) return [];
        const label = view.format(at.price);
        const w = view.textWidth(label) + 16;
        // Beside the pane's left edge the label moves to the bar's right:
        // clipped, 44,413.90 reads as another price.
        const flip = barX - w - 6 < 0;
        return [{ kind, label, barX, flip, rect: { x: flip ? barX + 6 : barX - w - 6, y: kind === 'high' ? y - 17 : y + 3, w, h: 14 } }];
    };
    return [...tag(hi, 'high'), ...tag(lo, 'low')];
};
