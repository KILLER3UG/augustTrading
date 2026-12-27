/**
 * When the price label on the chart must be drawn again: when its price, height, colour or candle changed. It goes away
 * when the chart can't place it. Without a change the same object is returned, so nothing is drawn.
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
