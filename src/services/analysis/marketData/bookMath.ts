/** Sums over an order book: the fair price between bid and ask, and what a market order would cost. */
import type { BookLevel } from './types';

/** The price between bid and ask, weighted by size: more waiting to buy pulls it toward the ask. */
export const computeMicroprice = (
    bestBid: number, bestAsk: number, bidQty: number, askQty: number,
): number | null => {
    if (![bestBid, bestAsk, bidQty, askQty].every(Number.isFinite) || bidQty < 0 || askQty < 0) return null;
    const total = bidQty + askQty;
    return total > 0 ? (bestBid * askQty + bestAsk * bidQty) / total : null;
};

export interface BookSlippageEstimate {
    side: 'buy' | 'sell';
    notionalUsd: number;
    available: boolean;
    reason?: string;
    /** Halfway between the best bid and ask. */
    referencePrice: number | null;
    referenceSource: 'mid' | 'unavailable';
    /** Average price of the whole fill. */
    vwapFillPrice: number | null;
    /** In hundredths of a percent. A buy above the middle is positive, a sell below it negative. */
    slippageVsMidBps: number | null;
    /** What the size alone costs against the best price, never negative, in hundredths of a percent. */
    impactVsTopBps: number | null;
    worstFillPrice: number | null;
    levelsConsumed: number;
    baseQuantity: number;
    notionalFilledUsd: number;
    /** What the book could not fill. */
    remainingUsd: number;
}

const roundTo = (value: number, scale: number): number => Math.round(value * scale) / scale;

/** Fills a market order of `notionalUsd` level by level and reports what it would cost. */
export const estimateBookSlippage = (
    bids: ReadonlyArray<BookLevel>, asks: ReadonlyArray<BookLevel>, side: 'buy' | 'sell', notionalUsd: number,
): BookSlippageEstimate => {
    const refuse = (reason: string): BookSlippageEstimate => ({
        side,
        notionalUsd,
        available: false,
        referencePrice: null,
        referenceSource: 'unavailable',
        vwapFillPrice: null,
        slippageVsMidBps: null,
        impactVsTopBps: null,
        worstFillPrice: null,
        levelsConsumed: 0,
        baseQuantity: 0,
        notionalFilledUsd: 0,
        remainingUsd: notionalUsd,
        reason,
    });
    if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) {
        return refuse('notionalUsd must be a positive finite USD amount');
    }
    const [levels, opposite] = side === 'buy' ? [asks, bids] : [bids, asks];
    const best = levels[0]?.price ?? 0;
    if (!(best > 0)) return refuse('order book ladder is empty — no depth to walk');

    // Measured from the middle, so the half of the spread an order pays by crossing is counted too.
    const bestOpposite = opposite[0]?.price ?? 0;
    const mid = bestOpposite > 0 ? (best + bestOpposite) / 2 : best;

    let remaining = notionalUsd;
    let cost = 0;
    let quantity = 0;
    let used = 0;
    let worst = best;
    for (const level of levels) {
        if (remaining <= 0) break;
        const take = Math.min(level.price * level.qty, remaining);
        cost += take;
        quantity += take / level.price;
        remaining -= take;
        used += 1;
        worst = level.price;
    }

    const missing = Math.max(0, remaining);
    const filled = notionalUsd - missing;
    const average = quantity > 0 ? cost / quantity : null;
    const bpsFrom = (price: number): number | null =>
        (average === null ? null : ((average - price) / price) * 10_000);
    const vsMid = bpsFrom(mid);
    const vsBest = bpsFrom(best);
    return {
        side,
        notionalUsd,
        available: remaining <= 0,
        ...(remaining > 0 ? {
            reason: `book depth insufficient: the top ${levels.length} level(s) carry $${Math.round(filled)} of the requested $${Math.round(notionalUsd)} — refusing to quote a fill that does not exist`,
        } : {}),
        referencePrice: mid,
        referenceSource: 'mid',
        vwapFillPrice: average === null ? null : roundTo(average, 1e8),
        slippageVsMidBps: vsMid === null ? null : roundTo(vsMid, 100),
        impactVsTopBps: vsBest === null ? null : roundTo(Math.abs(vsBest), 100),
        worstFillPrice: worst,
        levelsConsumed: used,
        baseQuantity: Number(quantity.toPrecision(8)),
        notionalFilledUsd: roundTo(filled, 100),
        remainingUsd: roundTo(missing, 100),
    };
};
