/** Where a chart opens: the newest bars at the default width; and which live bars it may take. */

interface TimeScale {
    width?: () => number;
    setVisibleLogicalRange?: (range: { from: number; to: number }) => void;
    subscribeSizeChange?: (handler: () => void) => void;
    unsubscribeSizeChange?: (handler: () => void) => void;
}

const BAR_PX = 6;
/** Empty bars at the edges, so the first and last time labels are not cut off. */
const LEFT_PAD = 5;
const RIGHT_PAD = 2;

/** Counted from the bars, never from the range on screen: the library applies a
 *  range on its next frame, so what it reports now is still the old view. */
export const recentBarsRange = (bars: number, widthPx: number): { from: number; to: number } => ({
    from: bars - Math.round(widthPx / BAR_PX) - LEFT_PAD,
    to: bars + RIGHT_PAD,
});

/** A chart loaded while hidden (August restarted on the Chat page) has no width,
 *  and a range set then squeezes every candle to the library's thinnest size for
 *  good. So it waits for the first real width.
 *  Returns a cleanup that drops the wait, for a load that gets replaced. */
export const openOnRecentBars = (scale: TimeScale | undefined, bars: () => number): (() => void) | undefined => {
    const open = (): boolean => {
        const width = scale?.width?.() ?? 0;
        if (width <= 0) return false;
        if (bars() > 0) scale?.setVisibleLogicalRange?.(recentBarsRange(bars(), width));
        return true;
    };
    if (open()) return undefined;
    const onSize = (): void => { if (open()) stop(); };
    const stop = (): void => {
        try { scale?.unsubscribeSizeChange?.(onSize); } catch { /* chart removed */ }
    };
    scale?.subscribeSizeChange?.(onSize);
    return stop;
};

/** A live bar goes on the chart only when the chart holds that same coin and
 *  timeframe's history, and never behind its last bar: the library throws on an
 *  older bar, which took the whole chart down when a 15m tick beat the 15m
 *  history onto a chart still showing 5m. */
export const takesLiveBar = (chartHolds: string, barView: string, lastTime: number | undefined, time: number): boolean =>
    chartHolds === barView && (lastTime === undefined || time >= lastTime);
