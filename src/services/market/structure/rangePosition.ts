/** Where the price sits in its recent range: high up is "premium", low down is "discount". */

import type { Kline } from '../../../types';
import { closedCandles, highest, lowest, usd } from './candles';

const LOOKBACK = 60;

export interface PremiumDiscount {
    rangeHigh: number;
    rangeLow: number;
    equilibrium: number;
    zone: 'premium' | 'discount' | 'equilibrium';
    /** 0 is the low of the range, 100 the high. Outside of it when the price has left the range. */
    positionPct: number;
}

/** Without `currentPrice` the last closed candle counts. Null without a range. */
export const computePremiumDiscount = (
    klines: Kline[], lookback = LOOKBACK, currentPrice?: number,
): PremiumDiscount | null => {
    const ks = closedCandles(klines, lookback);
    if (ks.length < 10) return null;
    const rangeHigh = highest(ks);
    const rangeLow = lowest(ks);
    const range = rangeHigh - rangeLow;
    if (range <= 0) return null;
    const isUsable = currentPrice !== undefined && Number.isFinite(currentPrice) && currentPrice > 0;
    const price = isUsable ? currentPrice : ks[ks.length - 1].close;
    const positionPct = ((price - rangeLow) / range) * 100;
    return {
        rangeHigh,
        rangeLow,
        equilibrium: (rangeHigh + rangeLow) / 2,
        zone: positionPct > 60 ? 'premium' : positionPct < 40 ? 'discount' : 'equilibrium',
        positionPct,
    };
};

export const describeRange = (pd: PremiumDiscount): string =>
    `Dealing range ${usd(pd.rangeLow)}–${usd(pd.rangeHigh)} · price ${pd.positionPct.toFixed(0)}% up the range — ${pd.zone.toUpperCase()} (rule: don't buy premium / sell discount against bias)`;

export interface MtfPremiumDiscount {
    /** Only timeframes with a measurable range. */
    rows: Array<{ timeframe: string; pd: PremiumDiscount }>;
    premium: string[];
    discount: string[];
    equilibrium: string[];
    /** Timeframes whose range the price has left. */
    outside: string[];
    consensus: 'all-premium' | 'all-discount' | 'mixed' | 'none';
    /** Mean position over the timeframes. Null when none could be measured. */
    averagePositionPct: number | null;
}

/**
 * The range position on every timeframe at once: a low price on 15m inside a high one on 1d is a different trade than
 * low on both.
 */
export const premiumDiscountAcross = (
    entries: { timeframe: string; klines: Kline[] }[],
    { lookback, currentPrice }: { lookback?: number; currentPrice?: number } = {},
): MtfPremiumDiscount => {
    const rows = entries.flatMap(({ timeframe, klines }) => {
        const pd = computePremiumDiscount(klines, lookback, currentPrice);
        return pd ? [{ timeframe, pd }] : [];
    });
    const timeframesWhere = (test: (pd: PremiumDiscount) => boolean): string[] =>
        rows.filter(r => test(r.pd)).map(r => r.timeframe);
    const premium = timeframesWhere(pd => pd.zone === 'premium');
    const discount = timeframesWhere(pd => pd.zone === 'discount');
    const consensus = rows.length === 0 ? 'none'
        : premium.length === rows.length ? 'all-premium'
            : discount.length === rows.length ? 'all-discount' : 'mixed';
    return {
        rows,
        premium,
        discount,
        equilibrium: timeframesWhere(pd => pd.zone === 'equilibrium'),
        outside: timeframesWhere(pd => pd.positionPct > 100 || pd.positionPct < 0),
        consensus,
        averagePositionPct: rows.length > 0 ? rows.reduce((sum, r) => sum + r.pd.positionPct, 0) / rows.length : null,
    };
};

const ZONE_WORDS = { premium: 'PREMIUM', discount: 'DISCOUNT', equilibrium: 'EQ' };
const CONSENSUS_WORDS = {
    'all-premium': 'EVERY FRAME PREMIUM', 'all-discount': 'EVERY FRAME DISCOUNT', mixed: 'MIXED', none: 'NO READ',
};

export const formatMtfPremiumDiscountLine = (read: MtfPremiumDiscount): string => {
    if (read.averagePositionPct === null) {
        return 'MTF premium/discount: no frame had a measurable dealing range (needs 10+ completed candles).';
    }
    const detail = read.rows.map(({ timeframe, pd: { positionPct, zone } }) => {
        const outside = positionPct > 100 ? ' (above range)' : positionPct < 0 ? ' (below range)' : '';
        return `${timeframe} ${positionPct.toFixed(0)}% ${ZONE_WORDS[zone]}${outside}`;
    }).join(' · ');
    return `MTF premium/discount: ${detail} — ${CONSENSUS_WORDS[read.consensus]} (${read.premium.length} premium / ${read.discount.length} discount / ${read.equilibrium.length} eq) · mean ${read.averagePositionPct.toFixed(0)}% up`;
};
