/**
 * Market structure from candles: equal highs and lows, gaps, order blocks, sweeps, volume delta and more.
 * The last candle may still be open. It counts for where the price is now, but it never makes an event. Each line of
 * text gives a price, because AI models weigh numbers more than words.
 */

import { Kline } from '../types';
import { atrSeries, lastOf } from '../services/trade/chartIndicators';
import { fmtPricePlain } from './formatters';

/** Average true range with Wilder's smoothing, the same series that the chart draws. 0 without enough candles. */
export const atr14 = (klines: Kline[], period = 14): number => {
    const ks = klines.slice(0, -1);
    if (ks.length <= period) return 0;
    const atr = lastOf(atrSeries(
        ks.map(k => k.high),
        ks.map(k => k.low),
        ks.map(k => k.close),
        period,
    ));
    return typeof atr === 'number' && Number.isFinite(atr) ? atr : 0;
};

interface EqualLevels {
    equalHighs: { level: number; touches: number }[];
    equalLows: { level: number; touches: number }[];
    /** Empty without a pool. */
    lines: string[];
}

/**
 * Swing highs or lows that may tie with one neighbour, so two equal wicks in a row count. `findSwings` in
 * `swingStructureCore` is strict and would drop them. A flat shelf of three or more bars is still left out.
 */
export const equalLevelExtremes = (
    ks: readonly Kline[],
): { highs: { i: number; p: number }[]; lows: { i: number; p: number }[] } => {
    const highs: { i: number; p: number }[] = [];
    const lows: { i: number; p: number }[] = [];
    for (let i = 2; i < ks.length - 2; i++) {
        const k = ks[i];
        const isHigh = k.high >= ks[i - 1].high && k.high >= ks[i - 2].high
            && k.high >= ks[i + 1].high && k.high >= ks[i + 2].high
            && (k.high > ks[i - 1].high || k.high > ks[i - 2].high)
            && (k.high > ks[i + 1].high || k.high > ks[i + 2].high);
        const isLow = k.low <= ks[i - 1].low && k.low <= ks[i - 2].low
            && k.low <= ks[i + 1].low && k.low <= ks[i + 2].low
            && (k.low < ks[i - 1].low || k.low < ks[i - 2].low)
            && (k.low < ks[i + 1].low || k.low < ks[i + 2].low);
        if (isHigh) highs.push({ i, p: k.high });
        if (isLow) lows.push({ i, p: k.low });
    }
    return { highs, lows };
};

/** Two or more extremes within `tolPct` of each other. Stop orders gather above equal highs and below equal lows. */
export const detectEqualLevels = (
    klines: Kline[],
    lookback = 60,
    tolPct = 0.15,
): EqualLevels => {
    const ks = klines.slice(0, -1).slice(-lookback);
    if (ks.length < 10) return { equalHighs: [], equalLows: [], lines: [] };

    const { highs, lows } = equalLevelExtremes(ks);

    const pool = (extremes: { i: number; p: number }[], kind: 'high' | 'low'): { level: number; touches: number }[] => {
        const out: { level: number; touches: number }[] = [];
        const used = new Set<number>();
        // A group of highs is as high as its highest, because a sweep has to pass that one. For lows it is the lowest.
        const band = tolPct / 100;
        for (let a = 0; a < extremes.length; a++) {
            if (used.has(a)) continue;
            const cluster = [extremes[a]];
            for (let b = a + 1; b < extremes.length; b++) {
                if (used.has(b)) continue;
                if (Math.abs(extremes[b].p - extremes[a].p) / extremes[a].p <= band) {
                    cluster.push(extremes[b]);
                    used.add(b);
                }
            }
            if (cluster.length >= 2) {
                const level = kind === 'high'
                    ? Math.max(...cluster.map(c => c.p))
                    : Math.min(...cluster.map(c => c.p));
                out.push({ level, touches: cluster.length });
            }
        }
        return out;
    };

    const equalHighs = pool(highs, 'high');
    const equalLows = pool(lows, 'low');
    const lines = [
        ...equalHighs.map(h => `EQ HIGHS $${fmtPricePlain(h.level)} ×${h.touches} — buy-side liquidity pool above (sweep bait)`),
        ...equalLows.map(l => `EQ LOWS $${fmtPricePlain(l.level)} ×${l.touches} — sell-side liquidity pool below (sweep bait)`),
    ];
    return { equalHighs, equalLows, lines };
};

