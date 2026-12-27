/**
 * One clock for the whole app, ticking every second while someone listens. Otherwise every row would have its own
 * timer. `subscribeSharedTicker` calls back, `useSharedTicker` gives the time as a value.
 */

import { useEffect, useState } from 'react';

/** The tick period. One second — the resolution every caller here needs. */
export const SHARED_TICK_MS = 1000;

/** A subscriber is told "the clock moved"; it reads the time itself. */
type SharedTickerListener = () => void;

const listeners = new Set<SharedTickerListener>();
let timer: ReturnType<typeof setInterval> | null = null;

/** The last published time. Module-level so every reader sees the same value. */
let nowMs = Date.now();

const stopTimer = (): void => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
};

const startTimer = (): void => {
    if (timer !== null) return;
    // Refresh on start: a subscriber that arrives after the interval was
    // stopped must not read a stale timestamp.
    nowMs = Date.now();
    timer = setInterval(() => {
        nowMs = Date.now();
        // A copy, because a listener may leave while it is being called.
        for (const listener of [...listeners]) listener();
    }, SHARED_TICK_MS);
};

/** Listens to the clock. Returns the function to stop. */
export const subscribeSharedTicker = (listener: SharedTickerListener): (() => void) => {
    listeners.add(listener);
    startTimer();
    return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stopTimer();
    };
};

/** The current time, as last published by the ticker. */
const getSharedTickerNow = (): number => nowMs;

/** How many components are listening right now. */

/** Is the one shared interval running? */

/** The time as a value. With `enabled` false it stays 0 and nothing is drawn again. */
export const useSharedTicker = (enabled: boolean = true): number => {
    const [now, setNow] = useState<number>(() => (enabled ? getSharedTickerNow() : 0));

    useEffect(() => {
        if (!enabled) {
            setNow(0);
            return;
        }
        const update = (): void => setNow(getSharedTickerNow());
        update();
        return subscribeSharedTicker(update);
    }, [enabled]);

    return now;
};
