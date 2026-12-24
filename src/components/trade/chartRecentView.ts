/** Where a chart opens: the newest bars at the default width. */

interface TimeScale {
    width?: () => number;
    setVisibleLogicalRange?: (range: { from: number; to: number }) => void;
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

export const showRecentBars = (scale: TimeScale | undefined, bars: number): void => {
    if (bars === 0) return;
    scale?.setVisibleLogicalRange?.(recentBarsRange(bars, scale.width?.() || 600));
};
