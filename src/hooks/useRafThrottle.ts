import { useRef, useCallback, useEffect } from 'react';

/**
 * At most once per frame for each key of `keyOf`, always with the newest values. Without keys, two chats that receive
 * text at once would take each other's turn.
 */
const COALESCE_MS = 24;

export function useRafThrottle<T extends (...args: never[]) => void>(
    fn: T,
    keyOf?: (...args: Parameters<T>) => string,
): T & { flush: () => void } {
    const fnRef = useRef(fn);
    fnRef.current = fn; // always call the latest closure

    const timerRef = useRef<number | null>(null);
    const pendingRef = useRef<Map<string, Parameters<T>>>(new Map());
    const DEFAULTS = '';

    // Cancel any pending timer on unmount.
    useEffect(() => {
        return () => {
            if (timerRef.current !== null) {
                window.clearTimeout(timerRef.current);
                timerRef.current = null;
            }
            pendingRef.current.clear();
        };
    }, []);

    const drain = useCallback(() => {
        const batch = [...pendingRef.current.values()];
        pendingRef.current.clear();
        for (const args of batch) fnRef.current(...args);
    }, []);

    const throttled = useCallback((...args: Parameters<T>) => {
        const key = keyOf ? keyOf(...args) : DEFAULTS;
        if (timerRef.current === null) {
            fnRef.current(...args);
            timerRef.current = window.setTimeout(() => {
                timerRef.current = null;
                if (pendingRef.current.size > 0) drain();
            }, COALESCE_MS);
            return;
        }
        pendingRef.current.set(key, args);
    }, [keyOf, drain]) as T & { flush: () => void };

    throttled.flush = useCallback(() => {
        if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        drain();
    }, [drain]);

    return throttled;
}