export interface Fvg {
    direction: 'bullish' | 'bearish';
    top: number;
    bottom: number;
    midpoint: number;
    /** Index of the candle that opened the gap. */
    openedAt: number;
    /** Whether a later candle traded back into the gap. */
    mitigated: boolean;
}

export const detectFvg = (
    klines: Kline[],
    lookback = 40,
    maxGaps = 3,
): Fvg[] => {
    const ks = klines.slice(0, -1).slice(-lookback);
    const gaps: Fvg[] = [];
    for (let i = ks.length - 3; i >= 0 && gaps.length < maxGaps; i--) {
        const a = ks[i];
        const b = ks[i + 1];
        const c = ks[i + 2];
        // Three candles whose outer two don't overlap. Bullish: the first high is below the last low. Bearish: the
        // reverse.
        if (a.high < c.low) {
            const top = c.low;
            const bottom = a.high;
            const mitigated = ks.slice(i + 3).some(k => k.low <= top);
            gaps.push({ direction: 'bullish', top, bottom, midpoint: (top + bottom) / 2, openedAt: i, mitigated });
        } else if (a.low > c.high) {
            const top = a.low;
            const bottom = c.high;
            const mitigated = ks.slice(i + 3).some(k => k.high >= bottom);
            gaps.push({ direction: 'bearish', top, bottom, midpoint: (top + bottom) / 2, openedAt: i, mitigated });
        }
        void b;
    }
    return gaps;
};

const formatFvgLines = (gaps: Fvg[]): string[] => {
    return gaps.slice(0, 3).map(g =>
        `${g.direction === 'bullish' ? 'BISI' : 'SIBI'} FVG $${fmtPricePlain(g.bottom)}–$${fmtPricePlain(g.top)} (CE $${fmtPricePlain(g.midpoint)})${g.mitigated ? ' — mitigated' : ' — unmitigated'}`
    );
};

interface OrderBlock {
    direction: 'bullish' | 'bearish';
    top: number;
    bottom: number;
    /** Index of the order block's candle. */
    index: number;
    /** Size of the move that confirms it, in ATR. */
    displacementAtr: number;
}

/** The last opposite candle before a strong move: three candles that cover more than k × ATR and close in one direction. */
const detectOrderBlocks = (
    klines: Kline[],
    kAtr = 2,
    lookback = 40,
    maxObs = 2,
): OrderBlock[] => {
    const ks = klines.slice(0, -1).slice(-lookback);
    const atr = atr14(klines);
    if (ks.length < 8 || atr <= 0) return [];
    const obs: OrderBlock[] = [];
    for (let i = ks.length - 5; i >= 0 && obs.length < maxObs; i--) {
        const ob = ks[i];
        const leg = [ks[i + 1], ks[i + 2], ks[i + 3]];
        const legRange = Math.max(...leg.map(k => k.high)) - Math.min(...leg.map(k => k.low));
        const displacementAtr = legRange / atr;
        if (displacementAtr < kAtr) continue;
        const upLeg = leg.every(k => k.close > ks[i].close) && leg[2].close > leg[0].close;
        const downLeg = leg.every(k => k.close < ks[i].close) && leg[2].close < leg[0].close;
        if (ob.close < ob.open && upLeg) {
            obs.push({ direction: 'bullish', top: ob.high, bottom: ob.low, index: i, displacementAtr });
        } else if (ob.close > ob.open && downLeg) {
            obs.push({ direction: 'bearish', top: ob.high, bottom: ob.low, index: i, displacementAtr });
        }
    }
    return obs;
};

const formatObLines = (obs: OrderBlock[]): string[] => {
    return obs.map(o =>
        `${o.direction} OB $${fmtPricePlain(o.bottom)}–$${fmtPricePlain(o.top)} (${o.displacementAtr.toFixed(1)}×ATR displacement leg)`
    );
};

interface PremiumDiscount {
    rangeHigh: number;
    rangeLow: number;
    equilibrium: number;
    zone: 'premium' | 'discount' | 'equilibrium';
    /** 0 is the low of the range, 100 the high. */
    positionPct: number;
}

