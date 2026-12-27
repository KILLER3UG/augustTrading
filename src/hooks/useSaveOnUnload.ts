/**
 * Saves when the window closes or is hidden, because the normal save waits 1.5 seconds. It listens to `pagehide`,
 * `beforeunload` and `visibilitychange`; on phones only the last one comes. `getSnapshot` gives the newest data, and
 * nothing happens when there was no change.
 */
import { useEffect, useRef, useCallback } from 'react';

interface SaveOnUnloadOptions<T> {
    /** Build the latest snapshot. Should be cheap (no IO). */
    getSnapshot: () => T | null;
    /** Persist the snapshot. Should be as fast as possible (IndexedDB write). */
    save: (snapshot: T) => Promise<void> | void;
    /** True when there is pending unsaved data to flush. */
    isDirty: () => boolean;
    /** Optional: called after a successful flush. */
    onFlushed?: () => void;
    /** Skip wiring entirely (e.g., no active user). When true, listeners are not installed. */
    enabled?: boolean;
}

export function useSaveOnUnload<T>({ getSnapshot, save, isDirty, onFlushed, enabled = true }: SaveOnUnloadOptions<T>): void {
    // In refs, because the page may close before an effect runs.
    const snapshotRef = useRef<T | null>(null);
    const dirtyRef = useRef<boolean>(false);
    const flushingRef = useRef<boolean>(false);

    // On every render, so `getSnapshot()` must be quick and load nothing.
    if (enabled) {
        const next = getSnapshot();
        if (next !== null) snapshotRef.current = next;
        dirtyRef.current = isDirty();
    }

    const flush = useCallback(async () => {
        // Reentrancy guard — pagehide + visibilitychange can both fire.
        if (flushingRef.current) return;
        if (!dirtyRef.current) return;
        const snapshot = snapshotRef.current;
        if (snapshot === null) return;

        flushingRef.current = true;
        try {
            await save(snapshot);
            dirtyRef.current = false;
            onFlushed?.();
        } catch (err) {
            // Don't rethrow — unload handlers cannot block reliably anyway.
            console.error('[useSaveOnUnload] Flush failed:', err);
        } finally {
            flushingRef.current = false;
        }
    }, [save, onFlushed]);

    useEffect(() => {
        if (!enabled) return;

        const onPageHide = (event: PageTransitionEvent) => {
            // `persisted` is true for bfcache restores — those don't need a flush.
            if (event.persisted) return;
            flush();
        };

        const onBeforeUnload = () => {
            flush();
        };

        const onVisibilityChange = () => {
            // Only flush when transitioning to hidden. On visible we let the
            // normal debounced save path resume.
            if (document.visibilityState === 'hidden') {
                flush();
            }
        };

        // pagehide is the most reliable cross-browser close signal (incl. iOS Safari).
        window.addEventListener('pagehide', onPageHide);
        window.addEventListener('beforeunload', onBeforeUnload);
        document.addEventListener('visibilitychange', onVisibilityChange);

        return () => {
            window.removeEventListener('pagehide', onPageHide);
            window.removeEventListener('beforeunload', onBeforeUnload);
            document.removeEventListener('visibilitychange', onVisibilityChange);
        };
    }, [enabled, flush]);
}
