/** Small facts about a tracked position that the tracking files share. No storage, no network, no clock. */

import type { TrackedPosition } from '../../types/tracking';

/** The tracker reads 5m bars. */
export const TRACKED_BAR_MS = 5 * 60_000;

export const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

export const isLong = (position: TrackedPosition): boolean => position.direction === 'long';

export const isTerminal = (position: TrackedPosition): boolean =>
    position.status === 'closed' || position.status === 'expired' || position.status === 'cancelled';

/** A price as gross R for this plan. Null when the plan has no stop distance. */
export const rAtPrice = (position: TrackedPosition, price: number): number | null => {
    const risk = Math.abs(position.entry - position.stop);
    if (!(risk > 0) || !finite(price)) return null;
    return round6((isLong(position) ? price - position.entry : position.entry - price) / risk);
};
