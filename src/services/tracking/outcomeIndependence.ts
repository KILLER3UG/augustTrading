/**
 * When two closed trades count as separate evidence for a lesson. They must be different trades, held at
 * different times, and not the same setup on the same day (Philippine time, by entry).
 */

import type { TrackedOutcomeWindow, TrackedPosition } from '../../types/tracking';
import { phtDayKey } from '../../utils/timezone';
import { finite, isTerminal } from './positionBasics';

export const MIN_INDEPENDENT_OUTCOMES = 3;

/** The recorded setup family, or `SYMBOL|direction` when there is none. */
const setupKeyOf = (position: TrackedPosition): string => {
    const family = position.entryContext.family?.trim().toLowerCase();
    return family || `${position.symbol.trim().toUpperCase()}|${position.direction}`;
};

/** When a closed trade was held. Null for a trade that is still running or never filled. */
export const outcomeWindowOf = (position: TrackedPosition): TrackedOutcomeWindow | null => {
    if (!isTerminal(position) || position.status === 'cancelled') return null;
    const openedAt = position.entryBarTime ?? position.openedAt;
    const closedAt = position.closedAt;
    if (!finite(openedAt) || !finite(closedAt) || closedAt < openedAt) return null;
    return { id: position.id, setupKey: setupKeyOf(position), openedAt, closedAt };
};

/** Two windows that only touch (one closes as the other opens) do not overlap. */
export const areIndependentOutcomes = (
    a: TrackedOutcomeWindow,
    b: TrackedOutcomeWindow,
): boolean => {
    if (a.id === b.id) return false;
    const overlap = a.openedAt < b.closedAt && b.openedAt < a.closedAt;
    if (overlap) return false;
    return a.setupKey !== b.setupKey || phtDayKey(a.openedAt) !== phtDayKey(b.openedAt);
};

/** How many outcomes stand alone, oldest first. It is a simple count for a threshold, not the largest possible set. */
export const countIndependentOutcomes = (
    windows: readonly TrackedOutcomeWindow[],
): number => {
    const kept: TrackedOutcomeWindow[] = [];
    for (const window of [...windows].sort((a, b) => a.openedAt - b.openedAt)) {
        if (kept.every(other => areIndependentOutcomes(other, window))) kept.push(window);
    }
    return kept.length;
};
