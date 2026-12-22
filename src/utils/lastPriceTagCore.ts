/**
 * lastPriceTagCore — the state step behind the chart's last-price tag.
 *
 * Pure, so the rule can be tested without a canvas: the tag is redrawn when
 * anything it SHOWS changed (price, height, colour, the bar its countdown
 * runs on), and it is dropped rather than left behind when the chart cannot
 * place the price. The previous state is returned by identity when nothing
 * changed, so a pan within a pixel never re-renders the chart.
 */

export interface LastPriceTag {
    y: number;
    price: number;
    up: boolean;
    barTime: number;
}

export interface LastPriceBar {
    time: number;
    open: number;
    close: number;
}

export const nextLastPriceTag = (
    prev: LastPriceTag | null,
    bar: LastPriceBar | undefined,
    y: number | null | undefined,
): LastPriceTag | null => {
    if (!bar || y === null || y === undefined || !Number.isFinite(y)) return null;
    const up = bar.close >= bar.open;
    if (prev && Math.abs(prev.y - y) < 1 && prev.price === bar.close && prev.up === up && prev.barTime === bar.time) return prev;
    return { y, price: bar.close, up, barTime: bar.time };
};