/** Where the price sits in its recent range. Without `currentPrice` the last closed candle counts. */
export const computePremiumDiscount = (
    klines: Kline[],
    lookback = 60,
    currentPrice?: number,
): PremiumDiscount | null => {
    const ks = klines.slice(0, -1).slice(-lookback);
    if (ks.length < 10) return null;
    const rangeHigh = Math.max(...ks.map(k => k.high));
    const rangeLow = Math.min(...ks.map(k => k.low));
    const range = rangeHigh - rangeLow;
    if (range <= 0) return null;
    const price = typeof currentPrice === 'number' && Number.isFinite(currentPrice) && currentPrice > 0
        ? currentPrice
        : ks[ks.length - 1].close;
    const equilibrium = (rangeHigh + rangeLow) / 2;
    const positionPct = ((price - rangeLow) / range) * 100;
    const zone: PremiumDiscount['zone'] = positionPct > 60 ? 'premium' : positionPct < 40 ? 'discount' : 'equilibrium';
    return { rangeHigh, rangeLow, equilibrium, zone, positionPct };
};

const formatPremiumDiscountLine = (pd: PremiumDiscount | null): string => {
    if (!pd) return '';
    return `Dealing range $${fmtPricePlain(pd.rangeLow)}–$${fmtPricePlain(pd.rangeHigh)} · price ${pd.positionPct.toFixed(0)}% up the range — ${pd.zone.toUpperCase()} (rule: don't buy premium / sell discount against bias)`;
};

interface MtfPremiumDiscountRow {
    timeframe: string;
    pd: PremiumDiscount;
}

export interface MtfPremiumDiscount {
    /** Only timeframes with a measurable range. */
    rows: MtfPremiumDiscountRow[];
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
    opts: { lookback?: number; currentPrice?: number } = {},
): MtfPremiumDiscount => {
    const rows: MtfPremiumDiscountRow[] = [];
    for (const e of Array.isArray(entries) ? entries : []) {
        const pd = computePremiumDiscount(e.klines, opts.lookback ?? 60, opts.currentPrice);
        if (pd) rows.push({ timeframe: String(e.timeframe), pd });
    }
    const inZone = (z: PremiumDiscount['zone']): string[] =>
        rows.filter(r => r.pd.zone === z).map(r => r.timeframe);
    const premium = inZone('premium');
    const discount = inZone('discount');
    const equilibrium = inZone('equilibrium');
    const outside = rows
        .filter(r => r.pd.positionPct > 100 || r.pd.positionPct < 0)
        .map(r => r.timeframe);

    let consensus: MtfPremiumDiscount['consensus'] = 'none';
    if (rows.length > 0) {
        if (premium.length === rows.length) consensus = 'all-premium';
        else if (discount.length === rows.length) consensus = 'all-discount';
        else consensus = 'mixed';
    }

    return {
        rows,
        premium,
        discount,
        equilibrium,
        outside,
        consensus,
        averagePositionPct: rows.length > 0
            ? rows.reduce((s, r) => s + r.pd.positionPct, 0) / rows.length
            : null,
    };
};

export const formatMtfPremiumDiscountLine = (read: MtfPremiumDiscount): string => {
    if (read.rows.length === 0) {
        return 'MTF premium/discount: no frame had a measurable dealing range (needs 10+ completed candles).';
    }
    const word = (z: PremiumDiscount['zone']): string => z === 'premium' ? 'PREMIUM' : z === 'discount' ? 'DISCOUNT' : 'EQ';
    const detail = read.rows
        .map(r => `${r.timeframe} ${r.pd.positionPct.toFixed(0)}% ${word(r.pd.zone)}${r.pd.positionPct > 100 ? ' (above range)' : r.pd.positionPct < 0 ? ' (below range)' : ''}`)
        .join(' · ');
    // A percentage, so it has no dollar sign.
    const eq = read.averagePositionPct === null
        ? ''
        : ` · mean ${read.averagePositionPct.toFixed(0)}% up`;
    return `MTF premium/discount: ${detail} — ${consensusWord(read.consensus)} (${read.premium.length} premium / ${read.discount.length} discount / ${read.equilibrium.length} eq)${eq}`;
};

