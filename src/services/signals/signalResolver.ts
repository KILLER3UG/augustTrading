/**
 * Decides how a signal ended, by walking the closed 5-minute bars after it was given.
 *
 *  - The first bar that touches the entry opens the position, at the entry price.
 *  - From then on, the first bar that touches the stop or the target closes it. When a bar touches both, its 1-minute bars
 *    show which came first. If they cannot, it counts as a loss.
 *  - A bar that opens beyond the stop closes the position at its open, because the stop price was never traded. The loss is
 *    then bigger than 1R. The bar that opened the position is exempt, since its open came before the entry.
 *  - With neither touched when the signal expires, the last close is the exit. With no entry, nothing was won or lost.
 *
 * A bar counts only when it opened after the signal was given and closed before it expired. Otherwise the record would
 * use prices the model could not have known. Every closed trade also pays fees, but slippage is not counted.
 */

import type { SignalDirection, SignalLevels, SignalRecord, SignalStatus } from '../../types/signal';
import { roundTripCostR, stopDistancePercent } from '../../utils/netRiskReward';

export interface SignalCandle {
    /** When it opened, in ms. */
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    /** In the coin itself. Not every source has it, and it is not used here. */
    volume?: number;
}

export const SIGNAL_BAR_MS = 5 * 60_000;
export const SIGNAL_DRILL_BAR_MS = 60_000;
const MINUTES_PER_BAR = SIGNAL_BAR_MS / SIGNAL_DRILL_BAR_MS;

export type SignalBracket = Pick<SignalRecord, 'direction' | 'entry' | 'stop' | 'target' | 'emittedAt' | 'expiresAt'>;

/** How a signal ended. Results are in R, the distance from entry to stop. */
export interface ResolutionDraft {
    status: Exclude<SignalStatus, 'open'>;
    grossR: number;
    feeR: number;
    /** After fees. */
    outcomeR: number;
    usedBarTimes: number[];
    path: 'bar' | '1m';
    /** The stop and the target were touched in the same bar, and the order is unknown. */
    ambiguous: boolean;
    triggeredAt?: number;
    exitAt?: number;
    exitPrice?: number;
    /** The exit was at the open of a bar beyond the stop. */
    gapAdjusted?: boolean;
    /** How far the entry bar's open was from the entry price: what a fill at the open would have changed. */
    entryOpenR?: number;
    /** The same for the bar of the exit. */
    exitOpenR?: number;
    /** The best move while the position was open. Never below 0. */
    mfeR?: number;
    /** The worst move while the position was open. Never above 0. */
    maeR?: number;
}

export const bracketError = (levels: SignalLevels, direction: SignalDirection): string | null => {
    const { entry, stop, target } = levels;
    if (![entry, stop, target].every(v => typeof v === 'number' && Number.isFinite(v) && v > 0)) {
        return 'entry, stop and target must be positive prices';
    }
    if (entry === stop) return 'entry and stop are the same price — there is no risk distance';
    if (entry === target) return 'entry and target are the same price — there is no reward distance';
    if (direction === 'long' && !(stop < entry && entry < target)) return 'a long needs stop < entry < target';
    if (direction === 'short' && !(target < entry && entry < stop)) return 'a short needs target < entry < stop';
    return null;
};

/** Fees for opening and closing, in R. 0 when they cannot be worked out. */
export const signalRoundTripCostR = ({ entry, stop }: Pick<SignalLevels, 'entry' | 'stop'>): number => {
    if (!(Math.abs(entry - stop) > 0)) return 0;
    const cost = roundTripCostR({ stopDistancePct: stopDistancePercent(entry, stop) });
    return cost.known && cost.costR !== null ? cost.costR : 0;
};

