import { useCallback, useEffect, useRef } from 'react';

/**
 * Renews the review of patterns after a trade is logged, 1.2 seconds later, so that several trades cause only one. The
 * function never changes. `useTradeJournalActions` fills `regenerateFinalSummaryRef`.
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
