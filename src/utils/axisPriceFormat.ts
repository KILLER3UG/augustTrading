import { fmtPrice, priceDecimals } from './formatters';

/** The steps of the price axis for this price. The chart's default of 0.01 is too coarse for cheap coins. */
export const axisPriceFormat = (price: number): { type: 'price'; precision: number; minMove: number } => {
    const precision = priceDecimals(Math.max(0, price));
    return { type: 'price', precision, minMove: Number((10 ** -precision).toFixed(precision)) };
};

/** A price on the chart, at least as exact as the axis. `fmtPrice` has only six decimals, too few for very cheap coins. */
export const fmtChartPrice = (price: number): string => {
    const { precision } = axisPriceFormat(price);
    return precision > 6
        ? price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: precision })
        : fmtPrice(price);
};