/** One signal's levels, asked the same way for a long and a short. */
const levelsOf = ({ direction, entry, stop, target }: SignalBracket) => {
    const isLong = direction === 'long';
    const risk = Math.abs(entry - stop);
    const reachesDown = (bar: SignalCandle, price: number): boolean => isLong ? bar.low <= price : bar.high >= price;
    return {
        stop,
        target,
        /** The profit at a price, in R. */
        rAt: (price: number): number => (isLong ? price - entry : entry - price) / risk,
        best: (bar: SignalCandle): number => isLong ? bar.high : bar.low,
        worst: (bar: SignalCandle): number => isLong ? bar.low : bar.high,
        touchesEntry: (bar: SignalCandle): boolean => reachesDown(bar, entry),
        touchesStop: (bar: SignalCandle): boolean => reachesDown(bar, stop),
        touchesTarget: (bar: SignalCandle): boolean => isLong ? bar.high >= target : bar.low <= target,
        opensBeyondStop: (bar: SignalCandle): boolean => isLong ? bar.open < stop : bar.open > stop,
    };
};
type Levels = ReturnType<typeof levelsOf>;

/** How the position closed. */
interface Exit {
    status: 'won' | 'lost' | 'expired';
    price: number;
    path: 'bar' | '1m';
    isGap?: boolean;
    isAmbiguous?: boolean;
    /** The bars at the exit whose highs and lows count toward the best and worst move. The last one is the deciding bar. */
    lastBars: readonly SignalCandle[];
    /** The bar to measure the open prices from. Missing for a gap inside a 1-minute bar. */
    openBar?: SignalCandle;
}

/** The 1-minute bars of a 5-minute bar, or null when any is missing, because then the order is unknown. */
const minutesOf = (bar: SignalCandle, minutes: readonly SignalCandle[]): SignalCandle[] | null => {
    const inside = minutes.filter(m => m.time >= bar.time && m.time < bar.time + SIGNAL_BAR_MS);
    const isComplete = inside.length === MINUTES_PER_BAR
        && inside.every((m, i) => i === 0 || m.time - inside[i - 1].time === SIGNAL_DRILL_BAR_MS);
    return isComplete ? inside : null;
};

/** A stop at the open of `bar`. What the bar did after that no longer counts. */
const gapExit = (bar: SignalCandle, path: Exit['path'], openBar?: SignalCandle): Exit =>
    ({ status: 'lost', price: bar.open, path, isGap: true, lastBars: [], openBar });

/** The exit according to the 1-minute bars, or null when they cannot decide it either. */
const exitByMinutes = (minutes: readonly SignalCandle[], levels: Levels, isEntryBar: boolean): Exit | null => {
    let isOpen = !isEntryBar;
    for (const [i, minute] of minutes.entries()) {
        isOpen ||= levels.touchesEntry(minute);
        if (!isOpen) continue;
        if (!isEntryBar && levels.opensBeyondStop(minute)) return gapExit(minute, '1m');
        const isStop = levels.touchesStop(minute);
        const isTarget = levels.touchesTarget(minute);
        if (isStop && isTarget) return null;
        if (!isStop && !isTarget) continue;
        return {
            status: isTarget ? 'won' : 'lost',
            price: isTarget ? levels.target : levels.stop,
            path: '1m',
            lastBars: minutes.slice(0, i + 1),
            openBar: minute,
        };
    }
    return null;
};

/** The exit in this bar, or null when it touches neither level. */
const exitInBar = (bar: SignalCandle, levels: Levels, isEntryBar: boolean, minutes: readonly SignalCandle[]): Exit | null => {
    const isStop = levels.touchesStop(bar);
    const isTarget = levels.touchesTarget(bar);
    if (!isStop && !isTarget) return null;
    if (!isStop) return { status: 'won', price: levels.target, path: 'bar', lastBars: [bar], openBar: bar };
    if (!isEntryBar && levels.opensBeyondStop(bar)) return gapExit(bar, 'bar', bar);
    if (!isTarget) return { status: 'lost', price: levels.stop, path: 'bar', lastBars: [bar], openBar: bar };

    const inside = minutesOf(bar, minutes);
    return (inside && exitByMinutes(inside, levels, isEntryBar))
        ?? { status: 'lost', price: levels.stop, path: inside ? '1m' : 'bar', isAmbiguous: true, lastBars: [], openBar: bar };
};