const consensusWord = (c: MtfPremiumDiscount['consensus']): string =>
    c === 'all-premium' ? 'EVERY FRAME PREMIUM'
        : c === 'all-discount' ? 'EVERY FRAME DISCOUNT'
            : c === 'mixed' ? 'MIXED' : 'NO READ';

interface SweepReversalLevel {
    price: number;
    label: string;
}

export interface SweepReversal {
    /** A swept high expects a fall. */
    side: 'bearish' | 'bullish';
    levelLabel: string;
    level: number;
    /** The furthest price past the level since the sweep. */
    extreme: number;
    status: 'confirmed' | 'developing';
    /** Index among the closed candles. */
    sweepIndex: number;
    confirmIndex: number | null;
    /** Includes the sweep candle. */
    barsElapsed: number;
    reclaimed: boolean;
    structureBroken: boolean;
    /** The price that a close had to pass to confirm. */
    confirmationLevel: number;
    zone: { top: number; bottom: number };
    text: string;
}

interface SweepReversalOptions {
    /** Smallest wick past the level, in ATR. 0 accepts any. */
    minPenetrationAtr?: number;
    /** How many earlier candles set the structure line. */
    structureLookback?: number;
    /** Smallest body of the confirming candle, in ATR. */
    minDisplacementAtr?: number;
    /** After this many candles without a confirmation the sweep is dropped. */
    maxBarsToConfirm?: number;
    /** Without it, `atr14`. */
    atr?: number;
    /** How many of the newest candles to go through. */
    scanBars?: number;
    /** The newest are kept. */
    maxReads?: number;
}

const SWEEP_DEFAULTS = {
    minPenetrationAtr: 0,
    structureLookback: 3,
    minDisplacementAtr: 0.2,
    maxBarsToConfirm: 12,
    scanBars: 120,
    maxReads: 3,
} as const;

/**
 * A level is swept, the price comes back, and then a candle with a real body closes past the structure behind it. All
 * three can happen in one candle.
 * A sweep that is never confirmed is left out, because a model could trade on it. Without an ATR the body can't be
 * judged, so the list is empty.
 */
export const detectSweepReversals = (
    klines: Kline[],
    levels: SweepReversalLevel[],
    opts: SweepReversalOptions = {},
): SweepReversal[] => {
    const o = { ...SWEEP_DEFAULTS, ...opts };
    const ks = (Array.isArray(klines) ? klines : []).slice(0, -1);
    const candLevels = (Array.isArray(levels) ? levels : [])
        .filter(l => Number.isFinite(l?.price) && l.price > 0);
    if (ks.length < o.structureLookback + 2 || candLevels.length === 0) return [];

    const atr = Number.isFinite(opts.atr) ? (opts.atr as number) : atr14(klines);
    if (!Number.isFinite(atr) || atr <= 0) return [];

    const penetration = o.minPenetrationAtr * atr;
    const minBody = o.minDisplacementAtr * atr;
    const from = Math.max(o.structureLookback, ks.length - o.scanBars);
    const out: SweepReversal[] = [];

    for (const L of candLevels) {
        for (const side of ['bearish', 'bullish'] as const) {
            let state: SweepReversal | null = null;

            for (let i = from; i < ks.length; i++) {
                const b = ks[i];
                if (!b || ![b.open, b.high, b.low, b.close].every(Number.isFinite)) continue;

                if (!state) {
                    // The candle must come from the other side of the level. Otherwise a candle that only trades below
                    // a level would count as a sweep of it.
                    const startsFromLevel = side === 'bearish'
                        ? b.open <= L.price
                        : b.open >= L.price;
                    if (!startsFromLevel) continue;
                    const swept = side === 'bearish'
                        ? b.high >= L.price + penetration
                        : b.low <= L.price - penetration;
                    if (!swept) continue;
                    // From the candles before the sweep, so that the sweep candle can't move the line it is tested
                    // against.
                    const prior = ks.slice(i - o.structureLookback, i);
                    if (prior.length < o.structureLookback) continue;
                    const conf = side === 'bearish'
                        ? Math.min(...prior.map(k => k.low))
                        : Math.max(...prior.map(k => k.high));
                    if (!Number.isFinite(conf)) continue;
                    state = {
                        side,
                        levelLabel: L.label,
                        level: L.price,
                        extreme: side === 'bearish' ? b.high : b.low,
                        status: 'developing',
                        sweepIndex: i,
                        confirmIndex: null,
                        barsElapsed: 0,
                        reclaimed: side === 'bearish' ? b.close < L.price : b.close > L.price,
                        structureBroken: false,
                        confirmationLevel: conf,
                        zone: { top: 0, bottom: 0 },
                        text: '',
                    };
                }

                if (!state) continue;
                state.extreme = side === 'bearish'
                    ? Math.max(state.extreme, b.high)
                    : Math.min(state.extreme, b.low);
                state.barsElapsed = i - state.sweepIndex + 1;
                state.reclaimed = state.reclaimed
                    || (side === 'bearish' ? b.close < state.level : b.close > state.level);
                const broke = side === 'bearish'
                    ? b.close < state.confirmationLevel
                    : b.close > state.confirmationLevel;
                const body = Math.abs(b.close - b.open);

                if (state.reclaimed && broke && body >= minBody) {
                    state.status = 'confirmed';
                    state.confirmIndex = i;
                    state.structureBroken = true;
                    state.zone = side === 'bearish'
                        ? { top: state.extreme, bottom: state.level }
                        : { top: state.level, bottom: state.extreme };
                    state.text = formatSweepReversal(state);
                    out.push(state);
                    state = null;
                    continue;
                }
                if (i - state.sweepIndex > o.maxBarsToConfirm) {
                    state = null;
                }
            }

            if (state) {
                state.zone = side === 'bearish'
                    ? { top: state.extreme, bottom: state.level }
                    : { top: state.level, bottom: state.extreme };
                state.text = formatSweepReversal(state);
                out.push(state);
            }
        }
    }

    return out
        .sort((a, b) => b.sweepIndex - a.sweepIndex)
        .slice(0, Math.max(1, o.maxReads));
};

