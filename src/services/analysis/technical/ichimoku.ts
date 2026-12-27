/** The Ichimoku cloud. */
import type { Kline } from '../MarketDataService';
import { roundPrice } from './roundPrice';
import type { IchimokuData } from './types';

/** Needs 52 bars. With fewer, every line sits at the price. */
export const calculateIchimoku = (klines: Kline[]): IchimokuData => {
    const getHighLowAvg = (slice: Kline[]) => {
        const high = Math.max(...slice.map(k => k.high));
        const low = Math.min(...slice.map(k => k.low));
        return (high + low) / 2;
    };

    const len = klines.length;
    if (len < 52) {
        const price = klines[len - 1]?.close || 0;
        return {
            tenkanSen: price,
            kijunSen: price,
            senkouSpanA: price,
            senkouSpanB: price,
            chikouSpan: price,
            cloudTop: price,
            cloudBottom: price,
            cloudColor: 'neutral',
            priceVsCloud: 'inside',
            tkCross: 'none',
            signal: 'neutral'
        };
    }

    const tenkanSen = getHighLowAvg(klines.slice(-9));

    const kijunSen = getHighLowAvg(klines.slice(-26));

    // These two are drawn 26 bars ahead.
    const senkouSpanA = (tenkanSen + kijunSen) / 2;
    const senkouSpanB = getHighLowAvg(klines.slice(-52));

    // Drawn 26 bars back.
    const chikouSpan = klines[len - 1].close;

    // The cloud under today's price was formed 26 bars ago. The newest spans show the future cloud, not this one.
    const DISPLACEMENT = 26;
    const histEnd = len - DISPLACEMENT; // exclusive end of the historical window
    const tenkanThen = getHighLowAvg(klines.slice(Math.max(0, histEnd - 9), histEnd));
    const kijunThen = getHighLowAvg(klines.slice(Math.max(0, histEnd - 26), histEnd));
    const senkouSpanAThen = (tenkanThen + kijunThen) / 2;
    const senkouSpanBThen = getHighLowAvg(klines.slice(Math.max(0, histEnd - 52), histEnd));

    const cloudTop = Math.max(senkouSpanAThen, senkouSpanBThen);
    const cloudBottom = Math.min(senkouSpanAThen, senkouSpanBThen);

    const cloudColor: 'bullish' | 'bearish' = senkouSpanAThen > senkouSpanBThen ? 'bullish' : 'bearish';

    const currentPrice = klines[len - 1].close;
    const priceVsCloud: 'above' | 'inside' | 'below' =
        currentPrice > cloudTop ? 'above' :
            currentPrice < cloudBottom ? 'below' : 'inside';

    const prevTenkan = len >= 10 ? getHighLowAvg(klines.slice(-10, -1)) : tenkanSen;
    const prevKijun = len >= 27 ? getHighLowAvg(klines.slice(-27, -1)) : kijunSen;

    let tkCross: 'bullish' | 'bearish' | 'none' = 'none';
    if (tenkanSen > kijunSen && prevTenkan <= prevKijun) tkCross = 'bullish';
    else if (tenkanSen < kijunSen && prevTenkan >= prevKijun) tkCross = 'bearish';

    let signal: IchimokuData['signal'] = 'neutral';
    let bullishPoints = 0;
    let bearishPoints = 0;

    if (priceVsCloud === 'above') bullishPoints += 2;
    if (priceVsCloud === 'below') bearishPoints += 2;
    if (cloudColor === 'bullish') bullishPoints += 1;
    if (cloudColor === 'bearish') bearishPoints += 1;
    if (tenkanSen > kijunSen) bullishPoints += 1;
    if (tenkanSen < kijunSen) bearishPoints += 1;
    if (tkCross === 'bullish') bullishPoints += 1;
    if (tkCross === 'bearish') bearishPoints += 1;

    if (bullishPoints >= 4) signal = 'strong_bullish';
    else if (bullishPoints >= 3) signal = 'bullish';
    else if (bearishPoints >= 4) signal = 'strong_bearish';
    else if (bearishPoints >= 3) signal = 'bearish';

    return {
        tenkanSen: roundPrice(tenkanSen),
        kijunSen: roundPrice(kijunSen),
        senkouSpanA: roundPrice(senkouSpanA),
        senkouSpanB: roundPrice(senkouSpanB),
        chikouSpan: roundPrice(chikouSpan),
        cloudTop: roundPrice(cloudTop),
        cloudBottom: roundPrice(cloudBottom),
        cloudColor,
        priceVsCloud,
        tkCross,
        signal
    };
};
