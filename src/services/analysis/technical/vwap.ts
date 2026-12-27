/** Average price weighted by volume, with its bands. */
import { vwapWindowOf } from '../../trade/chartIndicators';
import { hasUsableTimes, utcDayIndex } from '../indicators/levels';
import type { Kline } from '../MarketDataService';
import { roundPrice } from './roundPrice';
import type { VWAPData } from './types';

/** All zeros when nothing traded. */
export const calculateVWAP = (klines: Kline[]): VWAPData => {
    const flat = (anchor: VWAPData['anchor']): VWAPData => ({
        vwap: 0,
        upperBand1: 0,
        upperBand2: 0,
        lowerBand1: 0,
        lowerBand2: 0,
        pricePosition: 'at_vwap',
        bias: 'neutral',
        anchor,
    });
    if (klines.length === 0) return flat('window');

    // A session VWAP starts again at UTC midnight. Without a midnight in the candles, use them all and say so.
    let windowBars = klines;
    let anchor: VWAPData['anchor'] = 'window';
    if (hasUsableTimes(klines)) {
        const lastDay = utcDayIndex(klines[klines.length - 1]);
        const sessionBars = klines.filter(k => utcDayIndex(k) === lastDay);
        if (sessionBars.length > 0 && sessionBars.length < klines.length) {
            windowBars = sessionBars;
            anchor = 'session';
        }
    }

    // The chart's own VWAP.
    const read = vwapWindowOf(windowBars);
    if (!read) return flat(anchor);
    const { vwap, sd: stdDev } = read;

    const upperBand1 = vwap + stdDev;
    const upperBand2 = vwap + 2 * stdDev;
    const lowerBand1 = vwap - stdDev;
    const lowerBand2 = vwap - 2 * stdDev;

    const currentPrice = klines[klines.length - 1].close;

    // The lower bands come before 'below_vwap', which would swallow them.
    let pricePosition: VWAPData['pricePosition'];
    if (currentPrice >= upperBand2) pricePosition = 'above_upper2';
    else if (currentPrice >= upperBand1) pricePosition = 'above_upper1';
    else if (currentPrice <= lowerBand2) pricePosition = 'below_lower2';
    else if (currentPrice <= lowerBand1) pricePosition = 'below_lower1';
    else if (currentPrice > vwap * 1.001) pricePosition = 'above_vwap';
    else if (currentPrice < vwap * 0.999) pricePosition = 'below_vwap';
    else pricePosition = 'at_vwap';

    const bias: 'bullish' | 'bearish' | 'neutral' =
        currentPrice > vwap * 1.01 ? 'bullish' :
            currentPrice < vwap * 0.99 ? 'bearish' : 'neutral';

    return {
        vwap: roundPrice(vwap),
        upperBand1: roundPrice(upperBand1),
        upperBand2: roundPrice(upperBand2),
        lowerBand1: roundPrice(lowerBand1),
        lowerBand2: roundPrice(lowerBand2),
        pricePosition,
        bias,
        anchor
    };
};