const formatSweepReversal = (r: SweepReversal): string => {
    const zone = `$${fmtPricePlain(Math.min(r.zone.top, r.zone.bottom))}–$${fmtPricePlain(Math.max(r.zone.top, r.zone.bottom))}`;
    const invalid = fmtPricePlain(r.extreme);
    if (r.status === 'confirmed') {
        return `${r.side.toUpperCase()} sweep-reversal: took ${r.levelLabel} $${fmtPricePlain(r.level)} to $${fmtPricePlain(r.extreme)}, closed back ${r.side === 'bearish' ? 'under' : 'over'} it and through structure $${fmtPricePlain(r.confirmationLevel)} in ${r.barsElapsed} bar(s) — reversal zone ${zone}, invalid beyond $${invalid}`;
    }
    const missing = !r.reclaimed ? 'not reclaimed' : 'structure not broken';
    return `${r.side.toUpperCase()} sweep RECHECK (developing): took ${r.levelLabel} $${fmtPricePlain(r.level)} to $${fmtPricePlain(r.extreme)}, ${missing} ($${fmtPricePlain(r.confirmationLevel)}) after ${r.barsElapsed} bar(s) — zone ${zone}`;
};

interface DolTarget {
    label: string;
    price: number;
    /** T1 is inside the range, T2 at its edge. */
    tier: 'T1' | 'T2';
}

/** The nearest weekly and monthly highs, lows and weekly open that the price has not traded through in this period. */
const buildDolTargets = (
    currentPrice: number,
    levels: { label: string; price: number; tested: boolean }[],
    maxTargets = 4,
): DolTarget[] => {
    const untested = levels
        .filter(l => Number.isFinite(l.price) && l.price > 0 && !l.tested)
        .map(l => ({ ...l, distancePct: Math.abs(l.price - currentPrice) / (currentPrice > 0 ? currentPrice : 1) * 100 }))
        .sort((a, b) => a.distancePct - b.distancePct)
        .slice(0, maxTargets);
    const rangeHigh = Math.max(...untested.map(l => l.price));
    const rangeLow = Math.min(...untested.map(l => l.price));
    return untested.map(l => ({
        label: l.label,
        price: l.price,
        tier: l.price === rangeHigh || l.price === rangeLow ? 'T2' : 'T1',
    }));
};

