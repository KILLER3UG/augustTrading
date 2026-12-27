/**
 * Moves one tracked position forward: a position and the closed 5m bars go in, the next position comes out.
 * No storage and no network, and the caller can pass the time.
 *
 * - The exit comes from `trackedExit.ts`, the path and MFE/MAE from `trackedPath.ts`.
 * - Bars that start after the entry window decide nothing. The position is only marked `tapeCoversWindow: false`.
 * - MFE is never below 0R and MAE never above 0R, measured while the position was held. Null means not measured.
 */

import type { Kline } from '../../types';
import type { TrackedPosition } from '../../types/tracking';
import type { SignalCandle } from '../signals/signalResolver';
import { finite, isTerminal, TRACKED_BAR_MS } from './positionBasics';
import { journalEntryIndex, journalExit, manualExit, signalExit } from './trackedExit';
import {
    buildTimeline,
    computeExcursions,
    confirmedEntryIndex,
    detectGaps,
    downsampleContext,
    entryBarIsAmbiguous,
    firstTouchIndex,
    usableBar,
} from './trackedPath';

interface AdvanceInput {
    position: TrackedPosition;
    /** Closed 5m bars in time order, from the entry until now. The path is rebuilt from them on every call. */
    bars: readonly Kline[];
    /** The 1m bars inside the deciding bar, to order a bar that touched both levels. The series must be complete. */
    drill?: readonly SignalCandle[];
    /** Bars that close after this time are ignored. Defaults to the current time. */
    now?: number;
}

type AdvanceBlock =
    | 'already-closed'
    | 'no-bars'
    | 'tape-incomplete';

export interface AdvanceResult {
    position: TrackedPosition;
    /** The position is finished after this call. */
    closed: boolean;
    /** This call wrote a real exit, so a diagnosis should be queued. */
    exitedNow: boolean;
    /** Why the position could not be checked. */
    blocked?: AdvanceBlock;
}

/** The bar that filled a position which is still running, or -1. */
const openEntryIndex = (position: TrackedPosition, bars: readonly Kline[]): number => {
    if (position.entryConfirmed) return confirmedEntryIndex(position, bars);
    return position.source === 'signal' ? firstTouchIndex(position, bars) : journalEntryIndex(position, bars);
};

/** The path, MFE/MAE, entry bar and cursor for the bars read so far. */
const measuredFields = (
    position: TrackedPosition,
    bars: readonly Kline[],
    gaps: readonly number[],
    window: { entryIndex: number; exitIndex: number; exitAt: number | null; filled: boolean },
): Partial<TrackedPosition> => {
    const { entryIndex, exitIndex, exitAt, filled } = window;
    const excursions = filled ? computeExcursions(position, bars, entryIndex, exitIndex) : null;
    const timeline = buildTimeline(
        bars, entryIndex, exitIndex, [excursions?.mfeAt ?? null, excursions?.maeAt ?? null, exitAt], gaps,
    );
    const context = downsampleContext(position.context);
    const entryBar = filled && entryIndex >= 0 ? bars[entryIndex] : undefined;
    return {
        ...(entryBar && position.entryBarTime === undefined ? { entryBarTime: entryBar.time } : {}),
        ...(entryBar && position.entryBarAmbiguous === undefined
            ? { entryBarAmbiguous: entryBarIsAmbiguous(position, entryBar) }
            : {}),
        ...(excursions ?? {}),
        timeline: timeline.points,
        timelineDownsampled: timeline.downsampled,
        timelinePointsDropped: timeline.dropped,
        context: context.points,
        contextDownsampled: context.downsampled,
        cursor: { lastClosedBarTime: bars[bars.length - 1].time + TRACKED_BAR_MS, timeframe: '5m' },
    };
};

/** Move one position over the closed bars. The same input gives the same result; a finished position is not changed. */
export const advancePosition = (input: AdvanceInput): AdvanceResult => {
    const now = input.now ?? Date.now();
    const { position } = input;
    if (isTerminal(position)) {
        return { position, closed: true, exitedNow: false, blocked: 'already-closed' };
    }

    const bars = input.bars
        .filter(bar => usableBar(bar) && bar.time + TRACKED_BAR_MS <= now)
        .sort((a, b) => a.time - b.time);
    if (bars.length === 0) {
        return { position, closed: false, exitedNow: false, blocked: 'no-bars' };
    }
    const windowStart = position.entryBarTime ?? position.openedAt;
    if (bars[0].time > windowStart + TRACKED_BAR_MS) {
        return {
            position: { ...position, tapeCoversWindow: false },
            closed: false,
            exitedNow: false,
            blocked: 'tape-incomplete',
        };
    }

    const gaps = detectGaps(bars);
    const decision = position.source === 'signal'
        ? signalExit(position, bars, input.drill ?? [], now)
        : journalExit(position, bars, now);
    const lastIndex = bars.length - 1;
    const read = { tapeCoversWindow: true, barsRead: bars.length, gaps };

    if (decision === null) {
        // Still open, or waiting for its entry. The path is updated anyway, so the trader can see it.
        const entryIndex = openEntryIndex(position, bars);
        const filled = entryIndex >= 0;
        return {
            position: {
                ...position,
                ...read,
                status: filled ? 'open' : 'pending_entry',
                ...measuredFields(position, bars, gaps, { entryIndex, exitIndex: lastIndex, exitAt: null, filled }),
            },
            closed: false,
            exitedNow: false,
        };
    }

    const realExit = decision.status !== 'cancelled';
    return {
        position: {
            ...position,
            ...read,
            status: decision.status,
            ...measuredFields(position, bars, gaps, {
                entryIndex: decision.entryIndex,
                exitIndex: decision.exitIndex >= 0 ? decision.exitIndex : lastIndex,
                exitAt: realExit ? decision.exit.at : null,
                filled: realExit,
            }),
            ...(realExit
                ? { closedAt: decision.exit.at + TRACKED_BAR_MS, exit: decision.exit }
                : { closedAt: now }),
            ...(decision.discrepancy ? { discrepancy: decision.discrepancy } : {}),
        },
        closed: true,
        exitedNow: realExit,
    };
};

/**
 * Close an open position at a chosen price. Run `advancePosition` first, so MFE and MAE cover the window.
 * A plan still waiting for its entry is returned as it is: there is nothing to close, the caller cancels it.
 */
export const closePositionManually = (
    position: TrackedPosition,
    price: number,
    at: number = Date.now(),
): TrackedPosition => {
    if (position.status !== 'open' || !finite(price) || price <= 0) return position;
    return { ...position, status: 'closed', closedAt: at, exit: manualExit(position, price, at) };
};
