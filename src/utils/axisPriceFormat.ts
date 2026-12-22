import { fmtPrice } from './formatters';

/**
 * The price axis's step, from the coin's own price.
 *
 * lightweight-charts assumes a step of 0.01. A coin that trades inside a cent
 * then gets an axis with no labels at all, and one under a dollar gets labels
 * rounded past the move being read.
 */
export const axisPriceFormat = (price: number): { type: 'price'; precision: number; minMove: number } => {
    const precision = !(price > 0) || !Number.isFinite(price) || price >= 10 ? 2
        : price >= 1 ? 4
            // Four figures after the leading zeros.
            : Math.min(12, Math.ceil(-Math.log10(price)) + 3);
    return { type: 'price', precision, minMove: Number((10 ** -precision).toFixed(precision)) };
};

/** A price printed on the chart: never coarser than the axis beside it.
 *  `fmtPrice` stops at six decimals, where two different prices of a very cheap
 *  coin print the same. */
export const fmtChartPrice = (price: number): string => {
    const { precision } = axisPriceFormat(price);
    return precision > 6
        ? price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: precision })
        : fmtPrice(price);
};
