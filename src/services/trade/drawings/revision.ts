import type { PriceScaleMode } from './projection';
import type { ChartDrawing } from './types';

/** A short mark that changes with the chart, so a model can ask for the chart only when it is new. */
export const computeChartRevision = (input: {
    symbol: string;
    interval: string;
    priceScaleMode: PriceScaleMode;
    lastClosedBarTime: number | null;
    visibleRange?: { priceLow: number; priceHigh: number; barsVisible: number } | null;
    activeStudies?: Record<string, number>;
    levels?: ReadonlyArray<{ label: string; price: number }>;
    drawings?: ReadonlyArray<ChartDrawing>;
}): string => {
    const canonical = JSON.stringify({
        s: input.symbol.toUpperCase(),
        tf: input.interval,
        sc: input.priceScaleMode,
        cb: input.lastClosedBarTime ?? 0,
        vr: input.visibleRange
            ? [
                Math.round(input.visibleRange.priceLow),
                Math.round(input.visibleRange.priceHigh),
                input.visibleRange.barsVisible,
            ]
            : null,
        st: input.activeStudies
            ? Object.keys(input.activeStudies).sort().map(k => [k, Math.round(input.activeStudies![k] * 100) / 100])
            : [],
        lv: (input.levels ?? []).map(l => [l.label, l.price]),
        dr: (input.drawings ?? []).map(d => [
            d.id,
            d.shortId ?? '',
            d.version ?? 1,
            d.origin ?? 'user',
            d.createdOnTf ?? '',
            d.kind,
            d.label ?? '',
            d.points.map(p => [Math.round(p.t), p.p]),
        ]),
    });
    // FNV-1a.
    let hash = 2166136261;
    for (let i = 0; i < canonical.length; i += 1) {
        hash ^= canonical.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return `rev-${(hash >>> 0).toString(16).padStart(8, '0')}`;
};