const formatDolLines = (targets: DolTarget[], currentPrice: number): string[] => {
    return targets.map(t => {
        const dist = currentPrice > 0 ? ((t.price - currentPrice) / currentPrice) * 100 : 0;
        return `${t.tier} ${t.label} $${fmtPricePlain(t.price)} (${dist >= 0 ? '+' : ''}${dist.toFixed(2)}% away)`;
    });
};

interface CvdRead {
    /** Buys minus sells, in coins. */
    sessionCvd: number;
    trend: 'rising' | 'falling' | 'flat';
    divergences: string[];
}

/**
 * Buy volume minus sell volume over the session. Null when the candles don't carry the buy volume. It also flags a new
 * high or low in price that the volume doesn't follow.
 */
const computeSessionCvd = (klines: Kline[]): CvdRead | null => {
    const ks = klines.slice(0, -1);
    if (ks.length < 10 || !ks.every(k => typeof k.takerBuyVolume === 'number')) return null;
    let cvd = 0;
    const series: number[] = [];
    for (const k of ks) {
        cvd += (k.takerBuyVolume ?? 0) - (k.volume - (k.takerBuyVolume ?? 0));
        series.push(cvd);
    }
    const first = series[0];
    const last = series[series.length - 1];
    const quarterIdx = Math.floor(series.length * 0.75);
    const quarterVal = series[quarterIdx];
    const trend: CvdRead['trend'] = Math.abs(last - quarterVal) < Math.abs(quarterVal - first) * 0.1 + 1e-9
        ? 'flat'
        : last > quarterVal
            ? 'rising'
            : 'falling';
    const divergences: string[] = [];
    const highIdx = ks.reduce((best, k, i) => (k.high > ks[best].high ? i : best), 0);
    const lowIdx = ks.reduce((best, k, i) => (k.low < ks[best].low ? i : best), 0);
    if (highIdx > ks.length * 0.7 && highIdx !== 0) {
        const earlierHighIdx = ks.slice(0, highIdx).reduce((b, k, i) => (k.high > ks[b].high ? i : b), 0);
        if (series[highIdx] < series[earlierHighIdx]) {
            divergences.push(`bearish CVD div: price new high $${fmtPricePlain(ks[highIdx].high)} but CVD lower than at $${fmtPricePlain(ks[earlierHighIdx].high)}`);
        }
    }
    if (lowIdx > ks.length * 0.7 && lowIdx !== 0) {
        const earlierLowIdx = ks.slice(0, lowIdx).reduce((b, k, i) => (k.low < ks[b].low ? i : b), 0);
        if (series[lowIdx] > series[earlierLowIdx]) {
            divergences.push(`bullish CVD div: price new low $${fmtPricePlain(ks[lowIdx].low)} but CVD higher than at $${fmtPricePlain(ks[earlierLowIdx].low)}`);
        }
    }
    return { sessionCvd: last, trend, divergences };
};

const formatCvdLine = (cvd: CvdRead | null): string => {
    if (!cvd) return '';
    const fmtCvd = Math.abs(cvd.sessionCvd) >= 1_000_000
        ? `${(cvd.sessionCvd / 1_000_000).toFixed(1)}M`
        : Math.abs(cvd.sessionCvd) >= 1000
            ? `${(cvd.sessionCvd / 1000).toFixed(1)}k`
            : cvd.sessionCvd.toFixed(0);
    let line = `Session CVD ${cvd.sessionCvd >= 0 ? '+' : ''}${fmtCvd} (${cvd.trend})`;
    if (cvd.divergences.length > 0) line += ` — ${cvd.divergences.join('; ')}`;
    return line;
};

interface MeasuredMove {
    /** The price target. */
    projection: number;
    /** Length of the move in ATR. */
    rangeAtr: number;
    method: 'ab=cd' | 'range-extension';
}

