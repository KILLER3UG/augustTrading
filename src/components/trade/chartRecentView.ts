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

/** Worked out from the candles, because the chart applies a new view only in its next frame. */
export const recentBarsRange = (bars: number, widthPx: number): { from: number; to: number } => ({
    from: bars - Math.round(widthPx / BAR_PX) - LEFT_PAD,
    to: bars + RIGHT_PAD,
});

/**
 * A hidden chart has no width, and a view set then would make all candles tiny for good. So wait for a width. Returns
 * the function to stop waiting.
 */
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

/**
 * A live candle goes on the chart only when the chart has the same coin and timeframe, and never before its last
 * candle, or the chart library would crash.
 */
export const takesLiveBar = (chartHolds: string, barView: string, lastTime: number | undefined, time: number): boolean =>
    chartHolds === barView && (lastTime === undefined || time >= lastTime);
