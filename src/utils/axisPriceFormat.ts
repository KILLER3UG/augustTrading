import { fmtPrice, priceDecimals } from './formatters';

/**
 * The price axis's step, from the coin's own price.
 *
 * lightweight-charts assumes a step of 0.01. A coin that trades inside a cent
 * then gets an axis with no labels at all, and one under a dollar gets labels
 * rounded past the move being read.
 */
export const axisPriceFormat = (price: number): { type: 'price'; precision: number; minMove: number } => {
    const precision = priceDecimals(Math.max(0, price));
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
