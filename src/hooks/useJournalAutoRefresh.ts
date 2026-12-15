import { useCallback, useEffect, useRef } from 'react';

/**
 * ─── Journal auto-refresh ────────────────────────────────────────────
 * Every logged trade (WIN/LOSS/ENTRY_NOT_HIT) re-runs the AI Review (Pattern
 * Memory) automatically instead of waiting for the manual "Regenerate"
 * button. The handler is STABLE (useCallback + latest-ref) so
 * useTradeLogging's memoized callbacks don't re-arm on every App render; the
 * 1.2s debounce collapses rapid multi-trade logging into a single
 * regeneration. `regenerateFinalSummaryRef` is filled by
 * `useTradeJournalActions`, which is declared later. Lifted out of `App`
 * (O-105) unchanged.
 */
export function useJournalAutoRefresh() {
    const journalAutoRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const regenerateFinalSummaryRef = useRef<() => void>(() => {});
    const handleJournalAutoRefresh = useCallback(() => {
        if (journalAutoRefreshTimerRef.current) clearTimeout(journalAutoRefreshTimerRef.current);
        journalAutoRefreshTimerRef.current = setTimeout(() => {
            journalAutoRefreshTimerRef.current = null;
            regenerateFinalSummaryRef.current();
        }, 1200);
    }, []);
    useEffect(() => () => {
        if (journalAutoRefreshTimerRef.current) clearTimeout(journalAutoRefreshTimerRef.current);
    }, []);
    return { handleJournalAutoRefresh, regenerateFinalSummaryRef };
}
