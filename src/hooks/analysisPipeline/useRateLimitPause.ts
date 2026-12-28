import { useCallback, useEffect, useRef, useState } from 'react';

const PAUSE_MS = 60_000;

/**
 * After a provider said "too many requests", nothing is sent for a minute, in any chat. State and not a ref, because the
 * offline queue tries again when `handleSendMessage` changes.
 */
export const useRateLimitPause = () => {
    const [isPaused, setIsPaused] = useState(false);
    const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
    useEffect(() => () => clearTimeout(timerRef.current), []);
    /** Starts the minute again when it is already running. */
    const pause = useCallback((): void => {
        clearTimeout(timerRef.current);
        setIsPaused(true);
        timerRef.current = setTimeout(() => setIsPaused(false), PAUSE_MS);
    }, []);
    return { isPaused, pause };
};