/** The profit at the exit, in R. When the order inside the bar is unknown, it counts as a full loss. */
const exitProfit = (exit: Exit, levels: Levels): number => exit.isAmbiguous ? -1 : levels.rAt(exit.price);

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/** The best and worst move while the position was open. The deciding bar counts only up to the exit price on that side. */
const excursions = (barsBefore: readonly SignalCandle[], exit: Exit, levels: Levels): { mfeR: number; maeR: number } => {
    const exitR = exitProfit(exit, levels);
    let mfe = 0;
    let mae = 0;
    const include = (bar: SignalCandle, isDeciding: boolean): void => {
        let best = levels.rAt(levels.best(bar));
        let worst = levels.rAt(levels.worst(bar));
        if (isDeciding && exit.status === 'won') best = Math.min(best, exitR);
        if (isDeciding && exit.status === 'lost') worst = Math.max(worst, exitR);
        if (best > mfe) mfe = best;
        if (worst < mae) mae = worst;
    };
    barsBefore.forEach(bar => include(bar, false));
    exit.lastBars.forEach((bar, i) => include(bar, i === exit.lastBars.length - 1));
    if (exit.status === 'won') mfe = Math.max(mfe, exitR);
    if (exit.status === 'lost') mae = Math.min(mae, exitR);
    return { mfeR: round6(mfe), maeR: round6(mae) };
};

/** Decides one signal, or returns null while it is still open. `coarse` and `minutes` must be in time order. */
export const resolveSignal = (
    signal: SignalBracket,
    coarse: readonly SignalCandle[],
    minutes: readonly SignalCandle[] = [],
    now: number = Date.now(),
): ResolutionDraft | null => {
    if (bracketError(signal, signal.direction)) return null;
    const levels = levelsOf(signal);
    const isExpired = now >= signal.expiresAt;
    const windowEnd = Math.min(signal.expiresAt, now);
    const bars = coarse.filter(c =>
        c.time >= signal.emittedAt
        && c.time + SIGNAL_BAR_MS <= windowEnd
        && Number.isFinite(c.high) && Number.isFinite(c.low) && Number.isFinite(c.close));

    const entryIndex = bars.findIndex(levels.touchesEntry);
    if (entryIndex < 0) {
        if (!isExpired) return null;
        const usedBarTimes = bars.map(c => c.time);
        return { status: 'never_triggered', grossR: 0, feeR: 0, outcomeR: 0, usedBarTimes, path: 'bar', ambiguous: false };
    }

    const held = bars.slice(entryIndex);
    let exit: Exit | null = null;
    let exitIndex = 0;
    for (; exitIndex < held.length; exitIndex++) {
        exit = exitInBar(held[exitIndex], levels, exitIndex === 0, minutes);
        if (exit) break;
    }
    if (!exit) {
        if (!isExpired) return null;
        exitIndex = held.length - 1;
        const last = held[exitIndex];
        exit = { status: 'expired', price: last.close, path: 'bar', lastBars: [last], openBar: last };
    }

    const grossR = exitProfit(exit, levels);
    const feeR = signalRoundTripCostR(signal);
    return {
        status: exit.status,
        grossR,
        feeR,
        outcomeR: grossR - feeR,
        usedBarTimes: held.slice(0, exitIndex + 1).map(c => c.time),
        path: exit.path,
        ambiguous: !!exit.isAmbiguous,
        triggeredAt: held[0].time,
        exitAt: held[exitIndex].time,
        exitPrice: exit.price,
        ...(exit.openBar ? { entryOpenR: levels.rAt(held[0].open), exitOpenR: levels.rAt(exit.openBar.open) } : {}),
        ...excursions(held.slice(0, exitIndex), exit, levels),
        ...(exit.isGap ? { gapAdjusted: true } : {}),
    };
};
