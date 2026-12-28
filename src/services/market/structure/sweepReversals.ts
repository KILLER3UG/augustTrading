/**
 * A level is swept, the price comes back, and then a candle with a real body closes past the structure behind it. All
 * three can happen in one candle.
 */

import type { Kline } from '../../../types';
import { fmtPricePlain } from '../../../utils/formatters';
import { atr14, closedCandles, highest, lowest, usd } from './candles';

export interface SweepLevel {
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
    /** A candle closed back on the near side of the level. */
    reclaimed: boolean;
    structureBroken: boolean;
    /** The price that a close has to pass to confirm. */
    confirmationLevel: number;
    zone: { top: number; bottom: number };
    text: string;
}

const DEFAULTS = {
    /** Smallest wick past the level, in ATR. 0 accepts any. */
    minPenetrationAtr: 0,
    /** How many candles before the sweep set the structure line. */
    structureLookback: 3,
    /** Smallest body of the confirming candle, in ATR. */
    minDisplacementAtr: 0.2,
    /** After this many candles without a confirmation the sweep is dropped. */
    maxBarsToConfirm: 12,
    /** How many of the newest candles to go through. */
    scanBars: 120,
    /** The newest are kept. */
    maxReads: 3,
};

type SweepOptions = Partial<typeof DEFAULTS> & {
    /** Without it, `atr14`. */
    atr?: number;
};

const describeSweep = (r: Omit<SweepReversal, 'text'>): string => {
    const zone = `${usd(r.zone.bottom)}–${usd(r.zone.top)}`;
    const took = `took ${r.levelLabel} ${usd(r.level)} to ${usd(r.extreme)}`;
    if (r.status === 'confirmed') {
        return `${r.side.toUpperCase()} sweep-reversal: ${took}, closed back ${r.side === 'bearish' ? 'under' : 'over'} it and through structure ${usd(r.confirmationLevel)} in ${r.barsElapsed} bar(s) — reversal zone ${zone}, invalid beyond $${fmtPricePlain(r.extreme)}`;
    }
    const missing = r.reclaimed ? 'structure not broken' : 'not reclaimed';
    return `${r.side.toUpperCase()} sweep RECHECK (developing): ${took}, ${missing} (${usd(r.confirmationLevel)}) after ${r.barsElapsed} bar(s) — zone ${zone}`;
};

/** The sweeps of one level from one side. */
const sweepsOf = (
    ks: Kline[], { price: level, label }: SweepLevel, side: SweepReversal['side'], atr: number, o: typeof DEFAULTS,
): SweepReversal[] => {
    const isBearish = side === 'bearish';
    /** Whether `price` is on the near side of `line`, where the price came from. */
    const isBack = (price: number, line: number): boolean => (isBearish ? price < line : price > line);
    const tipOf = (k: Kline): number => (isBearish ? k.high : k.low);
    const penetration = o.minPenetrationAtr * atr;
    const isUsable = (k: Kline): boolean => [k.open, k.high, k.low, k.close].every(Number.isFinite);

    /** The candle must come from the near side. Otherwise one that only trades beyond the level would count. */
    const isSweep = (k: Kline): boolean => (isBearish
        ? k.open <= level && k.high >= level + penetration
        : k.open >= level && k.low <= level - penetration);

    /** Follows a sweep to its end. `read` is null when it was never confirmed in time: a model could trade on it. */
    const follow = (sweepIndex: number, confirmationLevel: number): { read: SweepReversal | null; end: number } => {
        let extreme = tipOf(ks[sweepIndex]);
        let reclaimed = false;
        let barsElapsed = 0;
        const readAs = (confirmIndex: number | null): SweepReversal => {
            const isConfirmed = confirmIndex !== null;
            const read = {
                side, levelLabel: label, level, extreme, status: isConfirmed ? 'confirmed' as const : 'developing' as const,
                sweepIndex, confirmIndex, barsElapsed, reclaimed, structureBroken: isConfirmed, confirmationLevel,
                zone: { top: Math.max(level, extreme), bottom: Math.min(level, extreme) },
            };
            return { ...read, text: describeSweep(read) };
        };
        for (let i = sweepIndex; i < ks.length; i++) {
            const k = ks[i];
            if (!isUsable(k)) continue;
            extreme = isBearish ? Math.max(extreme, k.high) : Math.min(extreme, k.low);
            barsElapsed = i - sweepIndex + 1;
            reclaimed ||= isBack(k.close, level);
            const hasBody = Math.abs(k.close - k.open) >= o.minDisplacementAtr * atr;
            if (reclaimed && isBack(k.close, confirmationLevel) && hasBody) return { read: readAs(i), end: i };
            if (i - sweepIndex > o.maxBarsToConfirm) return { read: null, end: i };
        }
        return { read: readAs(null), end: ks.length };
    };

    const reads: SweepReversal[] = [];
    for (let i = Math.max(o.structureLookback, ks.length - o.scanBars); i < ks.length; i++) {
        if (!isUsable(ks[i]) || !isSweep(ks[i])) continue;
        // Without the sweep candle, which must not move the line it is tested against.
        const before = ks.slice(i - o.structureLookback, i);
        const confirmationLevel = isBearish ? lowest(before) : highest(before);
        if (!Number.isFinite(confirmationLevel)) continue;
        const { read, end } = follow(i, confirmationLevel);
        if (read) reads.push(read);
        i = end;
    }
    return reads;
};

/** Newest first. Without an ATR the body can't be judged, so the list is empty. */
export const detectSweepReversals = (klines: Kline[], levels: SweepLevel[], options: SweepOptions = {}): SweepReversal[] => {
    const o = { ...DEFAULTS, ...options };
    const ks = closedCandles(klines);
    const atr = Number.isFinite(options.atr) ? options.atr! : atr14(klines);
    if (ks.length < o.structureLookback + 2 || atr <= 0) return [];
    return levels
        .filter(level => Number.isFinite(level.price) && level.price > 0)
        .flatMap(level => (['bearish', 'bullish'] as const).flatMap(side => sweepsOf(ks, level, side, atr, o)))
        .sort((a, b) => b.sweepIndex - a.sweepIndex)
        .slice(0, Math.max(1, o.maxReads));
};