/** Takes the last clear move between two swings and adds the same distance to the end of the pullback. */
const projectMeasuredMove = (klines: Kline[]): MeasuredMove | null => {
    const ks = klines.slice(0, -1);
    if (ks.length < 12) return null;
    const atr = atr14(klines);
    if (atr <= 0) return null;
    // The newest candle that is higher than both neighbours. The next one does the same for lows.
    const swingHighIdx = (() => {
        for (let i = ks.length - 3; i >= 3; i--) {
            if (ks[i].high > ks[i - 1].high && ks[i].high > ks[i - 2].high
                && ks[i].high >= ks[i + 1]?.high && ks[i].high >= ks[i + 2]?.high) return i;
        }
        return -1;
    })();
    const swingLowIdx = (() => {
        for (let i = ks.length - 3; i >= 3; i--) {
            if (ks[i].low < ks[i - 1].low && ks[i].low < ks[i - 2].low
                && ks[i].low <= ks[i + 1]?.low && ks[i].low <= ks[i + 2]?.low) return i;
        }
        return -1;
    })();
    if (swingHighIdx < 0 || swingLowIdx < 0) return null;
    // A move up: the low comes before the high.
    if (swingLowIdx < swingHighIdx) {
        const a = ks[swingLowIdx].low;
        const b = ks[swingHighIdx].high;
        const legRange = b - a;
        if (legRange <= 0) return null;
        // The end of the pullback.
        const after = ks.slice(swingHighIdx + 1);
        if (after.length < 2) return null;
        const c = Math.min(...after.map(k => k.low));
        if (c <= b) {
            return { projection: c + legRange, rangeAtr: legRange / atr, method: 'ab=cd' };
        }
    }
    // A move down: the high comes before the low.
    if (swingHighIdx < swingLowIdx) {
        const b = ks[swingHighIdx].high;
        const a = ks[swingLowIdx].low;
        const legRange = b - a;
        if (legRange <= 0) return null;
        const after = ks.slice(swingLowIdx + 1);
        if (after.length < 2) return null;
        const c = Math.max(...after.map(k => k.high));
        if (c >= a) {
            return { projection: c - legRange, rangeAtr: legRange / atr, method: 'ab=cd' };
        }
    }
    return null;
};

const formatMeasuredMoveLine = (mm: MeasuredMove | null, currentPrice: number): string => {
    if (!mm) return '';
    const dist = currentPrice > 0 ? ((mm.projection - currentPrice) / currentPrice) * 100 : 0;
    return `AB=CD measured-move target $${fmtPricePlain(mm.projection)} (${dist >= 0 ? '+' : ''}${dist.toFixed(2)}% from spot) · leg width ${mm.rangeAtr.toFixed(1)}×ATR`;
};

interface SeasonalityFlags {
    lines: string[];
}

/**
 * Known habits of the crypto week: Monday's Asian open tends to be good, weekends drift, and the hour before US stocks
 * open (13:00 to 14:00 UTC) whipsaws.
 */
const seasonalityFlags = (now: Date = new Date()): SeasonalityFlags => {
    const lines: string[] = [];
    const utcDay = now.getUTCDay();     // 0 is Sunday.
    const utcHour = now.getUTCHours();
    // 7 pm in New York, give or take the hour of summer time.
    if (utcDay === 0 && utcHour >= 23) {
        lines.push('Monday-Asia-open window: favorable (Sun ~7pm ET +24h — best-evidenced timing window)');
    } else if (utcDay === 1 && utcHour < 23) {
        lines.push('Monday-Asia-open window: favorable (Sun ~7pm ET +24h — best-evidenced timing window)');
    }
    if (utcDay === 6 || utcDay === 0) {
        lines.push('Weekend chop risk: historically negative realized drift — tighten targets or skip (Concretum)');
    }
    if (utcDay >= 1 && utcDay <= 5 && utcHour >= 13 && utcHour < 14) {
        lines.push('Pre-open caution: 13:00–14:00 UTC (hour before US equity open) — known whipsaw window');
    }
    return { lines };
};

export interface SmcStructureRead {
    /** On 1h. */
    equalLevels: EqualLevels;
    /** On 1h, newest first. */
    fvg: Fvg[];
    /** On 1h. */
    orderBlocks: OrderBlock[];
    /** On 4h. */
    premiumDiscount: PremiumDiscount | null;
    /** The nearest untested weekly and monthly levels. */
    dolTargets: DolTarget[];
    /** From 1h buy volume. Null when the candles don't carry it. */
    cvd: CvdRead | null;
    /** On 1h. */
    measuredMove: MeasuredMove | null;
    seasonality: SeasonalityFlags;
    /** On 1h, newest first. */
    sweepReversals: SweepReversal[];
}

/** The weekly and monthly levels, from the packet. */
interface DolLevelInput {
    label: string;
    price: number;
    /** Whether the price has traded through it in this period. */
    tested: boolean;
}

/** Structure comes from 1h and the wider range from 4h, like the rest of the packet. */
export const buildSmcStructureRead = (parts: {
    klines1h: Kline[];
    klines4h: Kline[];
    currentPrice: number;
    dolLevels: DolLevelInput[];
    now?: Date;
}): SmcStructureRead => {
    const equalLevels = detectEqualLevels(parts.klines1h);
    const dolTargets = buildDolTargets(parts.currentPrice, parts.dolLevels);
    // Sweeps are looked for at the levels found above: the equal highs and lows, and the untested weekly and monthly
    // levels.
    const reversalLevels: SweepReversalLevel[] = [
        ...equalLevels.equalHighs.map(h => ({ price: h.level, label: `EQH ×${h.touches}` })),
        ...equalLevels.equalLows.map(l => ({ price: l.level, label: `EQL ×${l.touches}` })),
        ...dolTargets.map(t => ({ price: t.price, label: t.label })),
    ];
    return {
        equalLevels,
        fvg: detectFvg(parts.klines1h),
        orderBlocks: detectOrderBlocks(parts.klines1h),
        premiumDiscount: computePremiumDiscount(parts.klines4h, 60, parts.currentPrice),
        dolTargets,
        cvd: computeSessionCvd(parts.klines1h),
        measuredMove: projectMeasuredMove(parts.klines1h),
        seasonality: seasonalityFlags(parts.now ?? new Date()),
        sweepReversals: detectSweepReversals(parts.klines1h, reversalLevels),
    };
};

/**
 * The structure as text for the AI model. It says that a gap is support or resistance and no magnet: most 30m gaps stay
 * open for the rest of the session.
 */
export const formatSmcStructureBlock = (read: SmcStructureRead, currentPrice: number): string => {
    const lines: string[] = ['### SMC structure (code-detected)'];
    if (read.equalLevels.lines.length > 0) {
        lines.push(`Liquidity pools: ${read.equalLevels.lines.slice(0, 4).join(' · ')}`);
    } else {
        lines.push('Liquidity pools: no equal highs/lows in the last 60 1h candles.');
    }
    if (read.fvg.length > 0) {
        lines.push(`FVG: ${formatFvgLines(read.fvg).join(' · ')} (caveat: 60%+ of 30m FVGs go unmitigated same-session — treat as S/R, not a magnet; CE = limit-entry midpoint)`);
    } else {
        lines.push('FVG: none open in the last 40 1h candles.');
    }
    if (read.orderBlocks.length > 0) {
        lines.push(`Order blocks: ${formatObLines(read.orderBlocks).join(' · ')}`);
    } else {
        lines.push('Order blocks: no displacement-confirmed OB in the last 40 1h candles.');
    }
    // Says so when there is none. Without the line it would look like nobody checked.
    lines.push(read.sweepReversals.length > 0
        ? `Sweep reversals: ${read.sweepReversals.map(r => r.text).join(' | ')}`
        : 'Sweep reversals: none — no swept pool has reclaimed AND broken structure behind it yet.');
    const pd = formatPremiumDiscountLine(read.premiumDiscount);
    if (pd) lines.push(pd);
    if (read.dolTargets.length > 0) {
        lines.push(`Draw on liquidity: ${formatDolLines(read.dolTargets, currentPrice).join(' · ')} (T1 = internal pool — partial there; T2 = external — runner)`);
    } else {
        lines.push('Draw on liquidity: no untested period levels remain.');
    }
    const cvd = formatCvdLine(read.cvd);
    if (cvd) lines.push(cvd);
    const mm = formatMeasuredMoveLine(read.measuredMove, currentPrice);
    if (mm) lines.push(mm);
    if (read.seasonality.lines.length > 0) {
        lines.push(`Seasonality: ${read.seasonality.lines.join(' · ')}`);
    }
    return lines.join('\n');
};
